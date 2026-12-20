import PptxGenJS from "pptxgenjs";
import { contain, units, widths, type Cell, type DocumentData, type Section } from "./pi-office.ts";

const ink = "162D48", accent = "11675F", fontFace = "Microsoft YaHei";
const left = 0.72, width = 11.88, top = 1.88, bottom = 6.95;
const cellInset = 0.1;

// Compute breaks before constructing the slides. The library's automatic
// pagination does not account for CJK glyph widths or our repeated title.
function wrap(text: string, inches: number, size: number) {
  const max = Math.floor(inches * 72 / (size * 0.61));
  const lines: string[] = [];
  for (const p of text.split("\n")) {
    let line = "";
    let length = 0;
    for (const token of p.match(/[a-zA-Z0-9]+|./gu) ?? []) {
      for (const word of units(token) > max ? Array.from(token) : [token]) {
        const n = units(word);
        if (length + n > max && line) {
          lines.push(line);
          line = "";
          length = 0;
        }
        line += word;
        length += n;
      }
    }
    lines.push(line);
  }
  return lines;
}

// Native CJK wrapping uses roughly one em per glyph. Avoid enlarging
// into a final line with only a character and its punctuation.
function shortLastLine(value: Cell, inches: number, size: number) {
  if (typeof value !== "string" || !/\p{Script=Han}/u.test(value)) return false;
  const capacity = Math.floor((inches - 2 * cellInset) * 72 / size);
  return value.split("\n").some(p => {
    const length = units(p) / 2;
    const tail = length % capacity;
    return length > capacity && tail > 0 && tail <= 2;
  });
}

function tableLayout(rows: Cell[][], colW: number[], y: number) {
  const measure = (size: number) => rows.map(row => {
    const lines = row.map((v, c) => wrap(String(v), colW[c] - 2 * cellInset - 0.06, size).length);
    return Math.max(...lines) * size * 1.52 / 72 + 0.19;
  });
  const base = colW.length > 5 ? 13 : 15;
  const heights = measure(base);
  const original = { fontSize: base, heights };
  if (rows.length < 2 || rows.length > 6 || colW.length > 5) return original;

  // Enlarge only if the entire table fits where the first two rows would
  // normally start. Never move a table away from its text to enlarge it.
  const room = bottom - (y + heights[0] + heights[1] > bottom ? top : y);
  for (let size = 22; size >= base; size--) {
    const measured = size === base ? heights : measure(size);
    const spare = room - measured.reduce((sum, h) => sum + h, 0);
    if (spare < 0) continue;
    if (size > base && rows.some(row => row.some((v, c) => shortLastLine(v, colW[c], size)))) continue;
    const padding = Math.max(0, Math.min(0.6, (spare - 0.3) / rows.length));
    return { fontSize: size, heights: measured.map(h => h + padding) };
  }
  return original;
}

export async function slides({ title, sections }: DocumentData) {
  const deck = new (PptxGenJS as unknown as typeof PptxGenJS.default)();
  deck.layout = "LAYOUT_WIDE";
  deck.author = "Keyline";
  deck.title = title;
  deck.theme = { headFontFace: fontFace, bodyFontFace: fontFace };
  let count = 0;
  function begin({ heading }: Section) {
    if (++count > 100) throw new Error("演示文稿超过 100 页，请拆分或精简内容");
    const s = deck.addSlide();
    const headingText = heading || title;
    const text = { fontFace, margin: 0, fit: "shrink" as const, color: accent, bold: true };
    s.addShape(deck.ShapeType.rect, { x: left, y: 0.43, w: 0.52, h: 0.07, fill: { color: accent }, line: { transparency: 100 } });
    if (heading && title !== heading) s.addText(title, {
      ...text, x: left + 0.69, y: 0.23, w: width - 1.7, h: 0.45, fontSize: 13,
    });
    s.addText(String(count).padStart(2, "0"), { ...text, x: 11.62, y: 0.25, w: 0.95, h: 0.42, align: "right", fontSize: 13 });
    s.addText(headingText, {
      ...text, x: left, y: 0.69, w: width, h: 0.93, fontSize: Math.min(33, 1450 / units(headingText)), color: ink,
    });
    return s;
  }

  for (const section of sections) {
    const { image, rows } = section;
    let slide = begin(section);
    let y = top;
    const textWidth = image ? 5.1 : width;
    const size = rows.length ? 17 : 20;
    if (section.text) {
      const lines = wrap(section.text, textWidth, size);
      const line = size * 1.63 / 72;
      const max = Math.floor((bottom - top) / line);
      for (let i = 0; i < lines.length; i += max) {
        if (i) slide = begin(section);
        const page = lines.slice(i, i + max);
        const h = page.length * line;
        slide.addText(page.join("\n"), {
          x: left, y: top, w: textWidth, h, margin: 0, fontSize: size, fontFace, valign: "top",
          paraSpaceAfter: 4, color: ink, fit: "shrink",
        });
        y = top + h + 0.28;
      }
    }
    if (image) {
      const x = section.text ? left + textWidth + 0.35 : left;
      const w = left + width - x, h = bottom - top;
      const area = contain(image, w, h);
      slide.addImage({
        data: `image/${image.type};base64,${image.bytes.toString("base64")}`,
        x: x + (w - area.width) / 2, y: top + (h - area.height) / 2, w: area.width, h: area.height,
      });
      y = bottom;
    }
    if (rows.length) {
      const colW = widths(rows, width);
      const { fontSize, heights } = tableLayout(rows, colW, y);
      let i = 1;
      do {
        if (y + heights[0] + (heights[i] ?? 0) > bottom) {
          if (heights[0] + (heights[i] ?? 0) > bottom - top) throw new Error("PPT 单行内容过长，请精简或改用 Excel");
          slide = begin(section);
          y = top;
        }
        let h = heights[0];
        const indices = [0];
        while (i < rows.length && y + h + heights[i] <= bottom) {
          indices.push(i);
          h += heights[i++];
        }
        // Keep the original text searchable. Estimated breaks would become
        // hard paragraphs, bypassing PowerPoint's punctuation rules.
        slide.addTable(indices.map(r => rows[r].map(cell => ({
          text: String(cell),
          options: {
            fill: { color: !r ? accent : r % 2 ? "EDF5F4" : "F8FAFA" }, bold: !r, color: r ? ink : "FFFFFF",
            lang: /\p{Script=Han}/u.test(String(cell)) ? "zh-CN" : undefined,
            align: typeof cell === "number" ? "right" as const : "left" as const,
          },
        }))), {
          x: left, y, w: width, h, colW, rowH: indices.map(r => heights[r]), margin: [0.05, cellInset, 0.05, cellInset],
          fontFace, fontSize, autoPage: false, border: { color: "FFFFFF", pt: 1 }, valign: "middle",
        });
        y = bottom;
      } while (i < rows.length);
    }
  }
  const bytes = await deck.write({ outputType: "nodebuffer", compression: true });
  return { bytes: Buffer.from(bytes as Uint8Array), count };
}
