import fs from "node:fs";
import path from "node:path";
import bidiFactory from "bidi-js";
import { openSync } from "fontkit";
import type PDFDocument from "pdfkit";

const bidi = bidiFactory();
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ascii = /^[\x20-\x7e]*$/;
const bidiControl = /\p{Bidi_Control}/gu;
const fonts = new Map<string, ReturnType<typeof openSync>>();
const fallbackFiles = {
  "Report Arabic": "ScreenReportArabic-Regular.ttf",
  "Report Japanese": "ScreenReportJapanese-Regular.ttf",
  "Report Thai": "ScreenReportThai-Regular.ttf",
};

function fontFile(file: string) {
  const cached = fonts.get(file);
  if (cached) return cached;
  const font = openSync(file);
  fonts.set(file, font);
  return font;
}

export function reportBodyFont() {
  return ["report-font.ttf", "node_modules/next/dist/compiled/@vercel/og/Geist-Regular.ttf",
    ".next/standalone/report-font.ttf"].map(file => path.resolve(file)).find(file => fs.existsSync(file));
}

type Run = { face: string; text: string; level: number };

export function createReportText(doc: InstanceType<typeof PDFDocument>, primaryFonts: Record<string, string | undefined> = {}) {
  const fallbacks = Object.entries(fallbackFiles).map(([face, file]) => ({ face, file: path.resolve("vendor/report-fonts", file) }));
  for (const font of fallbacks) doc.registerFont(font.face, font.file);

  function runs(value: string, face: string): Run[] {
    if (ascii.test(value)) return [{ face, text: value, level: 0 }];
    const embedding = bidi.getEmbeddingLevels(value);
    const runAt = new Array<Run | undefined>(value.length);
    const preferred = primaryFonts[face];
    let run: Run | undefined;
    for (const { segment, index } of graphemes.segment(value)) {
      const level = embedding.levels[index];
      const text = segment.replace(bidiControl, "");
      if (!text) continue;
      const glyphs = [...text].filter(character => !/\p{Cf}/u.test(character));
      const covers = (file: string) => glyphs.every(character => fontFile(file).hasGlyphForCodePoint(character.codePointAt(0)!));
      const match = ascii.test(text) || preferred && covers(preferred) ? face : fallbacks.find(font => covers(font.file))?.face;
      const display = match ? level % 2 ? [...text].map(character => bidi.getMirroredCharacter(character) ?? character).join("") : text
        : `[U+${glyphs[0].codePointAt(0)!.toString(16).toUpperCase()}${glyphs.length > 1 ? "…" : ""}]`;
      const chosen = match ?? face;
      if (run?.face === chosen && run.level === level) run.text += display;
      else run = { face: chosen, text: display, level };
      runAt.fill(run, index, index + segment.length);
    }
    // Reorder whole runs while keeping the logical characters inside each run
    // so PDFKit's font engine can shape Arabic letters and ligatures.
    const ordered = new Set<Run>();
    for (const index of bidi.getReorderedIndices(value, embedding)) {
      const item = runAt[index];
      if (item) ordered.add(item);
    }
    return [...ordered];
  }

  function measure(value: string, size: number, face: string) {
    return runs(value, face).reduce((width, run) => width + doc.font(run.face).fontSize(size).widthOfString(run.text), 0);
  }

  function wrap(value: string, available: number, size: number, face: string) {
    const lines: string[] = [];
    for (const paragraph of value.replace(/\r\n?/g, "\n").split("\n")) {
      let current = "";
      for (const word of paragraph.trim().split(/\s+/)) {
        const candidate = current ? `${current} ${word}` : word;
        if (measure(candidate, size, face) <= available) { current = candidate; continue; }
        if (current) { lines.push(current); current = ""; }
        if (measure(word, size, face) <= available) { current = word; continue; }
        for (const { segment } of graphemes.segment(word)) {
          if (current && measure(current + segment, size, face) > available) { lines.push(current); current = ""; }
          current += segment;
        }
      }
      lines.push(current);
    }
    return lines;
  }

  function wrapFilterSummary(value: string, available: number, size: number, face: string) {
    // Keep filter summaries on every page without letting multiline or very long
    // legacy labels consume the space reserved for the report's rows.
    const lines = wrap(value.replace(/\s+/g, " "), available, size, face);
    const maxLines = 12;
    return lines.length > maxLines ? [...lines.slice(0, maxLines - 1), "... (additional filter text omitted)"] : lines;
  }

  function drawLine(value: string, x: number, y: number, size: number, color: string, face: string) {
    if (ascii.test(value)) {
      doc.font(face).fontSize(size).fillColor(color).text(value, x, y, { lineBreak: false });
      return;
    }
    // Readers that support ActualText can copy the original logical order.
    doc.markContent("Span", { actual: value });
    try {
      for (const run of runs(value, face)) {
        doc.font(run.face).fontSize(size).fillColor(color).text(run.text, x, y + size, { baseline: "alphabetic", lineBreak: false });
        x += doc.widthOfString(run.text);
      }
    } finally { doc.endMarkedContent(); }
  }

  function draw(value: string, x: number, y: number, width: number, size: number, color: string, face: string, advance = size * 1.4) {
    const lines = wrap(value, width, size, face);
    lines.forEach((line, index) => drawLine(line, x, y + index * advance, size, color, face));
    return lines.length * advance;
  }

  return { draw, drawLine, measure, wrap, wrapFilterSummary };
}
