import { tr } from "./i18n.ts";

type ToolExportPayload = { base64?: unknown; text?: unknown; filename?: unknown };

/** Check both tool bridges before invoking a native dialog or creating a browser download. */
export function toolExportError(action: "copy_image" | "save_file", payload: ToolExportPayload): string | null {
  const { base64, filename, text } = payload;
  if (action === "save_file" && (typeof filename !== "string" || !filename.trim())) {
    return tr("请提供导出文件名。", "Provide a filename for export.");
  }
  if (action === "save_file" && base64 == null && typeof text === "string") {
    // Explicit empty text is valid (e.g. an empty log). It is not image data.
    if (!/\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|avif|ico|svg)$/i.test(String(filename).trim()) || text.trim()) return null;
  }
  if (typeof base64 !== "string" || !base64.trim() || /^data:[^,]*,\s*$/i.test(base64.trim())) {
    return action === "copy_image"
      ? tr("图片内容为空，无法复制。", "Cannot copy an empty image.")
      : tr("导出内容为空，请先生成内容再保存。", "There is nothing to export. Generate content before saving.");
  }
  if (action === "save_file" && typeof text === "string") {
    return tr("请只提供文本或二进制内容中的一种。", "Provide either text or binary content, not both.");
  }
  return null;
}
