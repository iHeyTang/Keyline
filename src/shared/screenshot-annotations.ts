import { tr } from "./i18n.ts";

export type AnnotationTool = "none" | "rect" | "arrow" | "mosaic";

export const ANNOTATION_COLORS = [
  {
    id: "red" as const,
    value: "#ef4444" as const,
    get label(): string {
      return tr("红色", "Red");
    },
  },
  {
    id: "amber" as const,
    value: "#f59e0b" as const,
    get label(): string {
      return tr("橙黄", "Amber");
    },
  },
  {
    id: "blue" as const,
    value: "#2563eb" as const,
    get label(): string {
      return tr("蓝色", "Blue");
    },
  },
] as const;

export type AnnotationColor = (typeof ANNOTATION_COLORS)[number]["value"];

export type ShotAnnotation =
  | {
      id: string;
      kind: "rect";
      /** Normalized 0..1 relative to selection box */
      x: number;
      y: number;
      w: number;
      h: number;
      color: string;
    }
  | {
      id: string;
      kind: "arrow";
      /** Normalized 0..1 relative to selection box */
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color: string;
    }
  | {
      id: string;
      kind: "mosaic";
      /** Normalized 0..1 relative to selection box */
      x: number;
      y: number;
      w: number;
      h: number;
    };

export interface ArrowGeometry {
  shaftEndX: number;
  shaftEndY: number;
  tipX: number;
  tipY: number;
  leftX: number;
  leftY: number;
  rightX: number;
  rightY: number;
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function normalizeUnitBox(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): { x: number; y: number; w: number; h: number } {
  const sx = clampUnit(startX);
  const sy = clampUnit(startY);
  const ex = clampUnit(endX);
  const ey = clampUnit(endY);
  const x = Math.min(sx, ex);
  const y = Math.min(sy, ey);
  return {
    x,
    y,
    w: Math.max(0, Math.max(sx, ex) - x),
    h: Math.max(0, Math.max(sy, ey) - y),
  };
}

export function isMeaningfulAnnotation(
  annotation: ShotAnnotation,
  selectionWidth: number,
  selectionHeight: number,
): boolean {
  const sw = Math.max(1, selectionWidth);
  const sh = Math.max(1, selectionHeight);
  if (annotation.kind === "arrow") {
    const dx = (annotation.x2 - annotation.x1) * sw;
    const dy = (annotation.y2 - annotation.y1) * sh;
    return Math.hypot(dx, dy) >= 8;
  }
  const pxW = annotation.w * sw;
  const pxH = annotation.h * sh;
  return pxW >= 6 && pxH >= 6;
}

export function computeArrowGeometry(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  headLength: number,
  headWidth: number,
): ArrowGeometry {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.001) {
    return {
      shaftEndX: x2,
      shaftEndY: y2,
      tipX: x2,
      tipY: y2,
      leftX: x2,
      leftY: y2,
      rightX: x2,
      rightY: y2,
    };
  }
  const ux = dx / dist;
  const uy = dy / dist;
  const actualHeadLen = Math.min(headLength, dist * 0.65);
  const actualHalfW = Math.min(headWidth / 2, actualHeadLen * 0.62);
  const baseX = x2 - ux * actualHeadLen;
  const baseY = y2 - uy * actualHeadLen;
  const px = -uy;
  const py = ux;
  return {
    // Slightly extend shaft into the triangle base so there is no hairline gap.
    shaftEndX: baseX + ux * Math.min(2, actualHeadLen * 0.25),
    shaftEndY: baseY + uy * Math.min(2, actualHeadLen * 0.25),
    tipX: x2,
    tipY: y2,
    leftX: baseX + px * actualHalfW,
    leftY: baseY + py * actualHalfW,
    rightX: baseX - px * actualHalfW,
    rightY: baseY - py * actualHalfW,
  };
}

/**
 * Computes a crisp pixel-block size scaled to image dimensions so sensitive
 * text and UI details are irreversibly redacted without looking smudged.
 */
export function computeMosaicBlockSize(imageWidth: number, imageHeight: number): number {
  const shortEdge = Math.min(Math.max(1, imageWidth), Math.max(1, imageHeight));
  return Math.max(10, Math.min(28, Math.round(shortEdge / 26)));
}

/**
 * Pixelates an RGBA pixel buffer in-place inside the specified pixel rectangle.
 * Pure function so it can be unit tested directly without a DOM.
 */
export function applyMosaicBlock(
  rgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  blockSize: number,
): void {
  const w = Math.max(0, Math.floor(imageWidth));
  const h = Math.max(0, Math.floor(imageHeight));
  if (w === 0 || h === 0) return;

  const x0 = Math.max(0, Math.min(w, Math.floor(rx)));
  const y0 = Math.max(0, Math.min(h, Math.floor(ry)));
  const x1 = Math.max(x0, Math.min(w, Math.ceil(rx + rw)));
  const y1 = Math.max(y0, Math.min(h, Math.ceil(ry + rh)));
  const step = Math.max(2, Math.floor(blockSize));

  for (let by = y0; by < y1; by += step) {
    const byEnd = Math.min(y1, by + step);
    for (let bx = x0; bx < x1; bx += step) {
      const bxEnd = Math.min(x1, bx + step);
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let count = 0;

      for (let py = by; py < byEnd; py++) {
        let rowOffset = (py * w + bx) * 4;
        for (let px = bx; px < bxEnd; px++) {
          rSum += rgba[rowOffset]!;
          gSum += rgba[rowOffset + 1]!;
          bSum += rgba[rowOffset + 2]!;
          aSum += rgba[rowOffset + 3]!;
          rowOffset += 4;
          count++;
        }
      }

      if (count === 0) continue;
      const rAvg = Math.round(rSum / count);
      const gAvg = Math.round(gSum / count);
      const bAvg = Math.round(bSum / count);
      const aAvg = Math.round(aSum / count);

      for (let py = by; py < byEnd; py++) {
        let rowOffset = (py * w + bx) * 4;
        for (let px = bx; px < bxEnd; px++) {
          rgba[rowOffset] = rAvg;
          rgba[rowOffset + 1] = gAvg;
          rgba[rowOffset + 2] = bAvg;
          rgba[rowOffset + 3] = aAvg;
          rowOffset += 4;
        }
      }
    }
  }
}

export function annotationsSignature(annotations: readonly ShotAnnotation[]): string {
  if (annotations.length === 0) return "";
  return annotations
    .map((ann) => {
      if (ann.kind === "arrow") {
        return `a:${ann.x1.toFixed(4)},${ann.y1.toFixed(4)},${ann.x2.toFixed(4)},${ann.y2.toFixed(4)},${ann.color}`;
      }
      if (ann.kind === "rect") {
        return `r:${ann.x.toFixed(4)},${ann.y.toFixed(4)},${ann.w.toFixed(4)},${ann.h.toFixed(4)},${ann.color}`;
      }
      return `m:${ann.x.toFixed(4)},${ann.y.toFixed(4)},${ann.w.toFixed(4)},${ann.h.toFixed(4)}`;
    })
    .join("|");
}

export function loadPngBase64Image(base64: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(tr("无法加载截图内容。", "Failed to load screenshot image.")));
    img.src = base64.startsWith("data:") ? base64 : `data:image/png;base64,${base64}`;
  });
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * Renders only the pixelated mosaic regions onto a transparent overlay canvas
 * matching the live selection box, leaving untouched areas 100% transparent.
 */
export function renderMosaicPreviewCanvas(
  canvas: HTMLCanvasElement,
  sourceImage: HTMLImageElement,
  mosaics: readonly Extract<ShotAnnotation, { kind: "mosaic" }>[],
  displayWidth: number,
  displayHeight: number,
): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.max(1, Math.round(displayWidth * dpr));
  const targetH = Math.max(1, Math.round(displayHeight * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, targetW, targetH);
  if (mosaics.length === 0) return;

  const offscreen = document.createElement("canvas");
  offscreen.width = targetW;
  offscreen.height = targetH;
  const offCtx = offscreen.getContext("2d", { willReadFrequently: true });
  if (!offCtx) return;

  offCtx.drawImage(sourceImage, 0, 0, targetW, targetH);
  const blockSize = computeMosaicBlockSize(targetW, targetH);

  for (const box of mosaics) {
    const rx = Math.floor(box.x * targetW);
    const ry = Math.floor(box.y * targetH);
    const rw = Math.max(1, Math.ceil(box.w * targetW));
    const rh = Math.max(1, Math.ceil(box.h * targetH));
    const safeX = Math.max(0, Math.min(targetW - 1, rx));
    const safeY = Math.max(0, Math.min(targetH - 1, ry));
    const safeW = Math.max(1, Math.min(targetW - safeX, rw));
    const safeH = Math.max(1, Math.min(targetH - safeY, rh));

    const region = offCtx.getImageData(safeX, safeY, safeW, safeH);
    applyMosaicBlock(region.data, safeW, safeH, 0, 0, safeW, safeH, blockSize);
    ctx.putImageData(region, safeX, safeY);
  }
}

/**
 * Bakes all mosaic privacy redactions, rectangles, and arrows onto the full-resolution
 * PNG base64 image before copying to clipboard, pinning, saving, or sending to AI.
 */
export async function bakeAnnotatedScreenshotPng(
  rawBase64: string,
  annotations: readonly ShotAnnotation[],
): Promise<string> {
  if (annotations.length === 0) {
    return rawBase64;
  }

  const img = await loadPngBase64Image(rawBase64);
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (width <= 0 || height <= 0) {
    return rawBase64;
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    return rawBase64;
  }

  ctx.drawImage(img, 0, 0, width, height);

  // Pass 1: Privacy Mosaic (always applied first so vector callouts stay sharp above it).
  const mosaics = annotations.filter((a): a is Extract<ShotAnnotation, { kind: "mosaic" }> => a.kind === "mosaic");
  if (mosaics.length > 0) {
    const imageData = ctx.getImageData(0, 0, width, height);
    const blockSize = computeMosaicBlockSize(width, height);
    for (const box of mosaics) {
      applyMosaicBlock(
        imageData.data,
        width,
        height,
        box.x * width,
        box.y * height,
        box.w * width,
        box.h * height,
        blockSize,
      );
    }
    ctx.putImageData(imageData, 0, 0);
  }

  // Pass 2: Crisp vector rectangles and arrows.
  const shortEdge = Math.min(width, height);
  const strokeWidth = Math.max(3, Math.min(9, Math.round(shortEdge / 135)));
  const headLength = strokeWidth * 4.4;
  const headWidth = strokeWidth * 3.2;

  for (const ann of annotations) {
    if (ann.kind === "rect") {
      const rx = ann.x * width;
      const ry = ann.y * height;
      const rw = ann.w * width;
      const rh = ann.h * height;
      ctx.save();
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = strokeWidth;
      ctx.lineJoin = "round";
      ctx.shadowColor = "rgba(0, 0, 0, 0.24)";
      ctx.shadowBlur = strokeWidth * 1.4;
      ctx.shadowOffsetY = Math.max(1, strokeWidth * 0.25);
      drawRoundedRectPath(ctx, rx, ry, rw, rh, Math.min(8, strokeWidth * 1.6));
      ctx.stroke();
      ctx.restore();
    } else if (ann.kind === "arrow") {
      const x1 = ann.x1 * width;
      const y1 = ann.y1 * height;
      const x2 = ann.x2 * width;
      const y2 = ann.y2 * height;
      const geom = computeArrowGeometry(x1, y1, x2, y2, headLength, headWidth);

      ctx.save();
      ctx.strokeStyle = ann.color;
      ctx.fillStyle = ann.color;
      ctx.lineWidth = strokeWidth;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.shadowColor = "rgba(0, 0, 0, 0.24)";
      ctx.shadowBlur = strokeWidth * 1.4;
      ctx.shadowOffsetY = Math.max(1, strokeWidth * 0.25);

      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(geom.shaftEndX, geom.shaftEndY);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(geom.tipX, geom.tipY);
      ctx.lineTo(geom.leftX, geom.leftY);
      ctx.lineTo(geom.rightX, geom.rightY);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  const dataUrl = canvas.toDataURL("image/png");
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : rawBase64;
}
