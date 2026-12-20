export interface TableSheet { name: string; text: string; formulas?: number; ocr?: boolean; error?: string }
export interface TableBox { text: string; x: number; y: number; width: number; height: number }

/** PDF and Vision both report a bottom-left origin. Group by baseline, then
 * preserve separated columns. Extracted text is always reviewed before use. */
export function tableText(boxes: readonly TableBox[]): string {
  const sorted = boxes.filter(b => b.text.trim() && [b.x, b.y, b.width, b.height].every(Number.isFinite))
    .sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: TableBox[][] = [];
  for (const box of sorted) {
    const row = lines.at(-1);
    if (row && Math.abs(row[0].y - box.y) <= Math.min(row[0].height, box.height) * 0.58) row.push(box);
    else lines.push([box]);
  }
  return lines.map(row => {
    row.sort((a, b) => a.x - b.x);
    let line = "";
    for (const [i, box] of row.entries()) {
      const prev = row[i - 1];
      if (prev) {
        const gap = box.x - prev.x - prev.width;
        const em = Math.min(prev.height, box.height);
        line += gap > em * 0.7 ? "\t" : gap > em * 0.12 ? " " : "";
      }
      line += box.text.trim().replace(/ {2,}/g, "\t");
    }
    return line;
  }).join("\n");
}
