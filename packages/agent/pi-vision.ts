import { imageSize } from "image-size";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";

const MAX_EDGE = 1600;
const MAX_PREVIEW = 960 * 1024;

// Keep originals for downloads and for lossless crops. Only a bounded view goes
// to the model. Never dereference a filename or URL supplied by a model/tool.
export function preview(bytes: Buffer, crop?: unknown) {
  if (bytes.length > 16 * 1024 * 1024) throw new Error("图片超过 16 MiB。");
  const { type, width, height } = imageSize(bytes);
  if (!type || !["png", "jpg", "gif", "webp"].includes(type) || !width || !height || width * height > 24_000_000
    || width > 32_768 || height > 32_768) throw new Error("图片格式或尺寸不支持。");
  const mimeType = type === "jpg" ? "image/jpeg" : "image/" + type;
  const original = { width, height };
  const rect = crop === undefined ? { x: 0, y: 0, width, height } : crop as typeof original & { x: number; y: number };
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)
    || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 || rect.x + rect.width > width || rect.y + rect.height > height)
    throw new Error("裁剪框必须在原图内。");
  if (!crop && bytes.length <= MAX_PREVIEW && (Math.max(width,height) <= MAX_EDGE || type === "gif" || type === "webp"))
    return { original, mimeType, base64: bytes.toString("base64") };
  if (type !== "png" && type !== "jpg") throw new Error("大图或裁剪请使用 PNG、JPEG。");
  const src = type === "png" ? PNG.sync.read(bytes) : jpeg.decode(bytes, { maxMemoryUsageInMB: 256, maxResolutionInMP: 24 });
  if (src.width !== width || src.height !== height) throw new Error("图片尺寸异常。");
  let scale = Math.min(1, MAX_EDGE / Math.max(rect.width, rect.height));
  for (let pass = 0; pass < 3; pass++, scale *= 0.7) {
    const w = Math.max(1, Math.round(rect.width * scale)), h = Math.max(1, Math.round(rect.height * scale));
    const data = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      const sy = rect.y + Math.floor((y + 0.5) * rect.height / h);
      for (let x = 0; x < w; x++) {
        const sx = rect.x + Math.floor((x + 0.5) * rect.width / w);
        const from = 4 * (sy * width + sx), to = 4 * (y * w + x);
        const alpha = src.data[from + 3] / 255;
        for (let c = 0; c < 3; c++) data[to+c] = 255 - (255 - src.data[from+c]) * alpha;
        data[to + 3] = 255;
      }
    }
    const result = jpeg.encode({data, width: w, height: h}, 88).data;
    if (result.length <= MAX_PREVIEW) return { original, rect, mimeType: "image/jpeg", base64: result.toString("base64") };
  }
  throw new Error("图片过大，请选取区域。");
}
