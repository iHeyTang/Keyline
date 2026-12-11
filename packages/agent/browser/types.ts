import type { BrowserBackendKind } from "../protocol.ts";

export interface BrowserOverlayBanner {
  mode: "agent" | "awaiting_human" | "human";
  message: string;
}

export interface BrowserPageElement {
  ref: string;
  tag: string;
  role?: string;
  label: string;
  type?: string;
  value?: string;
  href?: string;
  disabled?: boolean;
}

export interface BrowserPageSnapshot {
  url: string;
  title: string;
  textExcerpt: string;
  elements: BrowserPageElement[];
}

export interface BrowserClickTarget {
  ref?: string;
  selector?: string;
}

export interface BrowserClickResult {
  ok: boolean;
  url: string;
  title: string;
  clickedLabel?: string;
  error?: string;
}

export interface BrowserTypeTarget {
  ref?: string;
  selector?: string;
  text: string;
  clear?: boolean;
  submit?: boolean;
}

export interface BrowserTypeResult {
  ok: boolean;
  url: string;
  title: string;
  error?: string;
}

export type BrowserScrollDirection = "down" | "up" | "top" | "bottom";

export interface BrowserScrollResult {
  scrollY: number;
  scrollHeight: number;
}

export interface BrowserScreenshotResult {
  base64: string;
  mimeType: "image/png";
  width?: number;
  height?: number;
}

export type BrowserNavigateAction = "url" | "back" | "forward" | "reload";

export interface BrowserPageLocation {
  url: string;
  title: string;
}

export interface ControlledBrowserDriver {
  readonly backend: BrowserBackendKind;
  isAlive(): boolean;
  open(url: string, opts?: { visible?: boolean }): Promise<BrowserPageLocation>;
  navigate(action: BrowserNavigateAction, url?: string): Promise<BrowserPageLocation>;
  snapshot(opts?: { maxElements?: number; maxTextChars?: number }): Promise<BrowserPageSnapshot>;
  click(target: BrowserClickTarget): Promise<BrowserClickResult>;
  type(target: BrowserTypeTarget): Promise<BrowserTypeResult>;
  scroll(direction: BrowserScrollDirection, amountPx?: number): Promise<BrowserScrollResult>;
  screenshot(): Promise<BrowserScreenshotResult>;
  bringToFront(banner?: BrowserOverlayBanner): Promise<void>;
  setOverlayBanner(banner: BrowserOverlayBanner | null): Promise<void>;
  close(): Promise<void>;
}

export function assertSafeHttpUrl(rawUrl: string, allowAboutBlank = false): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("请输入有效的网页地址（以 http:// 或 https:// 开头）。");
  }
  if (allowAboutBlank && trimmed === "about:blank") {
    return trimmed;
  }
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`无效的网页地址：${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`出于安全限制，受控浏览器仅支持 http:// 与 https:// 协议（收到 ${parsed.protocol}）。`);
  }
  return parsed.toString();
}
