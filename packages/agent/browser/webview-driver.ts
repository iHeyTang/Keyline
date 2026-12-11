import {
  buildClickScript,
  buildOverlayBannerScript,
  buildPageMetaScript,
  buildScrollScript,
  buildSnapshotScript,
  buildTypeScript,
} from "./page-scripts.ts";
import {
  assertSafeHttpUrl,
  type BrowserClickResult,
  type BrowserClickTarget,
  type BrowserNavigateAction,
  type BrowserOverlayBanner,
  type BrowserPageLocation,
  type BrowserPageSnapshot,
  type BrowserScreenshotResult,
  type BrowserScrollDirection,
  type BrowserScrollResult,
  type BrowserTypeResult,
  type BrowserTypeTarget,
  type ControlledBrowserDriver,
} from "./types.ts";

export type BrowserHostCall = (method: string, args: object) => Promise<unknown>;

function unwrapEvalJson<T>(raw: unknown, fallback: T): T {
  const payload = raw && typeof raw === "object" && "result" in (raw as Record<string, unknown>)
    ? (raw as { result: unknown }).result
    : raw;
  if (typeof payload === "string") {
    try {
      return JSON.parse(payload) as T;
    } catch {
      return fallback;
    }
  }
  if (payload && typeof payload === "object") {
    return payload as T;
  }
  return fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class WebViewBrowserDriver implements ControlledBrowserDriver {
  readonly backend = "builtin_webview" as const;
  private readonly hostCall: BrowserHostCall;
  private alive = false;
  private lastBanner: BrowserOverlayBanner | null = null;

  constructor(hostCall: BrowserHostCall) {
    this.hostCall = hostCall;
  }

  isAlive(): boolean {
    return this.alive;
  }

  private async evalJson<T>(script: string, fallback: T): Promise<T> {
    if (!this.alive) {
      throw new Error("Keyline 内置浏览窗口尚未打开，请先调用 browser_open。");
    }
    const raw = await this.hostCall("browser_webview_eval", { script });
    return unwrapEvalJson<T>(raw, fallback);
  }

  private async readLocation(): Promise<BrowserPageLocation> {
    return this.evalJson<BrowserPageLocation>(buildPageMetaScript(), { url: "", title: "" });
  }

  async open(url: string, opts?: { visible?: boolean }): Promise<BrowserPageLocation> {
    const safeUrl = assertSafeHttpUrl(url, true);
    const res = await this.hostCall("browser_webview_open", {
      url: safeUrl,
      visible: opts?.visible ?? true,
    }) as { url?: string; title?: string } | null;
    this.alive = true;
    if (this.lastBanner) {
      await this.setOverlayBanner(this.lastBanner).catch(() => {});
    }
    return {
      url: typeof res?.url === "string" && res.url ? res.url : safeUrl,
      title: typeof res?.title === "string" ? res.title : "",
    };
  }

  async navigate(action: BrowserNavigateAction, url?: string): Promise<BrowserPageLocation> {
    if (action === "url") {
      return this.open(url ?? "", { visible: true });
    }
    if (!this.alive) {
      throw new Error("Keyline 内置浏览窗口尚未打开，请先调用 browser_open。");
    }
    const res = await this.hostCall("browser_webview_navigate", {
      action,
      ...(url ? { url: assertSafeHttpUrl(url, true) } : {}),
    }) as { url?: string; title?: string } | null;
    if (this.lastBanner) {
      await this.setOverlayBanner(this.lastBanner).catch(() => {});
    }
    if (typeof res?.url === "string" && res.url) {
      return { url: res.url, title: typeof res.title === "string" ? res.title : "" };
    }
    return this.readLocation();
  }

  async snapshot(opts?: { maxElements?: number; maxTextChars?: number }): Promise<BrowserPageSnapshot> {
    const result = await this.evalJson<BrowserPageSnapshot>(
      buildSnapshotScript(opts),
      { url: "", title: "", textExcerpt: "", elements: [] },
    );
    return {
      url: result.url ?? "",
      title: result.title ?? "",
      textExcerpt: result.textExcerpt ?? "",
      elements: Array.isArray(result.elements) ? result.elements : [],
    };
  }

  async click(target: BrowserClickTarget): Promise<BrowserClickResult> {
    const result = await this.evalJson<BrowserClickResult>(
      buildClickScript(target),
      { ok: false, url: "", title: "", error: "点击脚本未返回有效结果。" },
    );
    if (result.ok) {
      await delay(180);
      const loc = await this.readLocation().catch(() => ({ url: result.url, title: result.title }));
      return { ...result, url: loc.url || result.url, title: loc.title || result.title };
    }
    return result;
  }

  async type(target: BrowserTypeTarget): Promise<BrowserTypeResult> {
    const result = await this.evalJson<BrowserTypeResult>(
      buildTypeScript(target),
      { ok: false, url: "", title: "", error: "输入脚本未返回有效结果。" },
    );
    if (result.ok && target.submit) {
      await delay(280);
      const loc = await this.readLocation().catch(() => ({ url: result.url, title: result.title }));
      return { ...result, url: loc.url || result.url, title: loc.title || result.title };
    }
    return result;
  }

  async scroll(direction: BrowserScrollDirection, amountPx?: number): Promise<BrowserScrollResult> {
    return this.evalJson<BrowserScrollResult>(
      buildScrollScript(direction, amountPx),
      { scrollY: 0, scrollHeight: 0 },
    );
  }

  async screenshot(): Promise<BrowserScreenshotResult> {
    if (!this.alive) {
      throw new Error("Keyline 内置浏览窗口尚未打开。");
    }
    const res = await this.hostCall("browser_webview_screenshot", {}) as {
      base64?: string;
      mimeType?: string;
      width?: number;
      height?: number;
    } | null;
    if (!res?.base64) {
      throw new Error("内置浏览窗口截图返回为空。");
    }
    return {
      base64: res.base64,
      mimeType: "image/png",
      ...(typeof res.width === "number" ? { width: res.width } : {}),
      ...(typeof res.height === "number" ? { height: res.height } : {}),
    };
  }

  async bringToFront(banner?: BrowserOverlayBanner): Promise<void> {
    if (banner !== undefined) {
      await this.setOverlayBanner(banner).catch(() => {});
    }
    if (!this.alive) return;
    await this.hostCall("browser_webview_focus", {}).catch(() => {});
  }

  async setOverlayBanner(banner: BrowserOverlayBanner | null): Promise<void> {
    this.lastBanner = banner;
    if (!this.alive) return;
    await this.evalJson(buildOverlayBannerScript(banner), { ok: true }).catch(() => {});
  }

  async close(): Promise<void> {
    this.lastBanner = null;
    const wasAlive = this.alive;
    this.alive = false;
    if (wasAlive) {
      await this.hostCall("browser_webview_close", {}).catch(() => {});
    }
  }
}
