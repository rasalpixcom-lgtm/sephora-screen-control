import { activeClientName } from "./client-workspace";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import { cmsLatestPlaybackEnd, cmsOpenEndedLabel, cmsPreparedByLabel, cmsSchedulingTimeLabel, cmsScreenPlaybackEnd, cmsScreenPeriodStatus, cmsVideoUrl, cmsTime, type CmsPayload } from "./cms-support";
import { cmsPlaybackDay } from "./cms-playback-status";
import { createReportText, reportBodyFont } from "./report-text";

export type CmsPdfSelection = {
  description: string;
  total: number;
  schedulingTimeLabel: ReturnType<typeof cmsSchedulingTimeLabel>;
  campaignPlaybackEnd?: { latestEnd: string; differingScreens: number };
};

export async function renderCmsPdf(payload: CmsPayload, image: Buffer | null, reference: string, generatedAt: string, draft = false, selection?: CmsPdfSelection): Promise<Buffer> {
  const jpeg = image ? await sharp(image).flatten({ background: "#ffffff" }).jpeg({ quality: 88 }).toBuffer() : null;
  const doc = new PDFDocument({ size: "A4", layout: "portrait", margins: { top: 36, right: 36, bottom: 42, left: 36 }, bufferPages: true, info: { Title: `CMS Upload Report - ${payload.contentName}`, Author: `${activeClientName()} Screen Control` } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => { doc.on("data", chunk => chunks.push(Buffer.from(chunk))); doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject); });
  const font = reportBodyFont();
  if (font) doc.registerFont("Report", font);
  const regular = font ? "Report" : "Helvetica";
  const reportText = createReportText(doc, { Report: font });
  const left = 36, width = doc.page.width - 72;
  const ink = "#222222", muted = "#606660", line = "#dce0dc";
  const reportDay = cmsPlaybackDay(new Date(generatedAt));
  const playbackEndSummary = selection?.campaignPlaybackEnd ?? {
    latestEnd: cmsLatestPlaybackEnd(payload),
    differingScreens: payload.screens.filter(row => cmsScreenPlaybackEnd(payload, row) !== (payload.playbackEnd ?? "")).length,
  };
  const differingScreenEnds = playbackEndSummary.differingScreens > 0;
  const statusNote = '* Note: "Scheduled" means content is uploaded and scheduled in the CMS. Offline devices must reconnect and download new content before playback. "Playback verified" means playback was checked by our support team. Playback period status reflects the dates at report creation.';
  // Measure wrapped lines explicitly so long names cannot escape their cells.
  function lines(value: string, available: number, size: number, face = regular) {
    return reportText.wrap(value, available, size, face);
  }
  const height = (value: string, w: number, size: number) => lines(value, w, size).length * size * 1.4;
  function text(value: string, x: number, y: number, w: number, size = 9, color = ink, face = regular) {
    return y + reportText.draw(value, x, y, w, size, color, face);
  }
  // Reserve the note on every page before laying out tables and remarks.
  const noteTop = doc.page.height - 58 - height(statusNote, width, 7.5);
  const bottom = noteTop - 14;
  const date = (value: string) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(value + "T00:00:00Z"));
  const endDate = (value?: string | null) => value ? date(value) : cmsOpenEndedLabel;
  function pageHead(continued = false) {
    doc.rect(0, 0, doc.page.width, doc.page.height).fill("#f3f4f3");
    doc.rect(0, 0, doc.page.width, 60).fill("#111111");
    let brand = activeClientName().toUpperCase(), brandSize = 12;
    while (brandSize > 8 && reportText.measure(brand, brandSize, regular) > 105) brandSize--;
    while (brand.length && reportText.measure(brand + "…", brandSize, regular) > 105) brand = [...brand].slice(0, -1).join("");
    if (brand !== activeClientName().toUpperCase()) brand += "…";
    text(brand, left, 23, 105, brandSize, "#ffffff");
    doc.moveTo(left + 110, 19).lineTo(left + 110, 41).strokeColor("#79807b").lineWidth(.6).stroke();
    text("CMS UPLOAD REPORT", left + 127, 20, width - 127, 18, "#ffffff", "Helvetica-Bold");
    const label = `${draft ? "DRAFT PREVIEW | " : ""}${reference} | ${cmsTime(generatedAt)}`;
    const end = text(label, left, 74, width, 8, muted);
    const heading = lines(payload.contentName, width, 10).length > 2 ? "Content update continued" : payload.contentName;
    return (continued ? text(heading, left, end + 7, width, 10) : end) + 16;
  }
  function card(x: number, at: number, w: number, h: number, radius: number) {
    doc.save().fillOpacity(.045).roundedRect(x - 2, at + 3, w + 4, h + 3, radius + 2).fill("#111111").restore();
    doc.save().fillOpacity(.035).roundedRect(x, at + 2, w, h + 1, radius).fill("#111111").restore();
    doc.roundedRect(x, at, w, h, radius).fill("#ffffff");
  }
  // Vector icons stay sharp in print and do not depend on symbol fonts.
  function detailIcon(label: string, x: number, at: number) {
    doc.save().lineWidth(.8).strokeColor("#444b46").fillColor("#444b46");
    if (label === "Screen category") {
      for (const dx of [0, 5]) for (const dy of [0, 5]) doc.rect(x + dx, at + dy, 3, 3).stroke();
    } else if (label === "Playback period" || label === "Default playback period") {
      doc.circle(x + 4, at + 4, 4.5).stroke();
      doc.moveTo(x + 3, at + 2).lineTo(x + 6, at + 4).lineTo(x + 3, at + 6).closePath().fill();
    } else if (label === "Campaign") {
      doc.moveTo(x + 1, at + 9).lineTo(x + 1, at).lineTo(x + 8, at + 1).lineTo(x + 8, at + 5).lineTo(x + 1, at + 4).stroke();
    } else {
      doc.roundedRect(x, at + 1, 9, 8, 1).stroke();
      doc.moveTo(x, at + 4).lineTo(x + 9, at + 4).moveTo(x + 2, at).lineTo(x + 2, at + 2).moveTo(x + 7, at).lineTo(x + 7, at + 2).stroke();
    }
    doc.restore();
  }
  let y = pageHead();
  function ensureRoom(space: number) {
    if (y + space <= bottom) return;
    doc.addPage();
    y = pageHead(true);
  }
  function drawField(label: string, value: string, size = 9) {
    const wrapped = lines(value, width, size);
    const lineHeight = size * 1.4;
    for (let i = 0; i < wrapped.length; i++) {
      const needsLabel = Boolean(label && (i === 0 || y + lineHeight > bottom));
      ensureRoom(lineHeight + (needsLabel ? 14 : 0));
      if (needsLabel) y = text(label, left, y, width, 8, muted) + 2;
      reportText.drawLine(wrapped[i], left, y, size, ink, regular);
      y += lineHeight;
    }
    y += 10;
  }
  const approvalWidth = (width - 20) / 2;
  const approvals = [["Approved by", payload.approvedBy || "Not recorded"], [cmsPreparedByLabel, payload.resizedBy || "Not recorded"]];
  const approvalLabelWidth = 68;
  const approvalHeight = Math.max(...approvals.map(([, value]) => height(value, approvalWidth - approvalLabelWidth - 12, 8.5))) + 14;
  if (y + approvalHeight > bottom) {
    for (const [label, value] of approvals) drawField(label, value);
  } else {
    approvals.forEach(([label, value], i) => {
      const x = left + i * (approvalWidth + 20);
      text(label, x, y + 7, approvalLabelWidth - 6, 8, muted);
      doc.roundedRect(x + approvalLabelWidth, y, approvalWidth - approvalLabelWidth, approvalHeight, 4).fill("#f0f2f0");
      text(value, x + approvalLabelWidth + 6, y + 7, approvalWidth - approvalLabelWidth - 12, 8.5);
    });
    y += approvalHeight + 18;
  }
  const padding = 16, imageWidth = jpeg ? 190 : 0, imageHeight = 140;
  const detailWidth = width - padding * 2 - (jpeg ? imageWidth + 18 : 0);
  const iconWidth = 16, labelWidth = jpeg ? 93 : 122, valueWidth = detailWidth - iconWidth - labelWidth - 8;
  const schedulingLabel = selection?.schedulingTimeLabel ?? cmsSchedulingTimeLabel(payload.screens);
  const periodLabel = differingScreenEnds ? "Default playback period" : "Playback period";
  const endSummaryScope = selection && !selection.campaignPlaybackEnd ? "shown" : "campaign";
  const endSummaryTotal = selection?.campaignPlaybackEnd ? selection.total : payload.screens.length;
  const differingEndCount = playbackEndSummary.differingScreens;
  const differingEndLabel = `${differingEndCount} of ${endSummaryTotal} ${endSummaryTotal === 1 ? "screen" : "screens"} ${differingEndCount === 1 ? "differs" : "differ"} from default.`;
  const fields = [
    ["Campaign", payload.campaignName], ["Screen category", payload.category],
    ["Received", cmsTime(payload.receivedAt)],
    ["Missing files received", payload.missingReceivedAt ? cmsTime(payload.missingReceivedAt) : ""],
    [schedulingLabel, payload.scheduledAt ? cmsTime(payload.scheduledAt) : "Not recorded"],
    [periodLabel, `${date(payload.playbackStart)} to ${endDate(payload.playbackEnd)}`],
    ...(differingScreenEnds ? [[
      `Latest ${endSummaryScope} screen end`,
      `${endDate(playbackEndSummary.latestEnd)}. ${differingEndLabel}`,
    ]] : []),
  ].filter(([, value]) => value);
  const titleHeight = height(payload.contentName, detailWidth - 10, 16);
  const fieldHeights = fields.map(([label, value]) => Math.max(height(label, labelWidth, 8), height(value, valueWidth, 9)) + 8);
  const cardHeight = padding * 2 + Math.max(titleHeight + 15 + fieldHeights.reduce((a, b) => a + b, 0), jpeg ? imageHeight : 0);
  if (y + cardHeight > bottom) {
    drawField("", payload.contentName, 16);
    for (const [label, value] of fields) drawField(label, value);
    if (jpeg) {
      ensureRoom(imageHeight);
      doc.roundedRect(left, y, imageWidth, imageHeight, 7).fillAndStroke("#ffffff", line);
      doc.image(jpeg, left + 5, y + 5, { fit: [imageWidth - 10, imageHeight - 10], align: "center", valign: "center" });
      y += imageHeight + 16;
    }
  } else {
    card(left, y, width, cardHeight, 10);
    doc.roundedRect(left, y, width, cardHeight, 10).strokeColor(line).lineWidth(.6).stroke();
    doc.rect(left + padding, y + padding + 1, 3, 17).fill("#d72e47");
    text(payload.contentName, left + padding + 10, y + padding, detailWidth - 10, 16);
    let detailY = y + padding + height(payload.contentName, detailWidth - 10, 16) + 15;
    fields.forEach(([label, value], i) => {
      detailIcon(label, left + padding, detailY + 1);
      text(label, left + padding + iconWidth, detailY, labelWidth, 8, muted);
      text(value, left + padding + iconWidth + labelWidth + 8, detailY, valueWidth, 9);
      detailY += fieldHeights[i];
      if (i < fields.length - 1) doc.moveTo(left + padding + iconWidth, detailY - 4).lineTo(left + padding + detailWidth, detailY - 4).strokeColor(line).lineWidth(.4).stroke();
    });
    if (jpeg) {
      const imageX = left + width - padding - imageWidth, imageY = y + padding;
      doc.roundedRect(imageX, imageY, imageWidth, imageHeight, 7).fillAndStroke("#ffffff", line);
      doc.image(jpeg, imageX + 5, imageY + 5, { fit: [imageWidth - 10, imageHeight - 10], align: "center", valign: "center" });
    }
    y += cardHeight + 16;
  }
  const videoUrl = cmsVideoUrl(payload.videoUrl);
  if (videoUrl) {
    if (y + 24 + 13 > bottom) { doc.addPage(); y = pageHead(true); }
    doc.font(regular).fontSize(9).fillColor("#216d46").text("Watch content video", left, y, { link: videoUrl, underline: true, lineBreak: false });
    y += 24;
  }
  if (selection) {
    const label = `Filtered screen list: ${payload.screens.length} of ${selection.total} screens. ${selection.description}`;
    for (const item of lines(label, width, 9)) {
      if (y + 13 > bottom) { doc.addPage(); y = pageHead(true); }
      y = text(item, left, y, width, 9, muted);
    }
    y += 12;
  }
  const scheduled = payload.screens.filter(row => row.scheduling === "Scheduled").length;
  const verified = payload.screens.filter(row => row.playback === "Verified").length;
  const networkCount = (status: string) => payload.screens.filter(row => row.network === status).length;
  const online = networkCount("Online"), offline = networkCount("Offline"), unstable = networkCount("Unstable"), unchecked = networkCount("Not checked");
  const summaryWidth = (width - 12) / 2, summaryInner = summaryWidth - 20;
  const summaries = [
    { title: "Content status", parts: [
      { label: `${payload.screens.length} ${payload.screens.length === 1 ? "screen" : "screens"}`, color: ink },
      { label: `${scheduled} scheduled*`, color: ink },
      { label: `${verified} playback verified*`, color: ink },
    ] },
    { title: "Network status", parts: [
      { label: `${online} online`, color: online ? "#216d46" : muted },
      { label: `${offline} offline`, color: offline ? "#a42f2f" : muted },
      { label: `${unstable} unstable`, color: unstable ? "#8a590d" : muted },
      ...(unchecked ? [{ label: `${unchecked} not checked`, color: muted }] : []),
    ] },
  ].map(summary => {
    let offset = 0, row = 0;
    const parts = summary.parts.map(part => {
      const partWidth = doc.font(regular).fontSize(9).widthOfString(part.label);
      if (offset && offset + partWidth > summaryInner) { offset = 0; row++; }
      const placed = { ...part, x: offset, y: row * 13 };
      offset += partWidth + 12;
      return placed;
    });
    return { ...summary, parts, height: 34 + (row + 1) * 13 };
  });
  const summaryHeight = Math.max(...summaries.map(summary => summary.height));
  if (y + summaryHeight > bottom) { doc.addPage(); y = pageHead(true); }
  summaries.forEach((summary, i) => {
    const x = left + i * (summaryWidth + 12);
    doc.roundedRect(x, y, summaryWidth, summaryHeight, 6).fillAndStroke("#ffffff", line);
    text(summary.title, x + 10, y + 9, summaryInner, 8, muted, "Helvetica-Bold");
    summary.parts.forEach(part => text(part.label, x + 10 + part.x, y + 25 + part.y, summaryInner - part.x, 9, part.color));
  });
  y += summaryHeight + 14;
  for (const [label, value] of [["Request notes", payload.requestNotes], ["Remarks", payload.remarks]]) {
    if (!value) continue;
    for (const item of lines(`${label}: ${value}`, width, 9)) {
      if (y + 13 > bottom) { doc.addPage(); y = pageHead(true); }
      y = text(item, left, y, width, 9);
    }
    y += 14;
  }
  // Keep the core client columns readable in portrait. Row remarks use the full
  // table width below their screen instead of squeezing every column smaller.
  const columns = [66, 86, 81, 64, 64, 78, width - 439];
  const headings = ["Country / region", "Store", "Screen", "Network", "Scheduling", "Playback", "Playback end"];
  const headerHeight = Math.max(30, ...headings.map((label, i) => lines(label, columns[i] - 12, 8, "Helvetica-Bold").length * 8 * 1.4 + 14));
  function tableHead(at: number) {
    doc.rect(left, at, width, headerHeight).fill("#ecefec");
    let x = left;
    headings.forEach((label, i) => { text(label, x + 6, at + 8, columns[i] - 12, 8, ink, "Helvetica-Bold"); x += columns[i]; if (i < columns.length - 1) doc.moveTo(x, at).lineTo(x, at + headerHeight).strokeColor(line).lineWidth(.4).stroke(); });
    return at + headerHeight;
  }
  const good = new Set(["Online", "Scheduled", "Verified"]), bad = new Set(["Offline", "Failed", "Issue"]);
  function badge(value: string, x: number, at: number, w: number) {
    const color = good.has(value) ? "#216d46" : bad.has(value) ? "#a42f2f" : value === "Unstable" ? "#8a590d" : muted;
    const background = good.has(value) ? "#e4f3e9" : bad.has(value) ? "#fbe7e7" : value === "Unstable" ? "#fff0d9" : "#eef1ef";
    const h = height(value, w - 10, 8) + 8;
    doc.roundedRect(x, at, w, h, 5).fill(background);
    text(value, x + 5, at + 4, w - 10, 8, color);
    return at + h;
  }
  // Use familiar short labels only in the PDF; stored inventory names stay intact.
  const countryLabels = new Map([["united arab emirates", "UAE"], ["saudi arabia", "KSA"]]);
  const rows = payload.screens.map(row => {
    const country = countryLabels.get(row.country.trim().toLowerCase()) ?? row.country;
    const values = [[country, row.region].filter(Boolean).join("\n"), row.location, row.screenName];
    const statusHeights = [row.network, row.scheduling, row.playback].map((value, j) => height(value, columns[j + 3] - 22, 8) + 8);
    const playbackEnd = endDate(cmsScreenPlaybackEnd(payload, row));
    const periodStatus = cmsScreenPeriodStatus(payload, row, reportDay);
    const endHeight = height(playbackEnd, columns[6] - 12, 8.5) + (periodStatus ? height(periodStatus, columns[6] - 12, 8) + 2 : 0) + 16;
    const mainHeight = Math.max(38, ...values.map((value, j) => height(value, columns[j] - 12, 8.5) + 16), ...statusHeights.map(h => h + 16), endHeight);
    const remarkHeight = row.remarks ? height(`Remarks: ${row.remarks}`, width - 16, 8) + 12 : 0;
    return { row, values, playbackEnd, periodStatus, mainHeight, rowHeight: mainHeight + remarkHeight };
  });
  let index = 0;
  while (index < rows.length) {
    if (y + headerHeight + rows[index].rowHeight > bottom) { doc.addPage(); y = pageHead(true); }
    const first = index;
    let tableHeight = headerHeight;
    while (index < rows.length && y + tableHeight + rows[index].rowHeight <= bottom) { tableHeight += rows[index].rowHeight; index++; }
    if (index === first) {
      // Give an exceptionally tall row the full page width and keep its text across breaks.
      const { row, values, playbackEnd, periodStatus } = rows[index++];
      const fields = [...values, row.network, row.scheduling, row.playback, [playbackEnd, periodStatus].filter(Boolean).join("\n"), row.remarks];
      const labels = [...headings, "Remarks"];
      y = text("Screen result", left, y, width, 10, ink, "Helvetica-Bold") + 6;
      for (const [fieldIndex, value] of fields.entries()) {
        if (!value) continue;
        for (const item of lines(`${labels[fieldIndex]}: ${value}`, width, 9)) {
          if (y + 13 > bottom) {
            doc.addPage();
            y = text("Screen result continued", left, pageHead(true), width, 10, ink, "Helvetica-Bold") + 6;
          }
          reportText.drawLine(item, left, y, 9, ink, regular);
          y += 13;
        }
        y += 6;
      }
      continue;
    }
    const tableTop = y;
    card(left, tableTop, width, tableHeight, 7);
    doc.save().roundedRect(left, tableTop, width, tableHeight, 7).clip();
    y = tableHead(tableTop);
    for (let i = first; i < index; i++) {
      const { row, values, playbackEnd, periodStatus, mainHeight, rowHeight } = rows[i];
      doc.rect(left, y, width, rowHeight).fill(i % 2 ? "#f7f8f7" : "#ffffff");
      let x = left;
      values.forEach((value, j) => { text(value, x + 6, y + 8, columns[j] - 12, 8.5); x += columns[j]; });
      [row.network, row.scheduling, row.playback].forEach((value, j) => {
        badge(value, x + 6, y + 8, columns[j + 3] - 12);
        x += columns[j + 3];
      });
      const endBottom = text(playbackEnd, x + 6, y + 8, columns[6] - 12, 8.5);
      if (periodStatus) {
        const color = periodStatus === "Active" ? "#216d46" : periodStatus === "Upcoming" ? "#1e40af" : "#475569";
        text(periodStatus, x + 6, endBottom + 2, columns[6] - 12, 8, color);
      }
      x = left;
      columns.slice(0, -1).forEach(w => { x += w; doc.moveTo(x, y).lineTo(x, y + mainHeight).strokeColor(line).lineWidth(.4).stroke(); });
      if (row.remarks) text(`Remarks: ${row.remarks}`, left + 8, y + mainHeight, width - 16, 8, muted);
      y += rowHeight;
      doc.moveTo(left, y).lineTo(left + width, y).strokeColor(line).lineWidth(.5).stroke();
    }
    doc.restore();
    doc.roundedRect(left, tableTop, width, tableHeight, 7).strokeColor(line).lineWidth(.6).stroke();
  }
  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) {
    doc.switchToPage(i); doc.page.margins.bottom = 10;
    text(statusNote, left, noteTop, width, 7.5, muted);
    doc.moveTo(left, doc.page.height - 40).lineTo(left + width, doc.page.height - 40).strokeColor(line).lineWidth(.5).stroke();
    text("Statuses recorded by the CMS support team. Times are in GST.", left, doc.page.height - 29, width - 65, 7, muted);
    text(`${i + 1} / ${pages.count}`, left + width - 40, doc.page.height - 29, 40, 8, muted);
  }
  doc.end();
  return done;
}
