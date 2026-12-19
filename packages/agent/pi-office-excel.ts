import { strToU8, zipSync } from "fflate";
import { units, type DocumentData, type Section } from "./pi-office.ts";

const ns = "http://schemas.openxmlformats.org";
const main = ns + "/spreadsheetml/2006/main";
const rel = ns + "/officeDocument/2006/relationships";
const xml = (text: string) => strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + text);
const escape = (value: string) => value.replace(/_x[0-9a-f]{4}_/ig, v => "_x005F_" + v.slice(1))
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function column(n: number) {
  let s = "";
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// Store user strings as inline text, even when a cell starts with "=" or "+".
// Neither formulas nor external references are accepted in this format.
function sheet({ rows, text }: Section) {
  const widths = rows[0].map((_, i) => {
    let w = 11;
    for (const row of rows) w = Math.max(w, Math.min(60, units(String(row[i])) + 5));
    return w;
  });
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  const data = rows.map((row, i) => {
    let lines = 1;
    const cells = row.map((v, j) => {
      const attr = `r="${column(j + 1)}${i + 1}" s="${!i ? 1 : i % 2 ? 0 : 2}"`;
      if (typeof v === "number") return `<c ${attr}><v>${v}</v></c>`;
      if (typeof v === "boolean") return `<c ${attr} t="b"><v>${v ? 1 : 0}</v></c>`;
      lines = Math.max(lines, v.split("\n").reduce((n, s) => n + Math.max(1, Math.ceil(units(s) / (widths[j] - 3))), 0));
      return `<c ${attr} t="inlineStr"><is><t xml:space="preserve">${escape(v)}</t></is></c>`;
    }).join("");
    return `<row r="${i + 1}" ht="${Math.min(409, 10 + lines * 17)}" customHeight="1">${cells}</row>`;
  }).join("");
  const range = `A1:${column(widths.length)}${rows.length}`;
  return xml(`<worksheet xmlns="${main}"><dimension ref="${range}"/><sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${data}</sheetData><autoFilter ref="${range}"/><headerFooter><oddFooter>&amp;L${escape(text.replace(/&/g, "&&"))}&amp;R&amp;P</oddFooter></headerFooter></worksheet>`);
}

const styles = `<styleSheet xmlns="${main}">
  <fonts count="2"><font><sz val="11"/><color rgb="FF162D48"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
  <fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF11675F"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEDF5F4"/></patternFill></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">${[0, 2, 3].map(fill => `<xf numFmtId="0" fontId="${fill === 2 ? 1 : 0}" fillId="${fill}" borderId="0" xfId="0" applyAlignment="1" applyFont="1" applyFill="1"><alignment vertical="center" wrapText="1"/></xf>`).join("")}</cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

export function excel({ title, sections }: DocumentData) {
  const files: Record<string, Uint8Array> = {};
  const names = new Set<string>();
  let sheets = "", overrides = "", links = "";
  const link = (id: number, type: string, target: string) => `<Relationship Id="rId${id}" Type="${rel}/${type}" Target="${target}"/>`;
  const type = (part: string, suffix: string) => `<Override PartName="/xl/${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${suffix}+xml"/>`;
  const relationships = (items: string) => xml(`<Relationships xmlns="${ns}/package/2006/relationships">${items}</Relationships>`);
  sections.forEach((part, i) => {
    const base = (part.heading || title).replace(/[\\/?*\[\]:']/g, "_").slice(0, 25).replace(/[\ud800-\udbff]$/, "");
    let label = base;
    for (let n = 2; names.has(label.toLowerCase()) || label.toLowerCase() === "history"; n++) label = base + " " + n;
    names.add(label.toLowerCase());
    const path = `worksheets/sheet${i + 1}.xml`;
    sheets += `<sheet name="${escape(label)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`;
    links += link(i + 1, "worksheet", path);
    overrides += type(path, "worksheet");
    files["xl/" + path] = sheet(part);
  });
  files["[Content_Types].xml"] = xml(`<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${type("workbook.xml", "sheet.main")}${type("styles.xml", "styles")}${overrides}</Types>`);
  files["_rels/.rels"] = relationships(link(1, "officeDocument", "xl/workbook.xml"));
  files["xl/workbook.xml"] = xml(`<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>${sheets}</sheets></workbook>`);
  files["xl/_rels/workbook.xml.rels"] = relationships(links + link(sections.length + 1, "styles", "styles.xml"));
  files["xl/styles.xml"] = xml(styles);
  return Buffer.from(zipSync(files, { level: 4 }));
}
