import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import sharp from "sharp";

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  stdin: {
    contents: `export * from "./lib/cms-pdf"; export * from "./lib/cms-support";
      export * from "./lib/screen-inventory-pdf"; export * from "./lib/screen-details-pdf";
      export * from "./lib/preview-report-pdf"; export * from "./lib/whatsapp-alert-pdf";`,
    resolveDir: process.cwd(), loader: "ts",
  }, bundle: true, platform: "node", format: "cjs", write: false, external: ["pdfkit", "sharp", "fontkit"],
});
const fixture = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(fixture, fixture.exports, require);
const {
  cmsEmptyDetails, renderCmsPdf, renderScreenInventoryPdf, renderScreenDetailsPdf,
  renderPreviewReportPdf, renderWhatsAppAlertPdf,
} = fixture.exports;

const name = "Screen A42 دبي مول 東京";
const now = new Date("2026-12-08T09:00:00.000Z");
const started = "2026-12-08T07:00:00.000Z";
const place = { country: "United Arab Emirates", region: "Dubai", location: "دبي مول" };
const reports = [
  ["CMS", await renderCmsPdf({
    ...cmsEmptyDetails, contentName: name, receivedAt: started, playbackStart: "2026-12-08", playbackEnd: "2026-12-09",
    screens: [{ ...place, screenId: "fixture", screenName: name, network: "Online", scheduling: "Pending", playback: "Not verified", checkedAt: "", remarks: "دبي مول" }],
  }, null, "CMS-FIXTURE", now.toISOString())],
  ["inventory", await renderScreenInventoryPdf([{ ...place, screen: { id: "fixture", type: "screen", name } }],
    { countryId: "", regionId: "", storeId: "", search: "" }, {}, now)],
  ["details", await renderScreenDetailsPdf({
    ...place, id: "fixture", name, screenType: null, hardware: {}, ppm: {}, locationDetails: {},
    screenPhotos: [], locationPhotos: [], includeLocationPhotos: false,
  }, now)],
  ["preview", await renderPreviewReportPdf({ total: 1, generatedAt: now.toISOString(), truncated: false, entries: [{
    incidentId: "fixture-incident", screenId: "fixture", screenName: name, locationName: place.location,
    regionName: place.region, countryName: place.country, unavailableSince: started, lastCheckedAt: now.toISOString(),
  }] }, { threshold: 20, q: "" })],
  ["WhatsApp", await renderWhatsAppAlertPdf({ kind: "manual", generatedAt: now, rows: [{
    screenName: name, locationName: place.location, regionName: place.region, countryName: place.country,
    startedAt: started, lastCheckedAt: now.toISOString(), resolvedAt: null,
  }] })],
];

const inspect = `
import io,json,sys
from pypdf import PdfReader
reader = PdfReader(io.BytesIO(sys.stdin.buffer.read()))
text = '\\n'.join(page.extract_text() or '' for page in reader.pages)
actual = [str(parts[1]['/ActualText']) for page in reader.pages for parts, operator in page.get_contents().operations
          if operator == b'BDC' and len(parts) == 2 and isinstance(parts[1], dict) and '/ActualText' in parts[1]]
print(json.dumps({'text': text, 'actual': actual}))
`;
for (const [report, pdf] of reports) {
  const result = spawnSync(process.env.PDF_TEST_PYTHON || "python", ["-c", inspect], { input: pdf, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const { text, actual } = JSON.parse(result.stdout);
  assert.ok(text.includes("Screen A42") && text.includes("東京") && /\p{Script=Arabic}/u.test(text), `${report} preserves rendered glyphs`);
  assert.ok(!text.includes("\0"), `${report} avoids missing glyph placeholders`);
  assert.ok(actual.some(line => line.includes(name)), `${report} preserves the logical mixed-language order for readers`);
}
console.log("PASS CMS, inventory, details, preview and WhatsApp PDFs preserve mixed Arabic, Japanese and Latin text");

const longPlace = "ក".repeat(80);
const after = "After the tall row";
const baseEntry = {
  incidentId: "fixture-incident", screenId: "first", screenName: "Tall row",
  locationName: longPlace, regionName: longPlace, countryName: longPlace,
  unavailableSince: started, lastCheckedAt: now.toISOString(),
};
const tallReports = [
  ["inventory", await renderScreenInventoryPdf([
    { screen: { id: "first", type: "screen", name: "Tall row" }, location: longPlace, region: longPlace, country: longPlace },
    { screen: { id: "second", type: "screen", name: after }, ...place },
  ], { countryId: "", regionId: "", storeId: "", search: "" }, {}, now)],
  ["preview", await renderPreviewReportPdf({ total: 2, generatedAt: now.toISOString(), truncated: false, entries: [
    baseEntry,
    { ...baseEntry, incidentId: "second-incident", screenId: "second", screenName: after,
      locationName: place.location, regionName: place.region, countryName: place.country },
  ] }, { threshold: 20, q: "" })],
];
const sampleImage = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#dae9e3" } }).png().toBuffer();
const longCms = await renderCmsPdf({
  ...cmsEmptyDetails, contentName: longPlace.repeat(2), campaignName: longPlace.repeat(2),
  category: longPlace + "Category end", approvedBy: longPlace + "Approver end", resizedBy: longPlace,
  receivedAt: started, playbackStart: "2026-12-08", playbackEnd: "2026-12-09", screens: [],
}, sampleImage, "CMS-LONG-FIXTURE", now.toISOString());
const longWhatsApp = await renderWhatsAppAlertPdf({ kind: "unavailable", generatedAt: now, rows: [
  { ...baseEntry, screenName: longPlace, startedAt: started, resolvedAt: null },
  { ...baseEntry, screenName: after, locationName: "Short location", regionName: "Dubai", countryName: "UAE",
    startedAt: now.toISOString(), resolvedAt: null },
] });
const inspectTall = `
import io,json,sys
import pdfplumber
from pypdf import PdfReader
data = sys.stdin.buffer.read()
reader = PdfReader(io.BytesIO(data))
actual = [str(parts[1]['/ActualText']) for page in reader.pages for parts, operator in page.get_contents().operations
          if operator == b'BDC' and len(parts) == 2 and isinstance(parts[1], dict) and '/ActualText' in parts[1]]
with pdfplumber.open(io.BytesIO(data)) as pdf:
    out_of_bounds = sum(char['bottom'] > page.height - 15 for page in pdf.pages for char in page.chars)
print(json.dumps({'pages': [page.extract_text() or '' for page in reader.pages], 'actual': actual, 'outOfBounds': out_of_bounds}))
`;
const previewSummaryEntries = ["First preview row", "Last preview row"].map((screenName, index) => ({
  ...baseEntry, incidentId: `summary-${index}`, screenId: `summary-${index}`, screenName,
  locationName: "Store", regionName: "Dubai", countryName: "UAE",
}));
const wideFilterName = "\u{10FFFD}".repeat(256);
for (const [description, q, filterNames, omitted] of [
  ["multiline", `First${"\n".repeat(90)}string`, [`United${"\n".repeat(50)}Emirates`], false],
  ["oversized", "\u{10FFFD}".repeat(60), Array(3).fill(wideFilterName), true],
]) {
  const pdf = await renderPreviewReportPdf({ total: 2, generatedAt: now.toISOString(), truncated: false, entries: previewSummaryEntries, filterNames }, { threshold: 20, q });
  const result = spawnSync(process.env.PDF_TEST_PYTHON || "python", ["-c", inspectTall], { input: pdf, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const { pages, outOfBounds } = JSON.parse(result.stdout);
  assert.equal(pages.length, 1, `${description} preview filter summary leaves room for the table`);
  assert.ok(pages[0].includes("First preview row") && pages[0].includes("Last preview row"), `${description} preview filter summary preserves rows`);
  assert.equal(pages[0].includes("additional filter text omitted"), omitted);
  assert.equal(outOfBounds, 0, `${description} preview filter summary stays within page margins`);
}
console.log("PASS multiline and oversized preview filter summaries leave room for report rows");
for (const [report, pdf] of tallReports) {
  const result = spawnSync(process.env.PDF_TEST_PYTHON || "python", ["-c", inspectTall], { input: pdf, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const { pages, actual, outOfBounds } = JSON.parse(result.stdout);
  assert.ok(pages.length > 1, `${report} splits the oversized row across pages`);
  assert.ok(pages[0].includes("Tall row") && pages.at(-1).includes(after), `${report} keeps row order across the split`);
  assert.ok(pages.every(page => page.includes("Location") && page.includes("[U+1780]")), `${report} repeats the table header and continues the long row`);
  assert.equal((actual.join("").match(/ក/g) || []).length, 240, `${report} preserves all three original place names`);
  assert.equal(outOfBounds, 0, `${report} keeps the rows and footer inside each page`);
  if (process.env.REPORT_TABLE_VISUAL_DIR) {
    await writeFile(path.join(process.env.REPORT_TABLE_VISUAL_DIR, `${report}-tall.pdf`), pdf);
  }
}
console.log("PASS inventory and preview PDF rows continue across pages without clipping or losing place names");
for (const [report, pdf, characters, end] of [
  ["CMS cover", longCms, 560, "Category end"], ["WhatsApp", longWhatsApp, 320, after],
]) {
  const result = spawnSync(process.env.PDF_TEST_PYTHON || "python", ["-c", inspectTall], { input: pdf, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const { pages, actual, outOfBounds } = JSON.parse(result.stdout);
  assert.ok(pages.join("\n").includes(end), `${report} preserves the remainder of the report`);
  assert.equal((actual.join("").match(/ក/g) || []).length, characters);
  assert.equal(outOfBounds, 0, `${report} keeps every line within the page`);
  if (process.env.REPORT_TABLE_VISUAL_DIR) {
    await writeFile(path.join(process.env.REPORT_TABLE_VISUAL_DIR, `${report}-tall.pdf`), pdf);
  }
}
console.log("PASS long CMS cover details and WhatsApp alert rows fit the page and preserve text");
