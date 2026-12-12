import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { build } from "esbuild";
const compiled = await build({ entryPoints: ["lib/survey-import.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { parseSurveyText, selectedSurveyWarnings, surveyGeneralWarnings, surveyLedResolutionWarning, surveyWarningsForPpm } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));
const fixture = name => fs.readFile(new URL(`./fixtures/survey-${name}.txt`, import.meta.url), "utf8");
const ledText = await fixture("led"), lcdText = await fixture("lcd"), wallText = await fixture("video-wall");
const led = parseSurveyText(ledText), lcd = parseSurveyText(lcdText), wall = parseSurveyText(wallText);
assert.equal(led.screenType, "LED");
assert.deepEqual(Object.keys(led.hardware), ["ledDisplay", "ledController", "mediaPlayer", "powerNetwork"]);
assert.equal(led.hardware.ledDisplay.resolution, "2000 × 800");
assert.equal(led.hardware.ledDisplay.total_sqm, "10");
assert.equal(led.hardware.ledDisplay.totalSqm, undefined);
assert.equal(led.hardware.ledDisplay.dimensions, undefined);
const ledPlaybackCopy = ledText.replace(/Screen width \(pixels\): 2000\r?\nScreen height \(pixels\): 800/,
  "Screen resolution (px): 2000 × 800\nPlayback resolution (px): 1920x1080");
const ledPlaybackFields = parseSurveyText(ledPlaybackCopy).hardware.ledDisplay;
assert.equal(ledPlaybackFields.resolution, "2000 × 800");
assert.equal(ledPlaybackFields.playback_resolution, "1920 × 1080");
const legacyLedPlaybackCopy = ledPlaybackCopy.replace("Screen resolution (px):", "Resolution (px):");
assert.deepEqual(parseSurveyText(legacyLedPlaybackCopy).hardware.ledDisplay, ledPlaybackFields);
assert.throws(() => parseSurveyText(ledPlaybackCopy.replace("Playback resolution (px):", "Resolution (px): 2300x800\nPlayback resolution (px):")),
  /Duplicate field: Resolution \(px\)/);
assert.throws(() => parseSurveyText(ledPlaybackCopy.replace("Playback resolution (px):", "Playback resolution (px): 1280x720\nPlayback resolution (px):")),
  /Duplicate field: Playback resolution \(px\)/);
assert.equal(led.hardware.ledController.sending_card_serial, "2ABD23612W0A10018537");
assert.equal(led.hardware.ledController.novalct_connected, "Yes");
assert.equal(led.hardware.ledController.rgb_mixing, undefined);
assert.equal(led.hardware.mediaPlayer.labelled, "No");
assert.equal(led.hardware.mediaPlayer.model, "P388");
assert.equal(led.hardware.powerNetwork.quantity, "40");
assert.equal(led.ppm.network_cables, "Fail");
assert.equal(led.ppm.overallStatus, "Pass");
assert.equal(led.ppm.ppmDate, "2026-11-02");
assert.equal(led.ppm.nextPpmDate, undefined);
assert.equal(led.ppm.correctiveAction, undefined);
assert.ok(led.skipped > 20);
assert.deepEqual(lcd.hardware, { lcd: { tv_model: "QM32R", tv_size: "32", manufactured_by: "Samsung", installed_by: "Sephora" } });
assert.equal(lcd.ppm.led_modules, undefined);
const commonPlayer = 'MEDIA PLAYER\nMedia player model: Shared player\nConnectivity type: Wi-Fi\nInstallation date: 2026-11-01\nInstalled by: Pixcom\nMedia player labelled: No\nAsset ID: PLAYER-42\nSerial number: SERIAL-42\nCPU / RAM / SSD: i5 / 16 GB / 256 GB\nMAC address: C8-21-58-C5-02-51\nIP address: 192.168.0.113\nCMS software: Onsign\nCMS device ID: DEVICE-42\n\n';
for (const [copy, section] of [[lcdText, "lcd"], [wallText, "video_wall"]]) {
  const parsed = parseSurveyText(copy.replace("PPM INSPECTION", commonPlayer + "PPM INSPECTION"));
  assert.deepEqual(Object.keys(parsed.hardware), [section, "mediaPlayer"]);
  assert.equal(Object.keys(parsed.hardware.mediaPlayer).length, 12);
  assert.equal(parsed.hardware.mediaPlayer.cmsDeviceId, "DEVICE-42");
  assert.equal(parsed.hardware.mediaPlayer.labelled, "No");
  assert.equal(parsed.hardware.mediaPlayer.connectivity, "Wi-Fi");
  assert.equal(parsed.ppm.ppmDate, "2026-11-01");
}
assert.equal(wall.hardware.video_wall.display_qty, "25");
assert.equal(wall.hardware.video_wall.total_width_mm, "6500");
assert.equal(wall.hardware.video_wall.resolution, undefined);
const ledSurvey = parseSurveyText("Checkout LED 1632x768\nSCREEN TYPE\nScreen type: LED\nLED DISPLAY\nScreen resolution (px): 2304 × 1080\nPlayback resolution (px): 1632x768");
const ledResolutionWarning = surveyLedResolutionWarning(ledSurvey);
const ledWarningContext = {
  generalWarnings: surveyGeneralWarnings(ledSurvey, ledSurvey.source, "LED"), ppmStatus: {},
  rows: ["resolution", "playback_resolution"].map(key => ({
    id: `ledDisplay.${key}`, section: "ledDisplay", key, incoming: ledSurvey.hardware.ledDisplay[key],
    warning: key === "resolution" ? ledResolutionWarning : undefined,
  })),
};
assert.match(ledResolutionWarning, /copied screen name differs from the entered LED pixel dimensions/);
assert.equal(surveyLedResolutionWarning({ ...ledSurvey, source: "Checkout LED 2.5 x 1.5 m" }), undefined);
for (const measurement of ["3 x 2 m", "3 × 2′", "36 × 24″", "3 × 2'", '36 × 24"']) {
  assert.equal(surveyLedResolutionWarning({ ...ledSurvey, source: `Checkout LED ${measurement}, 2304 x 1080 px` }), undefined);
}
assert.deepEqual(selectedSurveyWarnings(ledWarningContext, ["ledDisplay.resolution", "ledDisplay.playback_resolution"]), [ledResolutionWarning]);
assert.deepEqual(selectedSurveyWarnings(ledWarningContext, ["ledDisplay.playback_resolution"]), []);
assert.ok(surveyWarningsForPpm(surveyGeneralWarnings(wall, "Another screen", "LED"), wall.ppm).length >= 3);
const warningContext = {
  generalWarnings: [], ppmStatus: { overallStatus: "Fail", network_cables: "Fail" },
  rows: ["overallStatus", "network_cables"].map(key => ({ id: `ppm.${key}`, section: "ppm", key, incoming: "Pass" })),
};
assert.deepEqual(selectedSurveyWarnings(warningContext, []), []);
assert.match(selectedSurveyWarnings(warningContext, ["ppm.overallStatus"])[0], /overall status is Pass.*inspection check is Fail/);
assert.deepEqual(selectedSurveyWarnings(warningContext, ["ppm.overallStatus", "ppm.network_cables"]), []);
const lcdWithResolution = parseSurveyText(lcdText.replace("LCD TV model: QM32R", "LCD TV model: QM32R\nPlayback resolution (px): 1920x1080"));
assert.equal(lcdWithResolution.hardware.lcd.resolution, "1920 × 1080");
const lcdWarningContext = {
  generalWarnings: [], ppmStatus: {}, playback: { screenType: "LCD", name: "Target LCD 1280x720", resolution: null },
  rows: [{ id: "lcd.resolution", section: "lcd", key: "resolution", incoming: lcdWithResolution.hardware.lcd.resolution }],
};
assert.match(selectedSurveyWarnings(lcdWarningContext, ["lcd.resolution"])[0], /1920 × 1080 px.*selected screen name/);
assert.deepEqual(selectedSurveyWarnings(lcdWarningContext, []), []);
const storedLcdConflict = {
  ...lcdWarningContext, playback: { ...lcdWarningContext.playback, resolution: "1920 × 1080" },
  rows: [{ ...lcdWarningContext.rows[0], incoming: "1280 × 720" }],
};
assert.match(selectedSurveyWarnings(storedLcdConflict, [])[0], /1920 × 1080 px.*selected screen name/);
assert.deepEqual(selectedSurveyWarnings(storedLcdConflict, ["lcd.resolution"]), []);
const wallPlaybackCopy = wallText.replace("Resolution per display (px):",
  "Resolution per display (px): 1920x1080\nPlayback resolution (px): 5760x2160");
const wallWithResolution = parseSurveyText(wallPlaybackCopy);
assert.equal(wallWithResolution.hardware.video_wall.resolution, "1920 × 1080");
assert.equal(wallWithResolution.hardware.video_wall.playback_resolution, "5760 × 2160");
const legacyWallPlaybackCopy = wallPlaybackCopy.replace("Playback resolution (px):", "Wall playback resolution (px):");
assert.deepEqual(parseSurveyText(legacyWallPlaybackCopy).hardware.video_wall, wallWithResolution.hardware.video_wall);
assert.throws(() => parseSurveyText(wallPlaybackCopy.replace("Playback resolution (px):",
  "Playback resolution (px): 3840x2160\nWall playback resolution (px):")), /Duplicate field: Wall playback resolution \(px\)/);
const wallWarningContext = {
  generalWarnings: [], ppmStatus: {}, playback: { screenType: "Video Wall", name: "Target Wall 3840x2160", resolution: null },
  rows: ["resolution", "playback_resolution"].map(key => ({
    id: `video_wall.${key}`, section: "video_wall", key, incoming: wallWithResolution.hardware.video_wall[key],
  })),
};
assert.deepEqual(selectedSurveyWarnings(wallWarningContext, ["video_wall.resolution"]), []);
assert.match(selectedSurveyWarnings(wallWarningContext, ["video_wall.resolution", "video_wall.playback_resolution"])[0],
  /wall playback resolution of 5760 × 2160 px.*selected screen name/);
assert.match(selectedSurveyWarnings({
  ...wallWarningContext, playback: { ...wallWarningContext.playback, resolution: "5760 × 2160" },
}, ["video_wall.resolution"])[0], /wall playback resolution of 5760 × 2160 px.*selected screen name/);
assert.deepEqual(selectedSurveyWarnings({
  ...wallWarningContext, playback: { ...wallWarningContext.playback, name: "Front Video Wall 2.5 x 1.5 m" },
}, ["video_wall.playback_resolution"]), []);
for (const measurement of ["3 × 2 m", "3 × 2′", "36 × 24″", "3 × 2'", '36 × 24"']) {
  assert.deepEqual(selectedSurveyWarnings({
    ...wallWarningContext, playback: { ...wallWarningContext.playback, name: `Front Video Wall ${measurement}, 5760 × 2160 px` },
  }, ["video_wall.playback_resolution"]), []);
}
assert.match(selectedSurveyWarnings({
  ...wallWarningContext, playback: { ...wallWarningContext.playback, name: "Front Video Wall 3840x2160 in-store entrance" },
}, ["video_wall.playback_resolution"])[0], /wall playback resolution of 5760 × 2160 px.*selected screen name/);
assert.deepEqual(parseSurveyText(lcdText.replace(/\n/g, "\r\n")), lcd);
const multiline = lcdText.replace("Defects / findings:", "Defects / findings: First line\nSecond line: details\n\nThird paragraph").replace("Corrective action:", "Corrective action:\nInspect network\nContact: IT team");
assert.equal(parseSurveyText(multiline).ppm.findings, "First line\nSecond line: details\n\nThird paragraph");
assert.equal(parseSurveyText(multiline).ppm.correctiveAction, "Inspect network\nContact: IT team");
for (const invalid of ["", lcdText + "\n" + lcdText, lcdText.replace("LCD TV model: QM32R", "Unexpected field: value"), lcdText.replace("Screen type: LCD", "Screen type: LED"), lcdText.replace("PPM date: 2026-11-01", "PPM date: 2026-02-30"), lcdText.replace("LCD TV size (inches): 32", "LCD TV size (inches): -1"), ledText.replace("Screen height (pixels): 800", "Screen height (pixels):"), lcdText.replace("Screen type: LCD", "Screen type: Projector"), "x".repeat(24001)]) assert.throws(() => parseSurveyText(invalid));
console.log("Survey parser checks passed for LED, LCD, Video Wall, multiline notes and invalid input.");
