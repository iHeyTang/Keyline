import type { ImageContent } from "@earendil-works/pi-ai";
import { preview } from "./pi-vision.ts";

type Block = { type: string; text?: string; data?: string; mimeType?: string };
export type ToolResponse = { content: Block[]; isError?: boolean };

// A real tool image must be a separate Pi block. Never feed base64 through the
// tokenizer, follow URLs in tool output or fetch arbitrary IDs from plugins.
export async function unpackToolResult(
  name: string, result: ToolResponse, view?: (id: string) => Promise<ToolResponse>,
) {
  let text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  const images: ImageContent[] = [];
  function push(base64: string) {
    if (base64.length > 23_000_000) throw new Error();
    const p = preview(Buffer.from(base64, "base64"));
    images.push({ type: "image", mimeType: p.mimeType, data: p.base64 });
    return p.original;
  }
  if (!result.isError) {
    for (const block of result.content) {
      if (block.type === "image" && block.data && images.length < 2) {
        try { push(block.data); } catch { text += "\n图片解码失败或过大。"; }
      }
    }
    if (name === "browser_screenshot" || name === "view_image") {
      try {
        const payload = JSON.parse(text);
        const raw = payload.base64;
        delete payload.base64;
        text = JSON.stringify(payload);
        if (raw) {
          const original = push(raw);
          text = JSON.stringify({ original, ...payload });
        } else if (view && name === "browser_screenshot" && payload.artifact?.id && !images.length) {
          const response = await view(payload.artifact.id);
          if (response.isError) throw new Error();
          const image = JSON.parse(response.content[0].text!);
          push(image.base64);
          text = JSON.stringify({ ...payload, original: image.original });
        }
        if (!images.length) text += "\n未取得视觉预览，仅有文件回执。";
      } catch {
        // Do not leak malformed image data into the text path.
        if (/base64/i.test(text)) text = "";
        text += "\n图片预览失败。请缩小范围或改用页面快照。";
      }
    }
  }
  return { text, images };
}
