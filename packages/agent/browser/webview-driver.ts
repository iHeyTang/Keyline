import {
  buildApplyFormDraftScript,
  buildClickScript,
  buildDiagnosticsHookScript,
  buildExtractPageContextScript,
  buildPageMetaScript,
  buildPollElementPickerScript,
  buildProbeFormTargetScript,
  buildProbeUploadTargetScript,
  buildReadDiagnosticsScript,
  buildReadNavigationScript,
  buildReferenceSnapshotScript,
  buildScrollScript,
  buildSelectionScript,
  buildSnapshotScript,
  buildVerifyTextScript,
  buildStartElementPickerScript,
  buildStopElementPickerScript,
  buildTypeScript,
  buildUploadFilesScript,
} from "./page-scripts.ts";
import {
  assertSafeHttpUrl,
  type BrowserClickResult,
  type BrowserClickTarget,
  type BrowserDiagnosticsResult,
  type BrowserElementPickerPollResult,
  type BrowserFormDraftInput,
  type BrowserFormTarget,
  type BrowserFormTargetProbe,
  type BrowserHostTab,
  type BrowserNavigateAction,
  type BrowserPageContextResult,
  type BrowserPageLocation,
  type BrowserPageSnapshot,
  type BrowserReadNavigation,
  type BrowserReadNavigationTarget,
  type BrowserSnapshotOptions,
  type BrowserScreenshotResult,
  type BrowserScrollDirection,
  type BrowserScrollResult,
  type BrowserTabRevealPayload,
  type BrowserTypeResult,
  type BrowserTypeTarget,
  type BrowserUploadFilesResult,
  type BrowserUploadFilesTarget,
  type BrowserUploadTargetProbe,
  type EmbeddedBrowserDriver,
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

export class EmbeddedWebViewDriver implements EmbeddedBrowserDriver {
  private readonly hostCall: BrowserHostCall;
  // Allocate distinct ref ranges across navigations and tabs. A new document
  // has a fresh window object, but a previous turn may still contain "e1".
  private nextRef = 0;

  constructor(hostCall: BrowserHostCall) {
    this.hostCall = hostCall;
  }

  private async evalJson<T>(tabId: string, script: string, fallback: T): Promise<T> {
    const raw = await this.hostCall("browser_tab_eval", { tabId, script });
    return unwrapEvalJson<T>(raw, fallback);
  }

  async readLocation(tabId: string): Promise<BrowserPageLocation> {
    return this.evalJson<BrowserPageLocation>(tabId, buildPageMetaScript(), { url: "", title: "" });
  }

  async readSelection(tabId: string) {
    return this.evalJson<{ url: string; selection: string | null }>(
      tabId, buildSelectionScript(), { url: "", selection: null },
    );
  }

  async createTab(
    tabId: string,
    url: string,
    opts?: { waitForSettle?: boolean; profileId?: string; preview?: boolean },
  ): Promise<BrowserPageLocation> {
    const safeUrl = assertSafeHttpUrl(url, true);
    const res = await this.hostCall("browser_tab_create", {
      tabId,
      url: safeUrl,
      waitForSettle: opts?.waitForSettle ?? true,
      ...(opts?.profileId ? { profileId: opts.profileId } : {}),
      ...(opts?.preview ? { preview: true } : {}),
    }) as { url?: string; title?: string } | null;
    return {
      url: typeof res?.url === "string" && res.url ? res.url : safeUrl,
      title: typeof res?.title === "string" ? res.title : "",
    };
  }

  // Also check WebView2's local marker before reuse in case the interaction
  // notification is still in transit. If the check fails, keep the page.
  readonly hasPreviewInteraction = process.platform === "win32" ? async (tabId: string) => {
    const state = await this.evalJson(tabId, "({ used: window.__keylinePreviewUsed !== false })", { used: true });
    return state.used !== false;
  } : undefined;

  async navigate(
    tabId: string,
    action: BrowserNavigateAction,
    url?: string,
    opts?: { waitForSettle?: boolean },
  ): Promise<BrowserPageLocation> {
    const safeUrl = action === "url" ? assertSafeHttpUrl(url ?? "", true) : undefined;
    const res = await this.hostCall("browser_tab_navigate", {
      tabId,
      action,
      ...(safeUrl ? { url: safeUrl } : {}),
      waitForSettle: opts?.waitForSettle ?? true,
    }) as { url?: string; title?: string } | null;
    return {
      url: typeof res?.url === "string" ? res.url : (safeUrl ?? ""),
      title: typeof res?.title === "string" ? res.title : "",
    };
  }

  async snapshot(
    tabId: string,
    opts?: BrowserSnapshotOptions,
  ): Promise<BrowserPageSnapshot> {
    const refBase = this.nextRef;
    this.nextRef += 200;
    return this.evalJson<BrowserPageSnapshot>(
      tabId,
      buildSnapshotScript(opts, false, refBase),
      { url: "", title: "", textExcerpt: "", elements: [], error: "页面尚未就绪，请稍后重试。" },
    );
  }

  async verifyText(tabId: string, text: string) {
    const result = await this.evalJson<{ found?: boolean }>(tabId, buildVerifyTextScript(text), {});
    return typeof result.found === "boolean" ? result.found : null;
  }

  async readReference(tabId: string, selector?: string, maxElements?: number, opts: BrowserSnapshotOptions = {}) {
    const focused = !selector || opts.mode || opts.selector || opts.offset || opts.maxTextChars;
    const script = focused
      ? buildSnapshotScript({ ...opts, selector: selector || opts.selector }, true)
      : buildReferenceSnapshotScript(selector, maxElements);
    return this.evalJson<BrowserPageSnapshot>(
      tabId, script,
      { url: "", title: "", textExcerpt: "", elements: [] },
    );
  }

  async readNavigation(tabId: string, target: BrowserReadNavigationTarget): Promise<BrowserReadNavigation | null> {
    return this.evalJson(tabId, buildReadNavigationScript(target), null);
  }

  async probeFormTarget(tabId: string, target: BrowserFormTargetProbe): Promise<BrowserFormTarget | null> {
    return this.evalJson(tabId, buildProbeFormTargetScript(target), null);
  }

  async applyFormDraft(tabId: string, draft: BrowserFormDraftInput): Promise<BrowserClickResult> {
    const result = await this.evalJson<BrowserClickResult>(
      tabId, buildApplyFormDraftScript(draft),
      { ok: false, url: "", title: "", error: "内置浏览器未能返回表单提交结果。" },
    );
    return this.settleClick(tabId, result);
  }

  async click(tabId: string, target: BrowserClickTarget): Promise<BrowserClickResult> {
    const res = await this.evalJson<BrowserClickResult>(
      tabId,
      buildClickScript(target),
      { ok: false, url: "", title: "", error: "内置浏览器未能返回点击结果。" },
    );
    return this.settleClick(tabId, res);
  }

  private async settleClick(tabId: string, res: BrowserClickResult): Promise<BrowserClickResult> {
    if (res.ok) {
      await delay(280);
      const loc = await this.readLocation(tabId).catch(() => ({ url: res.url, title: res.title }));
      return {
        ...res,
        url: loc.url || res.url,
        title: loc.title || res.title,
      };
    }
    return res;
  }

  async type(tabId: string, target: BrowserTypeTarget): Promise<BrowserTypeResult> {
    const res = await this.evalJson<BrowserTypeResult>(
      tabId,
      buildTypeScript(target),
      { ok: false, url: "", title: "", error: "内置浏览器未能返回输入结果。" },
    );
    if (res.ok && target.submit) {
      await delay(320);
      const loc = await this.readLocation(tabId).catch(() => ({ url: res.url, title: res.title }));
      return {
        ...res,
        url: loc.url || res.url,
        title: loc.title || res.title,
      };
    }
    return res;
  }

  async probeUploadTarget(tabId: string, target: BrowserClickTarget): Promise<BrowserUploadTargetProbe | null> {
    return this.evalJson<BrowserUploadTargetProbe | null>(
      tabId,
      buildProbeUploadTargetScript(target),
      null,
    );
  }

  async uploadFiles(tabId: string, target: BrowserUploadFilesTarget): Promise<BrowserUploadFilesResult> {
    const res = await this.evalJson<BrowserUploadFilesResult>(
      tabId,
      buildUploadFilesScript(target),
      { ok: false, url: "", title: "", error: "内置浏览器未能返回文件上传结果。" },
    );
    if (res.ok) {
      await delay(280);
      const loc = await this.readLocation(tabId).catch(() => ({ url: res.url, title: res.title }));
      return {
        ...res,
        url: loc.url || res.url,
        title: loc.title || res.title,
      };
    }
    return res;
  }

  async scroll(
    tabId: string,
    direction: BrowserScrollDirection,
    amountPx?: number,
  ): Promise<BrowserScrollResult> {
    return this.evalJson<BrowserScrollResult>(
      tabId,
      buildScrollScript(direction, amountPx),
      { scrollY: 0, scrollHeight: 0 },
    );
  }

  async screenshot(tabId: string): Promise<BrowserScreenshotResult> {
    const res = await this.hostCall("browser_tab_screenshot", { tabId }) as { base64?: string } | null;
    if (!res?.base64) {
      throw new Error("内置浏览器未能生成截图。");
    }
    return {
      base64: res.base64,
      mimeType: "image/png",
    };
  }

  async installDiagnosticsHook(tabId: string): Promise<void> {
    await this.hostCall("browser_tab_eval", { tabId, script: buildDiagnosticsHookScript() }).catch(() => {});
  }

  async readDiagnostics(
    tabId: string,
    opts?: { includeWarnings?: boolean; limit?: number },
  ): Promise<BrowserDiagnosticsResult> {
    await this.installDiagnosticsHook(tabId);
    return this.evalJson<BrowserDiagnosticsResult>(
      tabId,
      buildReadDiagnosticsScript(opts),
      { url: "", title: "", hookInstalled: false, entries: [], errorCount: 0, warnCount: 0 },
    );
  }

  async extractPageContext(
    tabId: string,
    opts?: { maxTextChars?: number },
  ): Promise<BrowserPageContextResult> {
    return this.evalJson<BrowserPageContextResult>(
      tabId,
      buildExtractPageContextScript(opts),
      { url: "", title: "", selection: "", headings: [], mainText: "", errorCount: 0 },
    );
  }

  async startElementPicker(tabId: string): Promise<{ ok: boolean }> {
    return this.evalJson<{ ok: boolean }>(tabId, buildStartElementPickerScript(), { ok: false });
  }

  async pollElementPicker(tabId: string): Promise<BrowserElementPickerPollResult> {
    return this.evalJson<BrowserElementPickerPollResult>(tabId, buildPollElementPickerScript(), { active: false });
  }

  async stopElementPicker(tabId: string): Promise<{ ok: boolean }> {
    return this.evalJson<{ ok: boolean }>(tabId, buildStopElementPickerScript(), { ok: false });
  }

  async closeTab(tabId: string): Promise<void> {
    const result = await this.hostCall("browser_tab_close", { tabId }) as { ok?: boolean } | null;
    if (result?.ok !== true) throw new Error("内置浏览器未确认关闭页签，请重试。");
  }

  async closeAllTabs(): Promise<void> {
    const result = await this.hostCall("browser_tab_close_all", {}) as { ok?: boolean } | null;
    if (result?.ok !== true) throw new Error("内置浏览器未确认关闭全部页签，请重试。");
  }

  async listHostTabs(): Promise<BrowserHostTab[]> {
    const result = await this.hostCall("browser_tab_list", {});
    if (!Array.isArray(result) || result.some((tab) => !tab || typeof tab.tabId !== "string"
      || typeof tab.url !== "string" || typeof tab.title !== "string")) {
      throw new Error("内置浏览器返回的页签清单无效。");
    }
    return result;
  }

  async revealTab(payload: BrowserTabRevealPayload): Promise<void> {
    await this.hostCall("browser_reveal_tab", payload).catch(() => {});
  }
}
