import { readFile } from "node:fs/promises";
import { join } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PageSizes, StandardFonts, rgb } from "pdf-lib";
import { contain, widths, type DocumentData } from "./pi-office.ts";

const margin = 50;
const [width, height] = PageSizes.A4;
const body = width - margin * 2;
const accent = rgb(0.07, 0.4, 0.37), ink = rgb(0.09, 0.18, 0.28);
const soft = rgb(0.93, 0.96, 0.96), white = rgb(1, 1, 1);

// Use an installed face, embedding only the glyphs needed for this document.
// A font collection (TTC) needs a specific PostScript name in fontkit.
async function loadFont(doc: PDFDocument, data: DocumentData) {
  const chars = new Set(data.title + data.sections.map(s => s.heading + s.text + s.rows.flat().join("")).join("") + "0123456789");
  chars.delete("\n");
  const codes = [...chars].map(c => c.codePointAt(0)!);
  if (codes.every(n => n >= 32 && n < 127)) return doc.embedFont(StandardFonts.Helvetica);
  const win = join(process.env.SystemRoot || "C:\\Windows", "Fonts");
  const paths = {
    darwin: [
      ["/System/Library/Fonts/STHeiti Light.ttc", "STHeitiSC-Light"],
      ["/System/Library/Fonts/Supplemental/Arial Unicode.ttf"],
      ["/System/Library/Fonts/Hiragino Sans GB.ttc", "HiraginoSansGB-W3"],
    ],
    win32: [[join(win, "msyh.ttc"), "MicrosoftYaHei"], [join(win, "simsun.ttc"), "SimSun"], [join(win, "arial.ttf")]],
    linux: [
      ["/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "NotoSansCJKsc-Regular"],
      ["/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", "WenQuanYiZenHei"],
      ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"],
    ],
  };
  for (const [path, name] of paths[process.platform as keyof typeof paths] ?? []) {
    try {
      const bytes = await readFile(path);
      const face = fontkit.create(bytes, name);
      if (!face || !codes.every(n => face.hasGlyphForCodePoint(n))) continue;
      doc.registerFontkit({ create: () => face });
      return await doc.embedFont(bytes, { subset: true });
    } catch { /* An optional font may be missing. */ }
  }
  throw new Error("本机字体无法完整显示这些 PDF 字符，请移除特殊符号或改用 Word");
}

export async function pdf(data: DocumentData) {
  const doc = await PDFDocument.create();
  doc.setTitle(data.title);
  doc.setCreator("Keyline");
  const font = await loadFont(doc, data);
  const advances = new Map<string, number>();
  function wrap(text: string, max: number, size: number) {
    const lines: string[] = [];
    for (const p of text.split("\n")) {
      let s = "", used = 0;
      for (const c of p) {
        if (!advances.has(c)) advances.set(c, font.widthOfTextAtSize(c, 1));
        const advance = advances.get(c)! * size;
        if (s && used + advance > max - 2) {
          // Keep closing punctuation with at least one preceding character.
          const keep = /[，。、；：！？）”’》〉】,.!?;)]/.test(c) ? Array.from(s).at(-1)! : "";
          const carry = keep && keep !== s ? keep : "";
          lines.push(s.slice(0, s.length - carry.length));
          s = carry;
          used = carry ? advances.get(carry)! * size : 0;
        }
        s += c;
        used += advance;
      }
      lines.push(s);
    }
    return lines;
  }

  let y = height - margin;
  function begin() {
    if (doc.getPageCount() >= 150) throw new Error("PDF 超过 150 页，请拆分");
    const p = doc.addPage(PageSizes.A4);
    y = height - margin;
    p.drawLine({ start: { x: margin, y: 39 }, end: { x: width - margin, y: 39 }, color: soft, thickness: 1 });
    p.drawText(String(doc.getPageCount()), { x: width - margin - 14, y: 23, font, size: 9, color: accent });
    return p;
  }
  let page = begin();
  function paragraph(text: string, size: number, color = ink) {
    for (const line of wrap(text, body, size)) {
      if (y < margin + size * 1.55) page = begin();
      if (line) page.drawText(line, { x: margin, y: y - size, font, color, size });
      y -= size * 1.55;
    }
    y -= 9;
  }
  paragraph(data.title, 22);
  page.drawRectangle({ x: margin, y, width: body, height: 2.5, color: accent });
  y -= 14;
  for (const { heading, text, rows, image } of data.sections) {
    if (heading) {
      if (y < margin + 95) page = begin();
      paragraph(heading, 15, accent);
    }
    if (text) paragraph(text, 11);
    if (image) {
      const dimensions = contain(image, body, 380);
      if (y < margin + dimensions.height) page = begin();
      y -= dimensions.height;
      const picture = image.type === "png" ? await doc.embedPng(image.bytes) : await doc.embedJpg(image.bytes);
      page.drawImage(picture, { x: (width - dimensions.width) / 2, y, ...dimensions });
      y -= 16;
    }
    if (rows.length) {
      const cols = widths(rows, body);
      const grid = rows.map(row => row.map((v, i) => wrap(String(v), cols[i] - 14, 10)));
      const heights = grid.map(row => 12 + 15 * Math.max(...row.map(c => c.length)));
      const render = (r: number) => {
        let x = margin;
        const h = heights[r];
        page.drawRectangle({ x, y: y - h, width: body, height: h, color: !r ? accent : r % 2 ? soft : white });
        grid[r].forEach((cell, j) => {
          cell.forEach((s, i) => {
            if (!s) return;
            const offset = typeof rows[r][j] === "number" ? cols[j] - 7 - font.widthOfTextAtSize(s, 10) : 7;
            page.drawText(s, { x: x + offset, y: y - 17 - i * 15, size: 10, font, color: !r ? white : ink });
          });
          x += cols[j];
        });
        y -= h;
      };
      if (y < margin + heights[0] + (heights[1] ?? 0)) page = begin();
      for (let i = 0; i < grid.length; i++) {
        if (heights[i] + (i ? heights[0] : 0) > height - 2 * margin)
          throw new Error("PDF 表格单行过长，请将内容拆行或使用 Word");
        if (y < margin + heights[i]) {
          page = begin();
          render(0);
        }
        render(i);
      }
      y -= 15;
    }
  }
  const bytes = Buffer.from(await doc.save());
  const count = doc.getPageCount();
  const check = await PDFDocument.load(bytes, { throwOnInvalidObject: true });
  if (check.getPageCount() !== count || check.getPages().some(p => !p.node.Contents()))
    throw new Error("PDF 页面回读校验失败");
  return { bytes, count };
}
