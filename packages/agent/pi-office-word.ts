import {
  AlignmentType, BorderStyle, Document, Footer, HeadingLevel, ImageRun, Packer, PageNumber, Paragraph,
  Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType,
} from "docx";
import { contain, widths, type Cell, type DocumentData } from "./pi-office.ts";

const contentWidth = 9600; // A4, twips
const accent = "11675F";
const ink = "162D48";

function table(rows: Cell[][]) {
  const columnWidths = widths(rows, contentWidth).map(Math.floor);
  const border = { style: BorderStyle.SINGLE, size: 4, color: "DAE7E7" };
  return new Table({
    width: { size: contentWidth, type: WidthType.DXA }, columnWidths, layout: TableLayoutType.FIXED,
    margins: { top: 90, bottom: 90, left: 110, right: 110 },
    borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border },
    rows: rows.map((row, r) => new TableRow({
      tableHeader: !r,
      children: row.map((value, c) => new TableCell({
        width: { size: columnWidths[c], type: WidthType.DXA },
        shading: { fill: !r ? accent : r % 2 ? "FFFFFF" : "EDF5F4" },
        children: String(value).split("\n").map(text => new Paragraph({
          spacing: { after: 0, line: 310 },
          alignment: typeof value === "number" ? AlignmentType.RIGHT : AlignmentType.LEFT,
          children: [new TextRun({ text, bold: !r, color: !r ? "FFFFFF" : ink, size: 20 })],
        })),
      })),
    })),
  });
}

export async function word({ title, sections }: DocumentData) {
  const children: (Paragraph | Table)[] = [new Paragraph({
    heading: HeadingLevel.TITLE, keepNext: true,
    border: { bottom: { color: accent, style: BorderStyle.SINGLE, size: 14, space: 10 } },
    spacing: { after: 300 },
    children: [new TextRun({ text: title, color: ink, size: 44, bold: true })],
  })];
  for (const part of sections) {
    if (part.heading) children.push(new Paragraph({
      heading: HeadingLevel.HEADING_1, keepNext: true, spacing: { before: 230, after: 125 },
      children: [new TextRun({ text: part.heading, size: 30, color: accent, bold: true })],
    }));
    if (part.text) for (const text of part.text.split("\n")) {
      children.push(new Paragraph({ text, spacing: { line: 360, after: 120 }, widowControl: true }));
    }
    if (part.image) {
      const { type, bytes } = part.image;
      const { width, height } = contain(part.image, contentWidth / 15, 540);
      children.push(new Paragraph({
        alignment: AlignmentType.CENTER, spacing: { before: 120, after: 160 },
        children: [new ImageRun({ type, data: bytes, transformation: { width, height } })],
      }));
    }
    if (part.rows.length) children.push(table(part.rows), new Paragraph({ spacing: { line: 100, after: 0 } }));
  }
  return Packer.toBuffer(new Document({
    title, creator: "Keyline",
    styles: { default: { document: { run: {
      font: { ascii: "Calibri", hAnsi: "Calibri", eastAsia: "Microsoft YaHei" }, size: 22, color: ink,
    } } } },
    sections: [{
      properties: { page: {
        size: { width: 11906, height: 16838 }, margin: { left: 1153, right: 1153, top: 1140, bottom: 1230 },
      } },
      footers: { default: new Footer({ children: [new Paragraph({
        alignment: AlignmentType.RIGHT, children: [new TextRun({ color: accent, size: 18, children: [PageNumber.CURRENT] })],
      })] }) },
      children,
    }],
  }));
}
