import { activeClientName } from "./client-workspace";
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import { setImmediate as yieldToServer } from "node:timers/promises";
import type { AlertMailRow } from "./alert-mail";
import { createReportText, reportBodyFont } from "./report-text";
import { drawPaginatedTableRow } from "./report-table-pagination";

import { WHATSAPP_REPORT_MAX_SCREENS } from "./whatsapp-alert-shared";
export const WHATSAPP_PDF_MAX_SCREENS = WHATSAPP_REPORT_MAX_SCREENS;
// UltraMsg's base64 field is limited to 10,000,000 characters.
export const WHATSAPP_PDF_MAX_BYTES = 7_000_000;
export type WhatsAppPdfReport = {
  kind: "unavailable" | "manual" | "test" | "recovery";
  rows: AlertMailRow[];
  generatedAt: Date;
  sample?: boolean;
};
const colors = { ink: "#192d27", muted: "#61736b", line: "#dce5df", soft: "#f2f6f3", red: "#b84458", green: "#208366" };
// Inventory names are normally at most 80 characters. Leave room for imported labels.
const maximumLabelLength = 1024;
const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
const dateText = (value: string) => new Date(value).toLocaleString("en-GB", { timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const duration = (minutes: number) => [Math.floor(minutes / 1440) ? `${Math.floor(minutes / 1440)}d` : "", Math.floor(minutes % 1440 / 60) ? `${Math.floor(minutes % 1440 / 60)}h` : "", `${minutes % 60}m`].filter(Boolean).join(" ");

export async function renderWhatsAppAlertPdf(report: WhatsAppPdfReport): Promise<Buffer> {
  if (!report.rows.length || report.rows.length > WHATSAPP_PDF_MAX_SCREENS) throw new Error("Invalid PDF report size");
  if (!Number.isFinite(report.generatedAt.getTime())) throw new Error("Invalid report time");
  const recovery = report.kind === "recovery";
  const rows = report.rows.map(row => {
    const statusAt = recovery ? row.resolvedAt : row.lastCheckedAt;
    const started = Date.parse(row.startedAt);
    const observed = Date.parse(statusAt ?? "");
    if (!statusAt || !Number.isFinite(started) || !Number.isFinite(observed)) throw new Error("Invalid preview time");
    const end = recovery ? observed : report.generatedAt.getTime();
    return { row, statusAt, minutes: Math.max(0, Math.floor((end - started) / 60000)) };
  }).sort((a, b) => b.minutes - a.minutes || a.row.screenName.localeCompare(b.row.screenName));
  const sample = report.kind === "test" || report.sample;
  const title = sample ? "Sample preview report" : recovery ? "Previews recovered" : "Preview unavailable";
  const doc = new PDFDocument({ size: "A4", margins: { top: 36, right: 40, bottom: 32, left: 40 }, bufferPages: true, compress: true,
    info: { Title: report.kind === "test" ? "WhatsApp PDF test - sample data" : `${activeClientName()} preview ${recovery ? "recovery" : "availability"} report`, Author: `${activeClientName()} Screen Control` } });
  const chunks: Buffer[] = [];
  doc.on("data", chunk => chunks.push(Buffer.from(chunk)));
  const finished = new Promise<Buffer>((resolve, reject) => { doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject); });
  // Handle a stream error even if layout fails before awaiting the finished document.
  void finished.catch(() => {});
  try {
    const font = reportBodyFont();
    if (font) doc.registerFont("Report", font);
    const regular = font ? "Report" : "Helvetica", bold = "Helvetica-Bold";
    const reportText = createReportText(doc, { Report: font });
    const left = 40, width = doc.page.width - 80, bottom = doc.page.height - 88;
    const cols = [26, width - 270, 84, 160], x = [left, left + 26, left + width - 244, left + width - 160];
    const accent = sample || recovery ? colors.green : colors.red;
    const logo = path.join(process.cwd(), "public/images/pixcom-report-logo.png");
    const brand = () => {
      doc.rect(left, 30, width, 3).fill(accent);
      let clientLabel = activeClientName().toUpperCase();
      while (clientLabel.length && reportText.measure(clientLabel + "…", 12, bold) > width - 120) clientLabel = [...clientLabel].slice(0, -1).join("");
      if (clientLabel !== activeClientName().toUpperCase()) clientLabel += "…";
      reportText.drawLine(clientLabel, left, 50, 12, colors.ink, bold);
      doc.font(regular).fontSize(8).fillColor(colors.muted).text("SCREEN CONTROL", left, 68, { characterSpacing: 1.1 });
      if (fs.existsSync(logo)) {
        const scale = 96 / 1228;
        doc.save().rect(left + width - 96, 48, 96, 32).clip();
        doc.image(logo, left + width - 96 - 136 * scale, 48 - 560 * scale, { width: 1500 * scale });
        doc.restore();
      } else doc.font(bold).fontSize(15).fillColor(colors.ink).text("PIXCOM", left + width - 96, 52, { width: 96, align: "right" });
    };
    const tableHead = (y: number) => {
      doc.rect(left, y, width, 28).fill(colors.soft);
      ["NO.", "SCREEN / LOCATION", recovery ? "OUTAGE TIME" : "UNAVAILABLE", "CHECK DETAILS"].forEach((label, index) => {
        doc.font(bold).fontSize(index === 0 ? 7 : 8).fillColor(colors.muted).text(label, x[index] + 6, y + 10, { width: cols[index] - 12, lineBreak: false });
      });
      return y + 28;
    };
    const header = (first: boolean) => {
      brand();
      if (!first) {
        doc.font(bold).fontSize(15).fillColor(colors.ink).text(`${sample || recovery ? title : "Unavailable previews"} - continued`, left, 103, { width });
        doc.font(regular).fontSize(8.5).fillColor(colors.muted).text(`Generated ${dateText(report.generatedAt.toISOString())} GST (UTC+4)`, left, 127);
        return tableHead(151);
      }
      doc.font(bold).fontSize(25).fillColor(colors.ink).text(title, left, 104, { width });
      const label = sample ? "TEST DOCUMENT / FICTIONAL DATA" : recovery ? "RECOVERY ALERT" : report.kind === "manual" ? "MANUAL REPORT" : "AUTOMATIC ALERT";
      doc.font(bold).fontSize(8).fillColor(accent).text(label, left, 140, { characterSpacing: 0.8 });
      doc.font(regular).fontSize(9).fillColor(colors.muted).text(`Generated ${dateText(report.generatedAt.toISOString())} GST (UTC+4)`, left, 160);
      doc.roundedRect(left, 188, width, 61, 6).fill(colors.soft);
      const values = [String(rows.length), String(new Set(rows.map(({ row }) => row.countryName)).size), duration(rows[0].minutes)];
      [recovery ? "RECOVERED SCREENS" : "UNAVAILABLE SCREENS", "COUNTRIES", "LONGEST OUTAGE"].forEach((label, index) => {
        const columnX = left + index * width / 3 + 14;
        doc.font(regular).fontSize(7).fillColor(colors.muted).text(label, columnX, 200, { width: width / 3 - 20 });
        doc.font(bold).fontSize(index === 2 ? 16 : 20).fillColor(index === 0 ? accent : colors.ink).text(values[index], columnX, 217, { width: width / 3 - 20 });
      });
      doc.font(regular).fontSize(8).fillColor(colors.muted).text("Longest outages first. All timestamps are in GST (UTC+4).", left, 266);
      return tableHead(286);
    };
    let y = header(true);
    for (const [index, { row, statusAt, minutes }] of rows.entries()) {
      if (index % 25 === 0) await yieldToServer();
      if ([row.screenName, row.locationName, row.regionName, row.countryName].some(label => label.length > maximumLabelLength)) {
        throw new Error("Preview label exceeds the report length limit");
      }
      const name = clean(row.screenName), location = clean(row.locationName), area = clean(`${row.regionName} / ${row.countryName}`);
      const labelWidth = cols[1] - 16;
      const nameLines = reportText.wrap(name, labelWidth, 10.5, regular);
      const locationLines = reportText.wrap(location, labelWidth, 9, regular);
      const areaLines = reportText.wrap(area, labelWidth, 8, regular);
      const labels = [
        ...nameLines.map(line => ({ line, size: 10.5, color: colors.ink })),
        ...locationLines.map(line => ({ line, size: 9, color: colors.ink })),
        ...areaLines.map(line => ({ line, size: 8, color: colors.muted })),
      ];
      const lineHeight = 14.7;
      const verticalPadding = 26, minimumHeight = 83, continuationTop = 179;
      // Fill the remaining room for a row that will need to split on any page.
      const oversized = labels.length * lineHeight + verticalPadding > bottom - continuationTop;
      const pageTop = oversized && bottom - y >= minimumHeight ? y : continuationTop;
      y = drawPaginatedTableRow(labels.length, y,
        { pageTop, pageBottom: bottom, minimumHeight, lineHeight, verticalPadding },
        () => { doc.addPage(); return header(false); },
        (top, height, offset, count) => {
          if (index % 2 === 1) doc.rect(left, top, width, height).fill("#f8faf8");
          doc.font(regular).fontSize(8).fillColor(colors.muted).text(String(index + 1), x[0] + 6, top + 14, { width: cols[0] - 10 });
          labels.slice(offset, offset + count).forEach(({ line, size, color }, lineIndex) => {
            reportText.drawLine(line, x[1] + 6, top + 12 + lineIndex * lineHeight, size, color, regular);
          });
          doc.font(bold).fontSize(10).fillColor(accent).text(duration(minutes), x[2] + 6, top + 14, { width: cols[2] - 12 });
          doc.font(regular).fontSize(7.5).fillColor(colors.muted).text("Unavailable since", x[3] + 7, top + 12);
          doc.font(regular).fontSize(8.5).fillColor(colors.ink).text(dateText(row.startedAt), x[3] + 7, top + 24, { width: cols[3] - 14 });
          doc.font(regular).fontSize(7.5).fillColor(colors.muted).text(recovery ? "Recovered" : "Last checked", x[3] + 7, top + 47);
          doc.font(regular).fontSize(8.5).fillColor(colors.ink).text(dateText(statusAt), x[3] + 7, top + 59, { width: cols[3] - 14 });
          doc.strokeColor(colors.line).lineWidth(0.5).moveTo(left, top + height).lineTo(left + width, top + height).stroke();
        });
    }
    const range = doc.bufferedPageRange();
    for (let index = 0; index < range.count; index++) {
      doc.switchToPage(index); doc.page.margins.bottom = 12;
      const footerY = doc.page.height - 61;
      doc.strokeColor(colors.line).moveTo(left, footerY).lineTo(left + width, footerY).stroke();
      doc.font(regular).fontSize(7.3).fillColor(colors.muted).text(sample ? "Sample data only. This test document does not report a real outage." : "Preview availability measures image delivery; it does not confirm physical player connectivity.", left, footerY + 10, { width: width - 82 });
      doc.font(regular).fontSize(7.3).fillColor(colors.muted).text(`Page ${index + 1} of ${range.count}`, left + width - 75, footerY + 10, { width: 75, align: "right" });
    }
    doc.end();
    const bytes = await finished;
    if (bytes.length > WHATSAPP_PDF_MAX_BYTES) throw new Error("PDF exceeds the attachment limit");
    return bytes;
  } catch (error) { doc.destroy(); throw error; }
}
