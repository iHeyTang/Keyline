import { MAX_TOOL_FILES, MAX_TOOL_INPUT_BYTES } from "../../packages/agent/material-input.ts";
import type { TableSheet } from "../../packages/agent/table-layout.ts";
import { tr } from "./i18n.ts";

export type TextDropFile = { dropId?: string; name: string; mime: string; text?: string; sheets?: TableSheet[]; error?: string };
export type TextDropLimits = {
  maxFiles?: number; maxBytes?: number; extensions?: string[];
  extract?: (name: string, mime: string, bytes: Uint8Array) => Promise<TextDropFile>;
};

export function fileDropExtensions(extensions?: string[]) {
  if (!Array.isArray(extensions)) return [];
  return extensions.filter(e => typeof e === "string" && /^[a-z0-9_-]{1,24}$/i.test(e)).map(e => e.toLowerCase());
}

/** Read the selected batch in order. Never silently truncate files or replace invalid UTF-8. */
export async function readTextDrop(files: File[], limits: TextDropLimits): Promise<TextDropFile[]> {
  const bound = (value: number | undefined, max: number) =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : max;
  const count = bound(limits.maxFiles, MAX_TOOL_FILES);
  const bytes = bound(limits.maxBytes, MAX_TOOL_INPUT_BYTES);
  if (files.length > count) throw new Error(tr(
    "选了 {n} 份，还能添加 {max} 份。请减少后重选。",
    "Selected {n} files. Choose up to {max}.", { n: files.length, max: count }));
  if (files.reduce((n, f) => n + f.size, 0) > bytes) throw new Error(tr(
    "文件合计超限，还可添加 {size} KiB。请拆分或减少文件。",
    "Too much data. Split the files or choose up to {size} KiB.", { size: Math.floor(bytes / 1024) }));
  const extensions = fileDropExtensions(limits.extensions);
  const invalid = files.find(f => extensions.length && !extensions.some(ext => f.name.toLowerCase().endsWith("." + ext)));
  if (!limits.extract && invalid) throw new Error(tr("{name} 格式不支持，请选择 {types}。", "Unsupported file {name}. Choose {types}.",
    { name: invalid.name, types: extensions.join(" / ").toUpperCase() }));
  const batch: TextDropFile[] = [];
  for (const file of files) {
    const failed = (error: string) => {
      if (!limits.extract) throw new Error(error);
      batch.push({ name: file.name, mime: file.type, error });
    };
    if (extensions.length && !extensions.some(ext => file.name.toLowerCase().endsWith("." + ext))) {
      failed(tr("格式不支持，请选择 {types}。", "Unsupported file format. Choose {types}.",
        { types: extensions.join(" / ").toUpperCase() }));
      continue;
    }
    let contents;
    try { contents = await file.arrayBuffer(); }
    catch { failed(tr("无法读取 {name}，请重新选择。", "Cannot read {name}. Select it again.", { name: file.name })); continue; }
    if (limits.extract && /\.(xlsx|pdf|png|jpe?g)$/i.test(file.name)) {
      batch.push(await limits.extract(file.name, file.type, new Uint8Array(contents)));
      continue;
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
      if (text.includes("\u0000")) throw new Error();
      batch.push({ name: file.name, mime: file.type || "text/plain", text });
    } catch {
      failed(tr("{name} 需要另存为 UTF-8 文本再导入。", "Save {name} as UTF-8 text and retry.", { name: file.name }));
    }
  }
  return batch;
}
