import { MAX_TOOL_INPUT_BYTES, type MaterialInput } from "../../packages/agent/material-input.ts";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

/** Host-private references. Never spread these into an extension's input. */
export interface MaterialItem {
  id: string;
  name: string;
  type?: string | null;
  mime?: string;
  size?: number;
  contextId?: string;
  nativeId?: string;
  artifactId?: string;
  previousId?: string;
  keys?: string[];
  batch?: string;
  file?: File;
  path?: string;
  selectedText?: string;
  base64?: string;
}

const textMimes: Record<string, string> = {
  csv: "text/csv", tsv: "text/tab-separated-values", txt: "text/plain",
  md: "text/markdown", json: "application/json", xml: "application/xml",
  html: "text/html", css: "text/css", log: "text/plain", yaml: "application/yaml",
};

function extension(name: string) {
  return /\.([a-z0-9_-]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
}

export function acceptsMaterial(input: MaterialInput, item: MaterialItem) {
  return item.selectedText !== undefined ? input.acceptsText : input.extensions.includes(extension(item.name));
}

export function matchesMaterials(tool: ToolRegistryRecord, items: readonly MaterialItem[]) {
  const input = tool.materialInput;
  return Boolean(input && tool.enabled && tool.hasCustomView && (!tool.uiKind || tool.uiKind === "a2ui")
    && items.filter(item => acceptsMaterial(input, item)).length >= (input.minFiles ?? 1));
}

// An explicit action in the context menu may preselect a tool. With several
// destinations, do not guess from registry order which tool should get the data.
export function initialMaterialTarget(toolIds: readonly string[], attach: boolean, requested?: string) {
  if (requested) return toolIds.includes(requested) ? requested : undefined;
  if (attach && !toolIds.length) return "";
  return !attach && toolIds.length === 1 ? toolIds[0] : undefined;
}

/** Changing destination may narrow a selection. Only a user gesture may widen it. */
export function materialSelection(items: readonly MaterialItem[], input?: MaterialInput, previous?: ReadonlySet<string>) {
  return new Set(items.filter(item => (!previous || previous.has(item.id)) &&
    (!input || acceptsMaterial(input, item))).map(item => item.id));
}

export function materialLimitError(input: MaterialInput, selected: readonly MaterialItem[]): string {
  const min = input.minFiles ?? 1;
  if (selected.length < min) return tr("至少选择 {n} 项。", "Choose at least {n} items.", { n: min });
  if (selected.length > input.maxFiles) return tr("最多选择 {n} 项。请取消部分勾选。", "Select at most {n} items.", { n: input.maxFiles });
  if (selected.some(item => !acceptsMaterial(input, item))) return tr("包含不支持的格式。", "Unsupported format.");
  if (selected.reduce((n, item) => n + (item.size ?? item.file?.size ?? 0), 0) > MAX_TOOL_INPUT_BYTES) return sizeError();
  return "";
}

function sizeError() {
  return tr("所选内容合计不能超过 12 MiB，请减少材料。", "Selected content exceeds 12 MiB. Choose fewer items.");
}

export async function prepareToolMaterials(
  input: MaterialInput,
  selected: readonly MaterialItem[],
  read: (item: MaterialItem) => Promise<Uint8Array>,
  encode: (bytes: Uint8Array) => string,
) {
  const error = materialLimitError(input, selected);
  if (error) throw new Error(error);
  const result: { name: string; mime: string; text?: string; base64?: string }[] = [];
  let total = 0;
  for (const item of selected) {
    const name = item.name.split(/[\\/]/).pop() || "file";
    const ext = extension(name);
    const mime = (Object.hasOwn(textMimes, ext) && textMimes[ext]) || item.mime || item.type || "application/octet-stream";
    try {
      const bytes = item.selectedText !== undefined ? new TextEncoder().encode(item.selectedText) : await read(item);
      total += bytes.byteLength;
      if (total > MAX_TOOL_INPUT_BYTES) throw new Error(sizeError());
      if (item.size != null && item.size !== bytes.length) throw new Error(tr("文件大小已变，请重新选择。", "File size changed. Select it again."));
      if (item.selectedText !== undefined || mime.startsWith("text/") || Object.hasOwn(textMimes, ext)) {
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          if (text.includes("\0")) throw new Error();
        } catch {
          throw new Error(tr("请先转为 UTF-8 文本。", "Convert to UTF-8 text first."));
        }
        result.push({ name, mime, text });
      } else {
        result.push({ name, mime, base64: encode(bytes) });
      }
    } catch (error) {
      throw new Error(name + " · " + (error instanceof Error ? error.message : String(error)));
    }
  }
  return result;
}

/** Distinguish same-name sources in the picker without changing the original filenames. */
export function materialDisplayNames(items: readonly { name: string }[]) {
  const seen = new Set<string>();
  return items.map(item => {
    const base = item.name?.trim() ?? "";
    let label = base;
    for (let n = 2; seen.has(label); n++) label = base + " (" + n + ")";
    seen.add(label);
    return label;
  });
}
