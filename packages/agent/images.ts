import type { ImageContent } from "@earendil-works/pi-ai";
import { MAX_UPLOAD_BYTES, type Artifact, type Connection } from "./protocol.ts";
import type { AgentStore } from "./store.ts";

const MAX_IMAGE_PIXELS = 32 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

type ImageHeader = { mimeType: string; width: number; height: number };

function imageHeader(data: Buffer): ImageHeader | undefined {
  if (data.length >= 33 && data.subarray(0, 8).equals(PNG_SIGNATURE) &&
      data.readUInt32BE(8) === 13 && data.toString("ascii", 12, 16) === "IHDR") {
    return { mimeType: "image/png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }

  const signature = data.toString("ascii", 0, 6);
  if (data.length >= 13 && (signature === "GIF87a" || signature === "GIF89a")) {
    return { mimeType: "image/gif", width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  }

  if (data.length >= 30 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    const mimeType = "image/webp";
    const encoding = data.toString("ascii", 12, 16);
    if (encoding === "VP8X") return { mimeType, width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
    if (encoding === "VP8L" && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return { mimeType, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (encoding === "VP8 " && data.readUIntLE(23, 3) === 0x2a019d) {
      return { mimeType, width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    }
  }

  if (data[0] === 0xff && data[1] === 0xd8) {
    for (let cursor = 2; cursor + 3 < data.length;) {
      if (data[cursor++] !== 0xff) return;
      while (data[cursor] === 0xff) cursor++;
      const marker = data[cursor++];
      if (cursor + 1 >= data.length || marker === 0xd9 || marker === 0xda) return;
      const size = data.readUInt16BE(cursor);
      if (size < 2 || cursor + size > data.length) return;
      if (size >= 7 && [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { mimeType: "image/jpeg", width: data.readUInt16BE(cursor + 5), height: data.readUInt16BE(cursor + 3) };
      }
      cursor += size;
    }
  }
}

export function prepareModelImage(store: AgentStore, artifact: Artifact, provider: Connection["provider"]):
  { image: ImageContent } | { error: string } {
  // Direct uploads to DeepSeek accept 32 MiB. The smaller Keyline attachment limit applies here.
  const maxBytes = provider === "deepseek" ? MAX_UPLOAD_BYTES : 4 * 1024 * 1024;
  const maxEdge = provider === "deepseek" ? 8_192 : 8_000;
  if (artifact.size < 1) return { error: "图片文件为空。" };
  if (artifact.size > maxBytes) return { error: `图片超过单张 ${maxBytes / (1024 * 1024)} MiB 的发送上限，可以压缩后重试。` };
  const { buffer } = store.readArtifact(artifact.id, 0, artifact.size, maxBytes);
  const header = imageHeader(buffer);
  if (!header) return { error: "无法识别这份图片文件，可以重新导出为 PNG 或 JPEG 后发送。" };
  const { width, height, mimeType } = header;
  if (!width || !height) return { error: "图片文件中的宽度或高度无效。" };
  if (width > maxEdge || height > maxEdge || width * height > MAX_IMAGE_PIXELS) {
    return { error: `这张图为 ${width} × ${height} 像素，超过图片尺寸上限，可以缩小或分图后发送。` };
  }
  return { image: { type: "image", data: buffer.toString("base64"), mimeType } };
}
