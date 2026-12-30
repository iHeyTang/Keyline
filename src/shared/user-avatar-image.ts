import { tr } from "./i18n";

const MAX_SOURCE_AVATAR_BYTES = 15 * 1024 * 1024;
const TARGET_AVATAR_SIZE = 256;
const MAX_ENCODED_DATA_URL_LENGTH = 680_000;

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(
      new Error(tr("无法读取所选图片，请换一张 PNG、JPEG 或 WebP 图片。", "Could not read the selected image. Try another PNG, JPEG, or WebP file.")),
    );
    img.src = src;
  });
}

/**
 * Center-crops an uploaded image file to a 256×256 square and compresses it
 * as WebP (with white-backed JPEG fallback) so it stays compact and fast across devices.
 */
export async function prepareAvatarImageDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error(tr("请选择图片文件（PNG、JPEG 或 WebP）。", "Please choose an image file (PNG, JPEG, or WebP)."));
  }
  if (file.size <= 0) {
    throw new Error(tr("所选图片为空，请重新选择。", "The selected image is empty. Please choose another."));
  }
  if (file.size > MAX_SOURCE_AVATAR_BYTES) {
    throw new Error(tr("原图超过 15 MB，请选择较小的图片。", "Image exceeds 15 MB. Please choose a smaller file."));
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width <= 0 || height <= 0) {
      throw new Error(tr("无法解析图片尺寸，请换一张图片。", "Could not determine image dimensions. Please choose another image."));
    }

    const cropSize = Math.min(width, height);
    const sx = Math.floor((width - cropSize) / 2);
    const sy = Math.floor((height - cropSize) / 2);

    const canvas = document.createElement("canvas");
    canvas.width = TARGET_AVATAR_SIZE;
    canvas.height = TARGET_AVATAR_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error(tr("当前环境不支持图片处理。", "Image processing is unavailable in this environment."));
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, sx, sy, cropSize, cropSize, 0, 0, TARGET_AVATAR_SIZE, TARGET_AVATAR_SIZE);

    let dataUrl = canvas.toDataURL("image/webp", 0.86);
    if (!dataUrl.startsWith("data:image/webp;base64,")) {
      // Fill with white before JPEG encoding so transparent PNGs do not render with a black background.
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, TARGET_AVATAR_SIZE, TARGET_AVATAR_SIZE);
      ctx.restore();
      dataUrl = canvas.toDataURL("image/jpeg", 0.88);
    }
    if (dataUrl.length > MAX_ENCODED_DATA_URL_LENGTH) {
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, TARGET_AVATAR_SIZE, TARGET_AVATAR_SIZE);
      ctx.restore();
      dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    }
    if (dataUrl.length > MAX_ENCODED_DATA_URL_LENGTH) {
      throw new Error(tr("处理后的头像仍然过大，请换一张图片。", "Processed avatar is still too large. Please choose another image."));
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
