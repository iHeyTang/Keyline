// Adapters for the published .ktool roles. File access, permission checks
// and persistence stay in the host. Exact tool ids always take precedence.
import { transformJson } from "../json-tools.ts";
import { convertUnitBatch, evaluateSafeMathExpression, parseColorString } from "../local-utilities.ts";
import { computeTextDiff } from "../text-diff.ts";

type LegacyTool = {id:string; slug:string; triggers?:string[]; title:string};

const RENDER_TOOL_SLUG_ALIASES: Record<string, readonly string[]> = {
  json: ["json-viewer", "keyline.json-viewer"],
  "json-tool": ["json-viewer", "keyline.json-viewer"],
  "json-viewer": ["json-viewer", "keyline.json-viewer"],
  "json_viewer": ["json-viewer", "keyline.json-viewer"],
  "keyline.json-viewer": ["json-viewer", "keyline.json-viewer"],
  diff: ["text-diff", "diff", "keyline.diff"],
  "text-diff": ["text-diff", "diff", "keyline.diff"],
  "keyline.diff": ["text-diff", "diff", "keyline.diff"],
  qr: ["qr-code", "keyline.qr-code"],
  qrcode: ["qr-code", "keyline.qr-code"],
  "qr-code": ["qr-code", "keyline.qr-code"],
  "keyline.qr-code": ["qr-code", "keyline.qr-code"],
  color: ["color-picker", "keyline.color-picker"],
  "color-picker": ["color-picker", "keyline.color-picker"],
  "keyline.color-picker": ["color-picker", "keyline.color-picker"],
  calc: ["calc-converter", "keyline.calc-converter"],
  calculator: ["calc-converter", "keyline.calc-converter"],
  "calc-converter": ["calc-converter", "keyline.calc-converter"],
  "keyline.calc-converter": ["calc-converter", "keyline.calc-converter"],
  image: ["image-compressor", "keyline.image-compressor"],
  "image-compressor": ["image-compressor", "keyline.image-compressor"],
  "keyline.image-compressor": ["image-compressor", "keyline.image-compressor"],
  files: ["quick-files", "keyline.quick-files"],
  "quick-files": ["quick-files", "keyline.quick-files"],
  "keyline.quick-files": ["quick-files", "keyline.quick-files"],
};

function matchesOfficialToolRole(tool: { id: string; slug: string; triggers?: string[] }, role: "json" | "diff" | "qr" | "color" | "calc"): boolean {
  const s = tool.slug.toLowerCase();
  const id = tool.id.toLowerCase();
  const tr = tool.triggers ?? [];
  if (role === "json") return tr.includes("json") || s === "json-viewer" || id === "keyline.json-viewer";
  if (role === "diff") return tr.includes("diff") || s === "text-diff" || s === "diff" || id === "keyline.diff";
  if (role === "qr") return tr.includes("qr_generate") || tr.includes("qr_decode") || s === "qr-code" || id === "keyline.qr-code";
  if (role === "color") return tr.includes("color") || s === "color-picker" || id === "keyline.color-picker";
  if (role === "calc") return tr.includes("calc") || s === "calc-converter" || id === "keyline.calc-converter";
  return false;
}

function formatCompactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function selectLegacyView<T extends LegacyTool>(
  rawToolId: string, ws: {findTool(id:string): T | null | undefined; listTools(options:{enabledOnly:true}):T[]},
) {
  const candidates = [rawToolId, ...(RENDER_TOOL_SLUG_ALIASES[rawToolId.toLowerCase()] ?? [])];
  let tool = candidates.map((c) => ws.findTool(c)).find(Boolean);
  if (!tool) {
    const aliasKey = rawToolId.toLowerCase();
    const roleForAlias = aliasKey === "json" || aliasKey === "json-tool" || aliasKey === "json-viewer"
      ? "json"
      : aliasKey === "diff" || aliasKey === "text-diff"
        ? "diff"
        : aliasKey === "qr" || aliasKey === "qrcode" || aliasKey === "qr-code"
          ? "qr"
          : aliasKey === "color" || aliasKey === "color-picker"
            ? "color"
            : aliasKey === "calc" || aliasKey === "calculator" || aliasKey === "calc-converter"
              ? "calc"
              : null;
    if (roleForAlias) {
      tool = ws.listTools({ enabledOnly: true }).find((t) => matchesOfficialToolRole(t, roleForAlias));
    }
  }
  return tool;
}

export function attachViewText(tool: LegacyTool, rawInput:Record<string,unknown>,fileText:string) {
  if (matchesOfficialToolRole(tool, "diff")) {
    if (typeof rawInput.before !== "string" && typeof rawInput.after !== "string") {
      rawInput.before = fileText;
    }
  } else if (typeof rawInput.text !== "string") {
    rawInput.text = fileText;
  }
}

export function describeLegacyView(tool: LegacyTool, rawInput:Record<string,unknown>,title?:string) {
  let subtitle: string | undefined;
  let fallbackMarkdown: string | undefined;

  if (matchesOfficialToolRole(tool, "json")) {
    if (typeof rawInput.text !== "string") {
      if (rawInput.data !== undefined) {
        rawInput.text = typeof rawInput.data === "string" ? rawInput.data : JSON.stringify(rawInput.data, null, 2);
        delete rawInput.data;
      } else if (rawInput.json !== undefined) {
        rawInput.text = typeof rawInput.json === "string" ? rawInput.json : JSON.stringify(rawInput.json, null, 2);
        delete rawInput.json;
      } else if (rawInput.value !== undefined) {
        rawInput.text = typeof rawInput.value === "string" ? rawInput.value : JSON.stringify(rawInput.value, null, 2);
        delete rawInput.value;
      }
    }
    const jsonSource = typeof rawInput.text === "string" ? rawInput.text : "";
    if (!jsonSource.trim()) {
      throw new Error("渲染 JSON 工具小窗需要提供 input.text / input.data 或 inputFilePath。");
    }
    const analyzed = transformJson(jsonSource, { operation: "format", indent: "2" });
    if (analyzed.ok && analyzed.stats) {
      const rootKind = analyzed.stats.rootType.toLowerCase();
      const countLabel = rootKind === "array"
        ? `${analyzed.stats.entryCount} 项`
        : rootKind === "object"
          ? `${analyzed.stats.entryCount} 字段`
          : analyzed.stats.rootType;
      subtitle = `JSON · ${countLabel} · ${formatCompactByteSize(analyzed.stats.bytes)}`;
      const clipped = analyzed.formatted.length > 3_800
        ? `${analyzed.formatted.slice(0, 3_800)}\n// …已截断，完整内容请在 Keyline 桌面端查看`
        : analyzed.formatted;
      fallbackMarkdown = `${title ? `**${title}**（${subtitle}）\n` : ""}\`\`\`json\n${clipped}\n\`\`\``;
    } else {
      subtitle = analyzed.error?.line
        ? `JSON 待修复 · 第 ${analyzed.error.line} 行`
        : "JSON 语法待修复";
      const clipped = jsonSource.length > 3_800 ? `${jsonSource.slice(0, 3_800)}\n…` : jsonSource;
      fallbackMarkdown = `${title ? `**${title}**（${subtitle}）\n` : ""}\`\`\`json\n${clipped}\n\`\`\``;
    }
  } else if (matchesOfficialToolRole(tool, "diff")) {
    if (typeof rawInput.before !== "string") {
      if (typeof rawInput.left === "string") { rawInput.before = rawInput.left; delete rawInput.left; }
      else if (typeof rawInput.old === "string") { rawInput.before = rawInput.old; delete rawInput.old; }
    }
    if (typeof rawInput.after !== "string") {
      if (typeof rawInput.right === "string") { rawInput.after = rawInput.right; delete rawInput.right; }
      else if (typeof rawInput.new === "string") { rawInput.after = rawInput.new; delete rawInput.new; }
    }
    const before = typeof rawInput.before === "string" ? rawInput.before : "";
    const after = typeof rawInput.after === "string" ? rawInput.after : "";
    const diff = computeTextDiff(before, after, { ignoreWhitespace: Boolean(rawInput.ignoreWhitespace) });
    subtitle = diff.stats.identical
      ? `文本一致 · ${diff.stats.totalBeforeLines} 行`
      : `+${diff.stats.added} / -${diff.stats.removed} 行`;
    if (diff.unified) {
      const clipped = diff.unified.length > 3_800 ? `${diff.unified.slice(0, 3_800)}\n…` : diff.unified;
      fallbackMarkdown = `${title ? `**${title}**（${subtitle}）\n` : ""}\`\`\`diff\n${clipped}\n\`\`\``;
    } else {
      fallbackMarkdown = `**${title || tool.title}**（${subtitle}）`;
    }
  } else if (matchesOfficialToolRole(tool, "qr")) {
    const qrText = typeof rawInput.text === "string" ? rawInput.text.trim() : "";
    if (qrText) {
      const byteLen = Buffer.byteLength(qrText, "utf8");
      if (byteLen > 669) {
        throw new Error(`二维码内容超出离线编码上限（${byteLen} / 669 字节）。`);
      }
      subtitle = `二维码 · ${formatCompactByteSize(byteLen)}`;
      fallbackMarkdown = `${title ? `**${title}**\n` : ""}> 二维码内容：${qrText}`;
    } else {
      fallbackMarkdown = `**${title || tool.title}**（请在 Keyline 桌面端使用二维码小窗）`;
    }
  } else if (matchesOfficialToolRole(tool, "color")) {
    const colorStr = typeof rawInput.color === "string" && rawInput.color.trim() ? rawInput.color.trim() : "#2563EB";
    rawInput.color = colorStr;
    const parsed = parseColorString(colorStr);
    if (parsed) {
      subtitle = `${parsed.hex} · ${parsed.rgb}`;
      fallbackMarkdown = `**${title || "色值与对比度"}**：\`${parsed.hex}\` / \`${parsed.rgb}\` / \`${parsed.hsl}\`（白底 ${parsed.contrastWhite}:1 ${parsed.wcagOnWhite}，黑底 ${parsed.contrastBlack}:1 ${parsed.wcagOnBlack}）`;
    }
  } else if (matchesOfficialToolRole(tool, "calc")) {
    const expr = typeof rawInput.expression === "string" ? rawInput.expression.trim() : "";
    if (expr) {
      const evaluated = evaluateSafeMathExpression(expr);
      if (evaluated.ok) {
        subtitle = `= ${evaluated.formatted}`;
        fallbackMarkdown = `**${title || "计算结果"}**：\`${expr}\` = **${evaluated.formatted}**`;
      }
    } else if (rawInput.value !== undefined && typeof rawInput.unit === "string" && rawInput.unit.trim()) {
      const converted = convertUnitBatch(Number(rawInput.value), rawInput.unit.trim());
      if (converted) {
        subtitle = `${rawInput.value} ${rawInput.unit.trim()} 单位换算`;
        fallbackMarkdown = `**${title || "单位换算"}**：${rawInput.value} ${rawInput.unit.trim()}`;
      }
    }
  } else {
    fallbackMarkdown = `**${title || tool.title}**（Keyline 交互工具小窗，请在桌面端查看）`;
  }

  return {subtitle,fallbackMarkdown};
}
