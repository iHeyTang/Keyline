import type { PartnerAvatarSize } from "./PartnerAvatar";

const STATIC_BITMAP_CACHE_LIMIT = 128;
const OVERFLOW_PAD_RATIO = 0.16; // Matches 132% box (-16% inset) so ears/wings/halos/props never clip

const STATIC_BITMAP_PX: Record<PartnerAvatarSize, number> = {
  xs: 64,
  sm: 88,
  md: 128,
  lg: 184,
  dot: 192,
  hero: 280,
  stage: 320,
  pet: 280,
};

const bitmapUrlCache = new Map<string, string>();
const inFlightCaptures = new Set<string>();

export function staticMofliCacheKey(configSig: string, size: PartnerAvatarSize): string {
  return `${STATIC_BITMAP_PX[size]}|${configSig}`;
}

export function getCachedStaticMofliUrl(configSig: string, size: PartnerAvatarSize): string | null {
  if (!configSig) return null;
  const key = staticMofliCacheKey(configSig, size);
  const hit = bitmapUrlCache.get(key);
  if (!hit) return null;
  // Refresh LRU recency
  bitmapUrlCache.delete(key);
  bitmapUrlCache.set(key, hit);
  return hit;
}

function storeCachedUrl(key: string, url: string) {
  const existing = bitmapUrlCache.get(key);
  if (existing) {
    URL.revokeObjectURL(url);
    return;
  }
  bitmapUrlCache.set(key, url);
  if (bitmapUrlCache.size > STATIC_BITMAP_CACHE_LIMIT) {
    const oldestKey = bitmapUrlCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestUrl = bitmapUrlCache.get(oldestKey);
      bitmapUrlCache.delete(oldestKey);
      if (oldestUrl) URL.revokeObjectURL(oldestUrl);
    }
  }
}

/**
 * Converts a CSS coordinate or dimension (`px` or `%`) produced by `@mofli/core` 0.6's
 * sibling WebKit mirror layers into percentages relative to the main `<svg>` box.
 */
export function parseCssCoordToPercent(
  raw: string,
  refOriginPx: number,
  refSpanPx: number,
  fallbackPct: number,
  isSize: boolean,
): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallbackPct;
  const num = Number.parseFloat(trimmed);
  if (!Number.isFinite(num)) return fallbackPct;
  if (trimmed.endsWith("%")) return num;
  if (trimmed.endsWith("px") && refSpanPx > 0.5) {
    return ((isSize ? num : num - refOriginPx) / refSpanPx) * 100;
  }
  if (num === 0) {
    if (isSize) return 0;
    const pct = refSpanPx > 0.5 ? (-refOriginPx / refSpanPx) * 100 : 0;
    return pct === 0 ? 0 : pct;
  }
  return fallbackPct;
}

function loadSvgElementAsImage(
  svg: SVGSVGElement,
  boxPx: number,
  sharedDefs: Element | null,
): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    try {
      const clone = svg.cloneNode(true) as SVGSVGElement;
      // Strip <foreignObject> so WebKit never taints the target 2D canvas
      const foreignObjects = clone.querySelectorAll("foreignObject, foreignobject");
      for (let i = 0; i < foreignObjects.length; i += 1) {
        foreignObjects[i]!.remove();
      }
      // Split SVG layers (under/prop/over) reference <defs> from the main <svg>; copy <defs>
      // into standalone serialized SVG blobs so gradients, masks, and clipPaths resolve cleanly.
      if (sharedDefs && !clone.querySelector("defs")) {
        clone.insertBefore(sharedDefs.cloneNode(true), clone.firstChild);
      }
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      clone.setAttribute("width", String(boxPx));
      clone.setAttribute("height", String(boxPx));
      // Expand viewBox symmetrically to match OVERFLOW_PAD_RATIO so ears/wings/halos/props stay visible
      const rawVb = (clone.getAttribute("viewBox") ?? "0 0 320 320").trim().split(/[\s,]+/).map(Number);
      if (rawVb.length === 4 && rawVb.every(Number.isFinite) && rawVb[2]! > 0 && rawVb[3]! > 0) {
        const [vx, vy, vw, vh] = rawVb as [number, number, number, number];
        const padX = vw * OVERFLOW_PAD_RATIO;
        const padY = vh * OVERFLOW_PAD_RATIO;
        clone.setAttribute("viewBox", `${vx - padX} ${vy - padY} ${vw + padX * 2} ${vh + padY * 2}`);
      }
      const xml = new XMLSerializer().serializeToString(clone);
      const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
      const blobUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        URL.revokeObjectURL(blobUrl);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(blobUrl);
        resolve(null);
      };
      img.src = blobUrl;
    } catch {
      resolve(null);
    }
  });
}

/**
 * Composites a freshly rendered static Mofli host (all 8 `@mofli/core` 0.6 layers:
 * `underSvg`, `behind`/`body`/`mid`/`overlay` GPU mirrors, main `<svg>`, `propSvg`,
 * and `overSvg`) into a single crisp Retina PNG Blob URL so every subsequent mount
 * of the same partner avatar renders as one `<img>` with zero WebGL2/SVG/DOM cost.
 */
export function scheduleStaticMofliBitmapCapture(
  host: HTMLElement,
  configSig: string,
  size: PartnerAvatarSize,
): void {
  if (!configSig || typeof document === "undefined" || typeof XMLSerializer === "undefined") return;
  const key = staticMofliCacheKey(configSig, size);
  if (bitmapUrlCache.has(key) || inFlightCaptures.has(key)) return;
  inFlightCaptures.add(key);

  const innerPx = STATIC_BITMAP_PX[size];
  const padPx = Math.round(innerPx * OVERFLOW_PAD_RATIO);
  const totalPx = innerPx + padPx * 2;

  // Snapshot child layers synchronously before host can be unmounted/cleaned up
  const children = Array.from(host.children) as HTMLElement[];
  const mainSvg = children.find(
    (child) => child.tagName.toLowerCase() === "svg" && !child.hasAttribute("data-mofli-surface-svg"),
  ) as SVGSVGElement | undefined;
  const sharedDefs = mainSvg?.querySelector("defs")?.cloneNode(true) as Element | null ?? null;

  // Measure main <svg> in host's untransformed local padding-box CSS pixels (mirrors svg.js math)
  const hostRect = host.getBoundingClientRect();
  const svgRect = mainSvg?.getBoundingClientRect();
  const hostOffsetW = host.offsetWidth || host.clientWidth;
  const hostOffsetH = host.offsetHeight || host.clientHeight;
  const hostScaleX = hostOffsetW > 0 && hostRect.width > 0.5 ? hostRect.width / hostOffsetW : 1;
  const hostScaleY = hostOffsetH > 0 && hostRect.height > 0.5 ? hostRect.height / hostOffsetH : 1;
  const refW = svgRect && svgRect.width > 0.5 ? svgRect.width / hostScaleX : (hostOffsetW || 0);
  const refH = svgRect && svgRect.height > 0.5 ? svgRect.height / hostScaleY : (hostOffsetH || 0);
  const refLeft = svgRect && hostRect.width > 0.5
    ? (svgRect.left - hostRect.left) / hostScaleX - (host.clientLeft || 0)
    : 0;
  const refTop = svgRect && hostRect.height > 0.5
    ? (svgRect.top - hostRect.top) / hostScaleY - (host.clientTop || 0)
    : 0;

  const layers: Array<{
    zIndex: number;
    order: number;
    kind: "canvas" | "svg";
    canvasCopy?: HTMLCanvasElement;
    svgNode?: SVGSVGElement;
    leftPct: number;
    topPct: number;
    widthPct: number;
    heightPct: number;
  }> = [];

  let order = 0;
  for (const child of children) {
    if (child.style.display === "none") continue;
    const zIndex = Number.parseInt(child.style.zIndex || "0", 10) || 0;
    const tag = child.tagName.toLowerCase();
    if (tag === "canvas") {
      const src = child as HTMLCanvasElement;
      if (src.width <= 0 || src.height <= 0) continue;
      const copy = document.createElement("canvas");
      copy.width = src.width;
      copy.height = src.height;
      const copyCtx = copy.getContext("2d");
      if (!copyCtx) continue;
      try {
        copyCtx.drawImage(src, 0, 0);
      } catch {
        continue;
      }
      layers.push({
        zIndex,
        order: order++,
        kind: "canvas",
        canvasCopy: copy,
        leftPct: parseCssCoordToPercent(child.style.left, refLeft, refW, 0, false),
        topPct: parseCssCoordToPercent(child.style.top, refTop, refH, 0, false),
        widthPct: parseCssCoordToPercent(child.style.width, refLeft, refW, 100, true),
        heightPct: parseCssCoordToPercent(child.style.height, refTop, refH, 100, true),
      });
    } else if (tag === "svg") {
      layers.push({
        zIndex,
        order: order++,
        kind: "svg",
        svgNode: child.cloneNode(true) as SVGSVGElement,
        leftPct: 0,
        topPct: 0,
        widthPct: 100,
        heightPct: 100,
      });
    }
  }

  if (layers.length === 0) {
    inFlightCaptures.delete(key);
    return;
  }

  layers.sort((a, b) => a.zIndex - b.zIndex || a.order - b.order);

  void (async () => {
    try {
      const out = document.createElement("canvas");
      out.width = totalPx;
      out.height = totalPx;
      const ctx = out.getContext("2d");
      if (!ctx) return;

      for (const layer of layers) {
        if (layer.kind === "canvas" && layer.canvasCopy) {
          const dx = padPx + (layer.leftPct / 100) * innerPx;
          const dy = padPx + (layer.topPct / 100) * innerPx;
          const dw = (layer.widthPct / 100) * innerPx;
          const dh = (layer.heightPct / 100) * innerPx;
          ctx.drawImage(layer.canvasCopy, dx, dy, dw, dh);
        } else if (layer.kind === "svg" && layer.svgNode) {
          const img = await loadSvgElementAsImage(layer.svgNode, totalPx, sharedDefs);
          if (!img) return;
          ctx.drawImage(img, 0, 0, totalPx, totalPx);
        }
      }

      const blob = await new Promise<Blob | null>((resolve) => {
        try {
          out.toBlob(resolve, "image/png");
        } catch {
          resolve(null);
        }
      });
      if (!blob) return;
      storeCachedUrl(key, URL.createObjectURL(blob));
    } finally {
      inFlightCaptures.delete(key);
    }
  })();
}
