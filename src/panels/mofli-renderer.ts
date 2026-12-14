import type { Frame } from "@mofli/core";
import { createSvgRenderer } from "@mofli/core/browser";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface ViewBoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PercentBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MofliRendererOptions {
  /**
   * "canvas" renders WebGL2 tactile materials synchronously onto hoisted HTML <canvas>
   * layers (bypassing macOS WKWebView's broken <foreignObject><canvas> scaling AND
   * eliminating the async PNG decode flicker of surfaceMode="image").
   * "none" renders pure vector SVG with zero WebGL2 layers.
   */
  surfaceMode?: "canvas" | "none";
  debug?: boolean;
}

export interface MofliRenderer {
  svg: SVGSVGElement;
  render(frame: Frame): void;
  hitTest(clientX: number, clientY: number): ReturnType<ReturnType<typeof createSvgRenderer>["hitTest"]>;
  setDebug(value: boolean): void;
  destroy(): void;
}

const DEFAULT_VIEW_BOX: ViewBoxRect = { x: 0, y: 0, width: 320, height: 320 };

export function parseViewBox(raw: string | null | undefined): ViewBoxRect {
  if (!raw) return DEFAULT_VIEW_BOX;
  const nums = raw.trim().split(/[\s,]+/).map(Number);
  if (
    nums.length === 4
    && nums.every(Number.isFinite)
    && nums[2]! > 0
    && nums[3]! > 0
  ) {
    return { x: nums[0]!, y: nums[1]!, width: nums[2]!, height: nums[3]! };
  }
  return DEFAULT_VIEW_BOX;
}

/**
 * Maps an SVG viewBox-space rectangle into CSS percentage coordinates matching
 * SVG's default preserveAspectRatio="xMidYMid meet" layout box.
 */
export function mapViewBoxRectToPercent(
  target: ViewBoxRect,
  viewBox: ViewBoxRect,
  containerWidth = 0,
  containerHeight = 0,
): PercentBox {
  const vw = Math.max(1e-3, viewBox.width);
  const vh = Math.max(1e-3, viewBox.height);
  if (containerWidth > 0 && containerHeight > 0) {
    const scale = Math.min(containerWidth / vw, containerHeight / vh);
    const ox = (containerWidth - vw * scale) / 2;
    const oy = (containerHeight - vh * scale) / 2;
    return {
      left: ((ox + (target.x - viewBox.x) * scale) / containerWidth) * 100,
      top: ((oy + (target.y - viewBox.y) * scale) / containerHeight) * 100,
      width: ((target.width * scale) / containerWidth) * 100,
      height: ((target.height * scale) / containerHeight) * 100,
    };
  }
  return {
    left: ((target.x - viewBox.x) / vw) * 100,
    top: ((target.y - viewBox.y) / vh) * 100,
    width: (target.width / vw) * 100,
    height: (target.height / vh) * 100,
  };
}

interface HoistedSlot {
  attr: string;
  zIndex: string;
  canvas: HTMLCanvasElement | null;
  lastBoxKey: string;
  visible: boolean;
}

function findDirectForeignObject(
  bodyGroup: Element,
  attr: string,
): SVGForeignObjectElement | null {
  for (let i = 0; i < bodyGroup.children.length; i += 1) {
    const child = bodyGroup.children[i]!;
    if (child.tagName.toLowerCase() === "foreignobject" && child.hasAttribute(attr)) {
      return child as SVGForeignObjectElement;
    }
  }
  return null;
}

function formatPct(value: number): string {
  return `${Math.round(value * 10000) / 10000}%`;
}

/**
 * WebKit-safe Mofli renderer wrapper.
 *
 * Uses @mofli/core's synchronous WebGL2 -> 2D Canvas pipeline (zero PNG toDataURL encoding,
 * zero async SVG <image> decoding, zero blank-frame flicker) while hoisting the generated
 * <canvas> elements out of SVG <foreignObject> into sibling HTML layers positioned in exact
 * viewBox percentage space. Any SVG vector shapes ordered after the overlay surface
 * (such as Mofli's active status rim cues) are promoted into a lightweight top SVG layer
 * so z-order stays 100% faithful across all 46 accessories and all live states.
 */
export function createMofliRenderer(
  container: HTMLElement,
  options: MofliRendererOptions = {},
): MofliRenderer {
  const surfaceMode = options.surfaceMode ?? "canvas";
  const inner = createSvgRenderer(container, {
    surfaceMode,
    debug: options.debug,
  });
  const svg = inner.svg;
  svg.style.position = "relative";
  svg.style.zIndex = "3";

  const slots: HoistedSlot[] = [
    { attr: "data-mofli-surface-behind", zIndex: "1", canvas: null, lastBoxKey: "", visible: false },
    { attr: "data-mofli-surface", zIndex: "2", canvas: null, lastBoxKey: "", visible: false },
    { attr: "data-mofli-surface-overlay", zIndex: "4", canvas: null, lastBoxKey: "", visible: false },
  ];

  let topSvg: SVGSVGElement | null = null;
  let topBody: SVGGElement | null = null;
  let topVisible = false;
  let lastTopSig = "";
  let dead = false;

  // Cache SVG layout dimensions via ResizeObserver to eliminate 3-4x forced synchronous
  // getBoundingClientRect() layouts per animation frame inside @mofli/core and syncHoistedLayers.
  let cachedWidth = 0;
  let cachedHeight = 0;
  let cachedDomRect: DOMRect | null = null;

  const updateCachedSize = (width: number, height: number) => {
    const nextW = Number.isFinite(width) && width > 0 ? width : 0;
    const nextH = Number.isFinite(height) && height > 0 ? height : 0;
    if (nextW === cachedWidth && nextH === cachedHeight) return;
    cachedWidth = nextW;
    cachedHeight = nextH;
    if (nextW > 0 && nextH > 0) {
      cachedDomRect = {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: nextW,
        bottom: nextH,
        width: nextW,
        height: nextH,
        toJSON: () => ({ x: 0, y: 0, left: 0, top: 0, right: nextW, bottom: nextH, width: nextW, height: nextH }),
      } as DOMRect;
    } else {
      cachedDomRect = null;
    }
  };

  let resizeObserver: ResizeObserver | null = null;
  if (surfaceMode !== "none") {
    const initialW = container.clientWidth || svg.clientWidth;
    const initialH = container.clientHeight || svg.clientHeight;
    if (initialW > 0 && initialH > 0) {
      updateCachedSize(initialW, initialH);
    }
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver((entries) => {
        if (dead) return;
        const rect = entries[0]?.contentRect;
        if (rect) {
          updateCachedSize(rect.width, rect.height);
        }
      });
      resizeObserver.observe(container);
    }
  }

  const syncHoistedLayers = () => {
    if (surfaceMode === "none" || dead) return;
    const bodyGroup = svg.children[1];
    if (!bodyGroup) return;

    const viewBoxAttr = svg.getAttribute("viewBox");
    const viewBox = parseViewBox(viewBoxAttr);
    if (cachedWidth <= 0 || cachedHeight <= 0) {
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      if (cw > 0 && ch > 0) {
        updateCachedSize(cw, ch);
      }
    }

    let overlayFo: SVGForeignObjectElement | null = null;

    for (const slot of slots) {
      const fo = findDirectForeignObject(bodyGroup, slot.attr);
      if (slot.attr === "data-mofli-surface-overlay") {
        overlayFo = fo;
      }

      if (fo) {
        // Never let WebKit lay out or composite a <foreignObject> inside a scaled <svg>.
        if (fo.style.display !== "none") {
          fo.style.display = "none";
        }
        if (!slot.canvas) {
          const canvas = fo.querySelector("canvas");
          if (canvas) {
            slot.canvas = canvas;
            canvas.style.position = "absolute";
            canvas.style.pointerEvents = "none";
            canvas.style.zIndex = slot.zIndex;
            canvas.style.display = "block";
            canvas.style.transform = "none";
            container.append(canvas);
            slot.visible = true;
          }
        }
        if (slot.canvas) {
          const target: ViewBoxRect = {
            x: Number(fo.getAttribute("x") ?? viewBox.x),
            y: Number(fo.getAttribute("y") ?? viewBox.y),
            width: Number(fo.getAttribute("width") ?? viewBox.width),
            height: Number(fo.getAttribute("height") ?? viewBox.height),
          };
          const pct = mapViewBoxRectToPercent(target, viewBox, cachedWidth, cachedHeight);
          const left = formatPct(pct.left);
          const top = formatPct(pct.top);
          const width = formatPct(pct.width);
          const height = formatPct(pct.height);
          const key = `${left}|${top}|${width}|${height}`;
          if (!slot.visible) {
            slot.canvas.style.display = "block";
            slot.visible = true;
          }
          if (slot.lastBoxKey !== key) {
            slot.lastBoxKey = key;
            slot.canvas.style.left = left;
            slot.canvas.style.top = top;
            slot.canvas.style.width = width;
            slot.canvas.style.height = height;
          }
        }
      } else if (slot.canvas && slot.visible) {
        slot.canvas.style.display = "none";
        slot.visible = false;
      }
    }

    // Promote vector shapes placed AFTER the overlay surface (e.g. rim status cues)
    // so they remain crisp above the z-index:4 overlay canvas without double-painting.
    const postOverlayNodes: Element[] = [];
    if (overlayFo) {
      let cursor = overlayFo.nextElementSibling;
      while (cursor) {
        if (cursor.tagName.toLowerCase() !== "foreignobject") {
          postOverlayNodes.push(cursor);
        }
        cursor = cursor.nextElementSibling;
      }
    }

    if (postOverlayNodes.length > 0) {
      if (!topSvg || !topBody) {
        topSvg = document.createElementNS(SVG_NS, "svg");
        topSvg.setAttribute("aria-hidden", "true");
        topSvg.style.position = "absolute";
        topSvg.style.inset = "0";
        topSvg.style.width = "100%";
        topSvg.style.height = "100%";
        topSvg.style.display = "block";
        topSvg.style.overflow = "visible";
        topSvg.style.pointerEvents = "none";
        topSvg.style.zIndex = "5";
        topBody = document.createElementNS(SVG_NS, "g");
        topSvg.append(topBody);
        container.append(topSvg);
        topVisible = true;
      }
      const nextVb = viewBoxAttr || `${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`;
      if (topSvg.getAttribute("viewBox") !== nextVb) {
        topSvg.setAttribute("viewBox", nextVb);
      }
      if (!topVisible) {
        topSvg.style.display = "block";
        topVisible = true;
      }
      let nextTopSig = "";
      for (let i = 0; i < postOverlayNodes.length; i += 1) {
        const node = postOverlayNodes[i] as SVGElement;
        if (node.style.visibility !== "hidden") {
          node.style.visibility = "hidden";
        }
        nextTopSig += node.outerHTML;
      }
      if (nextTopSig !== lastTopSig) {
        lastTopSig = nextTopSig;
        const frag = document.createDocumentFragment();
        for (let i = 0; i < postOverlayNodes.length; i += 1) {
          const clone = postOverlayNodes[i]!.cloneNode(true) as SVGElement;
          clone.style.removeProperty("visibility");
          frag.append(clone);
        }
        topBody.replaceChildren(frag);
      }
    } else if (topSvg && topBody && topVisible) {
      lastTopSig = "";
      topBody.replaceChildren();
      topSvg.style.display = "none";
      topVisible = false;
    }
  };

  return {
    svg,
    render(frame: Frame) {
      if (dead) return;
      if (surfaceMode !== "none" && cachedDomRect) {
        const nativeRect = svg.getBoundingClientRect;
        const frozenRect = cachedDomRect;
        svg.getBoundingClientRect = () => frozenRect;
        try {
          inner.render(frame);
        } finally {
          svg.getBoundingClientRect = nativeRect;
        }
      } else {
        inner.render(frame);
      }
      syncHoistedLayers();
    },
    hitTest(clientX: number, clientY: number) {
      return inner.hitTest(clientX, clientY);
    },
    setDebug(value: boolean) {
      inner.setDebug(value);
    },
    destroy() {
      if (dead) return;
      dead = true;
      resizeObserver?.disconnect();
      resizeObserver = null;
      cachedDomRect = null;
      lastTopSig = "";
      for (const slot of slots) {
        slot.canvas?.remove();
        slot.canvas = null;
      }
      topSvg?.remove();
      topSvg = null;
      topBody = null;
      inner.destroy();
    },
  };
}
