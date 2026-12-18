import type { Frame } from "@mofli/core";
import { createSvgRenderer } from "@mofli/core/browser";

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
   * "canvas" renders WebGL2 tactile materials via @mofli/core 0.6's native 8-layer
   * synchronous sibling <canvas> + split <svg> WebKit mirror pipeline (preserving exact
   * 3D z-order across stage.desk, behind, body, eyes, head.overlay, stage.under-hands,
   * 3D paws, and stage.over-hands props without <foreignObject> scaling bugs).
   * "none" renders pure vector SVG with zero WebGL2 layers.
   */
  surfaceMode?: "canvas" | "none";
  debug?: boolean;
}

type SvgRendererInstance = ReturnType<typeof createSvgRenderer>;

export interface MofliRenderer {
  svg: SVGSVGElement;
  render(frame: Frame): void;
  hitTest(clientX: number, clientY: number): ReturnType<SvgRendererInstance["hitTest"]>;
  hitTestAttachment(clientX: number, clientY: number): ReturnType<SvgRendererInstance["hitTestAttachment"]>;
  getMountClientPoint(
    mountId: string,
    member?: string,
  ): ReturnType<SvgRendererInstance["getMountClientPoint"]>;
  toSvgString(): string;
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

/**
 * Cross-platform WebKit-safe Mofli renderer wrapper backed directly by
 * `@mofli/core/browser`'s native 0.6 8-layer mirror compositor.
 *
 * Enabling `webkitMirror: true` whenever `surfaceMode === "canvas"` keeps rendering
 * identical across macOS WKWebView, iOS Safari PWA, and Chromium/WebView2 while also
 * allowing `mofli-static-cache.ts` to snapshot every composited GPU + SVG layer cleanly.
 */
export function createMofliRenderer(
  container: HTMLElement,
  options: MofliRendererOptions = {},
): MofliRenderer {
  const surfaceMode = options.surfaceMode ?? "canvas";
  const inner = createSvgRenderer(container, {
    surfaceMode,
    debug: options.debug,
    webkitMirror: surfaceMode === "canvas",
  });

  let dead = false;

  return {
    svg: inner.svg,
    render(frame: Frame) {
      if (dead) return;
      inner.render(frame);
    },
    hitTest(clientX: number, clientY: number) {
      return inner.hitTest(clientX, clientY);
    },
    hitTestAttachment(clientX: number, clientY: number) {
      return inner.hitTestAttachment(clientX, clientY);
    },
    getMountClientPoint(mountId: string, member?: string) {
      return inner.getMountClientPoint(mountId, member);
    },
    toSvgString() {
      return inner.toSvgString();
    },
    setDebug(value: boolean) {
      if (dead) return;
      inner.setDebug(value);
    },
    destroy() {
      if (dead) return;
      dead = true;
      inner.destroy();
    },
  };
}
