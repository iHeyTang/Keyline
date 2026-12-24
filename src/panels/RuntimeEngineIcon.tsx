import type { RuntimePreset, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import aider from "./runtime-icons/aider.png";
import amp from "./runtime-icons/amp.svg";
import antigravity from "./runtime-icons/antigravity.svg";
import auggie from "./runtime-icons/auggie.svg";
import claude from "./runtime-icons/claude-code.svg";
import cline from "./runtime-icons/cline.svg";
import codex from "./runtime-icons/codex.svg";
import copilot from "./runtime-icons/copilot.svg";
import crush from "./runtime-icons/crush.png";
import doubao from "./runtime-icons/doubao-work.png";
import droid from "./runtime-icons/droid.svg";
import dsh from "./runtime-icons/dsh.svg";
import goose from "./runtime-icons/goose.svg";
import grok from "./runtime-icons/grok.svg";
import hermes from "./runtime-icons/hermes.png";
import kimi from "./runtime-icons/kimi.png";
import kiro from "./runtime-icons/kiro.svg";
import openclaw from "./runtime-icons/openclaw.svg";
import opencode from "./runtime-icons/opencode.svg";
import pi from "./runtime-icons/pi.svg";
import qoder from "./runtime-icons/qoder.png";
import qwen from "./runtime-icons/qwen.svg";
import trae from "./runtime-icons/trae.svg";
import workbuddy from "./runtime-icons/workbuddy.svg";
import "./runtime-icons/appearance.css";

export type RuntimeEngineBrand = RuntimePreset;
type ProductIcon = { src: string; ink?: boolean; viewBox?: string };

// The protocol also covers retired tools. Tests check artwork against the active catalog.
// Ink marks need a light foreground when Keyline switches to dark mode.
const productIcons: Partial<Record<RuntimeEngineBrand, ProductIcon>> = {
  agy: { src: antigravity, viewBox: "2.5 2.5 19 19" },
  aider: { src: aider },
  amp: { src: amp },
  auggie: { src: auggie, ink: true },
  claude: { src: claude },
  cline: { src: cline, ink: true },
  codebuddy: { src: workbuddy },
  codex: { src: codex },
  copilot: { src: copilot, ink: true },
  crush: { src: crush },
  doubao: { src: doubao },
  droid: { src: droid, ink: true },
  dsh: { src: dsh, ink: true },
  goose: { src: goose, ink: true },
  grok: { src: grok, ink: true },
  hermes: { src: hermes },
  kimi: { src: kimi },
  kiro: { src: kiro },
  openclaw: { src: openclaw },
  opencode: { src: opencode, ink: true },
  pi: { src: pi, ink: true },
  qoder: { src: qoder },
  qwen: { src: qwen },
  trae: { src: trae },
};

type RuntimeIconSource = Pick<RuntimeProviderRecord, "kind" | "preset" | "id" | "name" | "command">;

export interface RuntimeEngineIconDescriptor {
  brand: RuntimeEngineBrand;
  src: string;
  ink?: boolean;
  mutedInDark?: boolean;
  viewBox?: string;
}

const INLINE_DARK_ICON_SVGS: Record<"keyline" | "acp" | "custom", string> = {
  keyline:
    "data:image/svg+xml;charset=utf-8,"
    + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24">'
        + '<path fill="#f5f7fa" fill-rule="evenodd" d="M12 4C18.3 4 23 8 23 13.2S19 19 12 19 1 18 1 13.2 5.7 4 12 4ZM7.6 9.2a1.25 1.43 0 1 0 .01 0Zm6.3 2.9q1.9-3.6 4 0a.79.79 0 0 0 1.36-.8q-3.4-5.1-6.72 0a.79.79 0 0 0 1.36.8Z"/>'
        + "</svg>",
    ),
  acp:
    "data:image/svg+xml;charset=utf-8,"
    + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#0891b2" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'
        + '<circle cx="6.5" cy="12" r="3"/><circle cx="17.5" cy="6.5" r="3"/><circle cx="17.5" cy="17.5" r="3"/>'
        + '<path d="M9.2 10.6 14.8 7.9M9.2 13.4l5.6 2.7"/>'
        + "</svg>",
    ),
  custom:
    "data:image/svg+xml;charset=utf-8,"
    + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#7c3aed" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'
        + '<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="m7.5 10 2.8 2.2-2.8 2.2M12.5 14.5h4"/>'
        + "</svg>",
    ),
};

export function resolveRuntimeEngineBrand(provider: RuntimeIconSource): RuntimeEngineBrand {
  const catalogEntry = findRuntimeCatalogEntry(provider);
  if (catalogEntry) return catalogEntry.preset;
  if (provider.preset === "acp" || provider.kind === "acp_local") return "acp";
  return "custom";
}

export function resolveRuntimeEngineIconDescriptor(
  provider: RuntimeIconSource,
): RuntimeEngineIconDescriptor {
  const brand = resolveRuntimeEngineBrand(provider);
  const icon = productIcons[brand];
  if (icon) {
    return {
      brand,
      src: icon.src,
      ...(icon.ink ? { ink: true } : {}),
      ...(brand === "qwen" ? { mutedInDark: true } : {}),
      ...(icon.viewBox ? { viewBox: icon.viewBox } : {}),
    };
  }
  const fallbackKey: "keyline" | "acp" | "custom" = brand === "keyline"
    ? "keyline"
    : brand === "acp"
      ? "acp"
      : "custom";
  return {
    brand,
    src: INLINE_DARK_ICON_SVGS[fallbackKey],
  };
}

const rasterizedDarkPngCache = new Map<string, Promise<string | null>>();

function parseViewBox(raw?: string): [number, number, number, number] {
  if (!raw) return [0, 0, 24, 24];
  const parts = raw.trim().split(/[\s,]+/).map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2]! > 0 && parts[3]! > 0) {
    return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
  }
  return [0, 0, 24, 24];
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "sync";
    img.onload = () => {
      if (typeof img.decode === "function") {
        void img.decode().then(() => resolve(img), () => resolve(img));
      } else {
        resolve(img);
      }
    };
    img.onerror = () => reject(new Error("Failed to load runtime engine icon image"));
    img.src = src;
  });
}

function hasVisibleAlpha(data: Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) {
    if (data[i]! > 0) return true;
  }
  return false;
}

function waitRenderTick(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = typeof setTimeout === "function" ? setTimeout(finish, 32) : undefined;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (timer !== undefined && typeof clearTimeout === "function") clearTimeout(timer);
        finish();
      });
    }
  });
}

/**
 * Rasterizes any runtime engine icon (SVG with filters/masks, embedded PNG, raster PNG,
 * or inline brand mark) into a Retina-crisp square PNG base64 string tailored for pure-black
 * native surfaces such as the macOS Dynamic Island collapsed pill.
 */
export function rasterizeRuntimeEngineIconPngBase64(
  provider: RuntimeIconSource,
  pixelSize = 64,
): Promise<string | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return Promise.resolve(null);
  }
  const descriptor = resolveRuntimeEngineIconDescriptor(provider);
  const size = Math.max(24, Math.min(128, Math.round(pixelSize)));
  const cacheKey = `${descriptor.brand}:${size}`;
  const cached = rasterizedDarkPngCache.get(cacheKey);
  if (cached) return cached;

  const task = (async (): Promise<string | null> => {
    try {
      const img = await loadHtmlImage(descriptor.src);
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;

      const [vx, vy, vw, vh] = parseViewBox(descriptor.viewBox);
      const natW = img.naturalWidth > 0 ? img.naturalWidth : size;
      const natH = img.naturalHeight > 0 ? img.naturalHeight : size;
      const fitScale = Math.min(24 / natW, 24 / natH);
      const boxW = natW * fitScale;
      const boxH = natH * fitScale;
      const boxX = (24 - boxW) * 0.5;
      const boxY = (24 - boxH) * 0.5;
      const scaleX = size / vw;
      const scaleY = size / vh;
      const drawX = (boxX - vx) * scaleX;
      const drawY = (boxY - vy) * scaleY;
      const drawW = boxW * scaleX;
      const drawH = boxH * scaleY;

      const drawIcon = () => {
        ctx.clearRect(0, 0, size, size);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, drawX, drawY, drawW, drawH);
      };

      drawIcon();
      let imgData = ctx.getImageData(0, 0, size, size);
      for (let attempt = 0; attempt < 3 && !hasVisibleAlpha(imgData.data); attempt += 1) {
        // WebKit can decode an embedded data-URI bitmap inside an SVG one frame after onload,
        // and requestAnimationFrame may be throttled when the macOS stage window is ordered out.
        await waitRenderTick();
        drawIcon();
        imgData = ctx.getImageData(0, 0, size, size);
      }
      if (!hasVisibleAlpha(imgData.data)) {
        rasterizedDarkPngCache.delete(cacheKey);
        return null;
      }

      if (descriptor.ink) {
        const { data } = imgData;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] === 0) continue;
          data[i] = 255 - data[i]!;
          data[i + 1] = 255 - data[i + 1]!;
          data[i + 2] = 255 - data[i + 2]!;
        }
        ctx.putImageData(imgData, 0, 0);
      } else if (descriptor.mutedInDark) {
        const { data } = imgData;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] === 0) continue;
          for (let c = 0; c < 3; c += 1) {
            const v = data[i + c]! / 255;
            const adjusted = ((v - 0.5) * 0.72 + 0.5) * 1.65;
            data[i + c] = Math.max(0, Math.min(255, Math.round(adjusted * 255)));
          }
        }
        ctx.putImageData(imgData, 0, 0);
      }

      const dataUrl = canvas.toDataURL("image/png");
      const prefix = "data:image/png;base64,";
      if (!dataUrl.startsWith(prefix)) {
        rasterizedDarkPngCache.delete(cacheKey);
        return null;
      }
      return dataUrl.slice(prefix.length);
    } catch {
      rasterizedDarkPngCache.delete(cacheKey);
      return null;
    }
  })();

  rasterizedDarkPngCache.set(cacheKey, task);
  return task;
}

export function RuntimeEngineIcon({
  provider,
  size = 17,
  monochrome = false,
  className,
}: {
  provider: RuntimeIconSource;
  size?: number;
  monochrome?: boolean;
  className?: string;
}) {
  const brand = resolveRuntimeEngineBrand(provider);
  const icon = productIcons[brand];
  if (icon) {
    const { src, ink, viewBox } = icon;
    // Each SVG remains an independent image, so repeated gradient and mask IDs cannot collide.
    return (
      <svg className={className} width={size} height={size} aria-hidden="true"
        data-runtime-brand={brand} data-runtime-ink={ink} viewBox={viewBox ?? "0 0 24 24"}
        filter={monochrome ? "grayscale(1)" : undefined}>
        <image href={src} width="24" height="24" />
      </svg>
    );
  }

  switch (brand) {
    case "keyline":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill={monochrome ? "currentColor" : "var(--keyline-text-primary, currentColor)"}
            fillRule="evenodd"
            d="M12 4C18.3 4 23 8 23 13.2S19 19 12 19 1 18 1 13.2 5.7 4 12 4ZM7.6 9.2a1.25 1.43 0 1 0 .01 0Zm6.3 2.9q1.9-3.6 4 0a.79.79 0 0 0 1.36-.8q-3.4-5.1-6.72 0a.79.79 0 0 0 1.36.8Z"
          />
        </svg>
      );

    case "acp":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#0891b2"}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="6.5" cy="12" r="3" />
          <circle cx="17.5" cy="6.5" r="3" />
          <circle cx="17.5" cy="17.5" r="3" />
          <path d="M9.2 10.6 14.8 7.9M9.2 13.4l5.6 2.7" />
        </svg>
      );

    case "custom":
    default:
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#7c3aed"}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <path d="m7.5 10 2.8 2.2-2.8 2.2M12.5 14.5h4" />
        </svg>
      );
  }
}
