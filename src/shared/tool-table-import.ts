import { invoke } from "@tauri-apps/api/core";
import { tableText, type TableBox, type TableSheet } from "../../packages/agent/table-layout.ts";
import { MAX_TOOL_FILES, MAX_TOOL_INPUT_BYTES } from "../../packages/agent/material-input.ts";
import type { TextDropFile } from "./tool-file-batch.ts";
import { bytesToBase64 } from "./tool-launcher.ts";

const issue = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

async function extract(base64: string, name: string, mime: string): Promise<TextDropFile> {
  try {
    const format = name.split(".").pop()?.toLowerCase();
    const image = format !== "xlsx" && format !== "pdf";
    const sheets: TableSheet[] = image ? [{ name: "图片", text: "" }]
      : await invoke("agent_workspace_rpc", { method: "tool_extract_table", args: { format, base64 } });
    let chars = 0;
    for (const [i, sheet] of sheets.entries()) {
      if (!sheet.text.trim() && format !== "xlsx") {
        sheet.ocr = true;
        try {
          const boxes = await invoke<TableBox[]>("tool_table_ocr", { base64, page: image ? 0 : i + 1 });
          sheet.text = tableText(boxes);
          if (!sheet.text.trim()) sheet.error = "未识别到文字，请换用清晰截图或粘贴表格。";
        } catch (error) { sheet.error = issue(error); }
      }
      if ((chars += sheet.text.length) > 2_000_000) throw new Error("识别内容过长，请按页拆分后重试。");
    }
    if (!sheets.length) throw new Error("未找到表格，请换用其他文件。");
    return { name, mime, sheets };
  } catch (error) { return { name, mime, error: issue(error) }; }
}

export const extractTableBytes = (name: string, mime: string, bytes: Uint8Array) =>
  extract(bytesToBase64(bytes), name, mime);

export async function extractTableMaterials(materials: (TextDropFile & { base64?: string })[]) {
  if (materials.length > MAX_TOOL_FILES ||
    materials.reduce((size, m) => size + (m.base64?.length ?? 0), 0) > 4 * Math.ceil(MAX_TOOL_INPUT_BYTES / 3) + MAX_TOOL_FILES * 4) {
    throw new Error("所选材料过大，请拆分后重试。");
  }
  const result: TextDropFile[] = [];
  for (const m of materials) {
    result.push(m.base64 !== undefined && /\.(xlsx|pdf|png|jpe?g)$/i.test(m.name)
      ? await extract(m.base64, m.name, m.mime) : m);
  }
  return result;
}
