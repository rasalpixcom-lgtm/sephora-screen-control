import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { build } from "esbuild";
const compiled = await build({ entryPoints: ["lib/survey-import.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { parseSurveyText, selectedSurveyWarnings, surveyGeneralWarnings, surveyWarningsForPpm } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));
const fixture = name => fs.readFile(new URL(`./fixtures/survey-${name}.txt`, import.meta.url), "utf8");
const ledText = await fixture("led"), lcdText = await fixture("lcd"), wallText = await fixture("video-wall");
const led = parseSurveyText(ledText), lcd = parseSurveyText(lcdText), wall = parseSurveyText(wallText);
assert.equal(led.screenType, "LED");
assert.deepEqual(Object.keys(led.hardware), ["ledDisplay", "ledController", "mediaPlayer", "powerNetwork"]);
assert.equal(led.hardware.ledDisplay.resolution, "2000 × 800");
assert.equal(led.hardware.ledDisplay.total_sqm, "10");
assert.equal(led.hardware.ledDisplay.totalSqm, undefined);
assert.equal(led.hardware.ledDisplay.dimensions, undefined);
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
assert.ok(surveyGeneralWarnings(led, led.source.split(" — ")[0], "LED").some(text => text.includes("resolution")));
assert.ok(surveyWarningsForPpm(surveyGeneralWarnings(wall, "Another screen", "LED"), wall.ppm).length >= 3);
const warningContext = {
  generalWarnings: [], ppmStatus: { overallStatus: "Fail", network_cables: "Fail" },
  rows: ["overallStatus", "network_cables"].map(key => ({ id: `ppm.${key}`, section: "ppm", key, incoming: "Pass" })),
};
assert.deepEqual(selectedSurveyWarnings(warningContext, []), []);
assert.match(selectedSurveyWarnings(warningContext, ["ppm.overallStatus"])[0], /overall status is Pass.*inspection check is Fail/);
assert.deepEqual(selectedSurveyWarnings(warningContext, ["ppm.overallStatus", "ppm.network_cables"]), []);
assert.deepEqual(parseSurveyText(lcdText.replace(/\n/g, "\r\n")), lcd);
const multiline = lcdText.replace("Defects / findings:", "Defects / findings: First line\nSecond line: details\n\nThird paragraph").replace("Corrective action:", "Corrective action:\nInspect network\nContact: IT team");
assert.equal(parseSurveyText(multiline).ppm.findings, "First line\nSecond line: details\n\nThird paragraph");
assert.equal(parseSurveyText(multiline).ppm.correctiveAction, "Inspect network\nContact: IT team");
for (const invalid of ["", lcdText + "\n" + lcdText, lcdText.replace("LCD TV model: QM32R", "Unexpected field: value"), lcdText.replace("Screen type: LCD", "Screen type: LED"), lcdText.replace("PPM date: 2026-11-01", "PPM date: 2026-02-30"), lcdText.replace("LCD TV size (inches): 32", "LCD TV size (inches): -1"), ledText.replace("Screen height (pixels): 800", "Screen height (pixels):"), lcdText.replace("Screen type: LCD", "Screen type: Projector"), "x".repeat(24001)]) assert.throws(() => parseSurveyText(invalid));
console.log("Survey parser checks passed for LED, LCD, Video Wall, multiline notes and invalid input.");
