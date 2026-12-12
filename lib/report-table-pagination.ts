type TableLayout = {
  pageTop: number;
  pageBottom: number;
  minimumHeight: number;
  lineHeight: number;
  verticalPadding: number;
};

export function drawPaginatedTableRow(
  lines: number,
  y: number,
  layout: TableLayout,
  nextPage: () => number,
  draw: (top: number, height: number, offset: number, count: number) => void,
) {
  const { pageTop, pageBottom, minimumHeight, lineHeight, verticalPadding } = layout;
  const height = (count: number) => Math.max(minimumHeight, count * lineHeight + verticalPadding);
  // Keep rows together when they fit on a fresh page. Split only oversized rows.
  if (y !== pageTop && y + height(lines) > pageBottom) y = nextPage();
  for (let offset = 0; offset < lines;) {
    const available = pageBottom - y;
    const count = Math.min(lines - offset, Math.floor((available - verticalPadding) / lineHeight));
    if (count < 1 || available < minimumHeight) throw new Error("The report header leaves no space for table rows.");
    const fragmentHeight = height(count);
    draw(y, fragmentHeight, offset, count);
    y += fragmentHeight;
    offset += count;
    if (offset < lines) y = nextPage();
  }
  return y;
}
