import { randomUUID } from "node:crypto";
import type {
  ApprovalDecisionResult,
  ApprovalRequest,
  ApprovalRequestInput,
  BrowserActionKind,
  BrowserActionLogEntry,
  BrowserBackendKind,
  BrowserBackendPreference,
  BrowserConfigState,
  BrowserControlState,
  BrowserSessionSnapshot,
  BrowserTakeoverReason,
  DetectedBrowserInfo,
} from "../protocol.ts";
import { ChromeCdpBrowserDriver, discoverLocalCdpBrowsers } from "./cdp-driver.ts";
import {
  assertSafeHttpUrl,
  type BrowserClickResult,
  type BrowserClickTarget,
  type BrowserNavigateAction,
  type BrowserPageLocation,
  type BrowserPageSnapshot,
  type BrowserScreenshotResult,
  type BrowserScrollDirection,
  type BrowserScrollResult,
  type BrowserTypeResult,
  type BrowserTypeTarget,
  type ControlledBrowserDriver,
} from "./types.ts";
import { WebViewBrowserDriver, type BrowserHostCall } from "./webview-driver.ts";

export const BROWSER_BACKEND_SETTING_KEY = "browser_backend_preference";
const MAX_ACTION_LOG_ENTRIES = 80;

export const TAKEOVER_REASON_LABELS: Record<BrowserTakeoverReason, string> = {
  login: "扫码 / 账号登录",
  captcha: "人机验证 / 验证码",
  payment: "支付与金额确认",
  confirm_submit: "提交前最终确认",
  manual_step: "手动介入操作",
};

export function formatBrowserBackendLabel(backend: BrowserBackendKind | null): string {
  if (backend === "chrome_cdp") return "托管 Chrome/Edge (CDP)";
  if (backend === "builtin_webview") return "Keyline 原生内置窗口";
  return "未启动";
}

export interface BrowserActionContext {
  runId?: string;
  agentId?: string;
  channelId?: string;
  actor?: "agent" | "human";
}

export interface ControlledBrowserManagerOptions {
  dataDir: string;
  hostCall: BrowserHostCall;
  loadPreference: () => BrowserBackendPreference | null;
  savePreference: (pref: BrowserBackendPreference) => void;
  requestTakeoverApproval: (
    input: ApprovalRequestInput,
    signal?: AbortSignal,
    onCreated?: (approval: ApprovalRequest) => void,
  ) => Promise<ApprovalDecisionResult>;
  resolveApproval?: (
    approvalId: string,
    status: "approved" | "rejected",
    note?: string,
    chosenOptionId?: string,
  ) => unknown;
  onStateChange?: (snapshot: BrowserSessionSnapshot) => void;
  discoverBrowsers?: () => DetectedBrowserInfo[];
  createCdpDriver?: (detected?: DetectedBrowserInfo) => ControlledBrowserDriver;
  createWebViewDriver?: () => ControlledBrowserDriver;
  autoPreviewOnAction?: boolean;
}

export interface BrowserTakeoverRequestParams {
  reason: BrowserTakeoverReason;
  summary: string;
  channelId: string;
  taskId?: string;
  rootTaskId?: string;
  runId: string;
  agentId: string;
  signal?: AbortSignal;
}

export interface BrowserTakeoverOutcome {
  resumed: boolean;
  cancelled: boolean;
  currentUrl: string;
  currentTitle: string;
  note?: string;
}

function normalizePreference(value: unknown): BrowserBackendPreference {
  if (value === "chrome_cdp" || value === "builtin_webview" || value === "auto") {
    return value;
  }
  return "auto";
}

function normalizeTakeoverReason(value: unknown): BrowserTakeoverReason {
  if (
    value === "login"
    || value === "captcha"
    || value === "payment"
    || value === "confirm_submit"
    || value === "manual_step"
  ) {
    return value;
  }
  return "manual_step";
}

export class ControlledBrowserManager {
  private readonly options: ControlledBrowserManagerOptions;
  private driver: ControlledBrowserDriver | null = null;
  private sessionId: string | null = null;
  private url = "";
  private title = "";
  private controlState: BrowserControlState = "idle";
  private takeoverReason?: BrowserTakeoverReason;
  private takeoverSummary?: string;
  private pendingApprovalId?: string;
  private latestScreenshotBase64?: string;
  private latestScreenshotAt?: number;
  private actions: BrowserActionLogEntry[] = [];
  private activeRunId?: string;
  private activeAgentId?: string;
  private activeChannelId?: string;
  private updatedAt = Date.now();
  private manualGate: { promise: Promise<void>; resolve: () => void } | null = null;

  constructor(options: ControlledBrowserManagerOptions) {
    this.options = options;
  }

  getPreference(): BrowserBackendPreference {
    try {
      return normalizePreference(this.options.loadPreference());
    } catch {
      return "auto";
    }
  }

  setPreference(preference: BrowserBackendPreference): BrowserConfigState {
    const normalized = normalizePreference(preference);
    this.options.savePreference(normalized);
    this.emitState();
    return this.getConfig();
  }

  getConfig(): BrowserConfigState {
    const detectedCdpBrowsers = this.options.discoverBrowsers
      ? this.options.discoverBrowsers()
      : discoverLocalCdpBrowsers();
    const preference = this.getPreference();
    const recommendedBackend: BrowserBackendKind = detectedCdpBrowsers.length > 0
      ? "chrome_cdp"
      : "builtin_webview";
    return {
      preference,
      detectedCdpBrowsers,
      builtinWebViewSupported: true,
      recommendedBackend,
    };
  }

  getSnapshot(): BrowserSessionSnapshot {
    const aliveBackend = this.driver?.isAlive() ? this.driver.backend : null;
    return {
      sessionId: aliveBackend ? this.sessionId : null,
      backend: aliveBackend,
      backendLabel: formatBrowserBackendLabel(aliveBackend),
      url: this.url,
      title: this.title,
      controlState: aliveBackend ? this.controlState : (this.controlState === "awaiting_human" ? "awaiting_human" : "idle"),
      ...(this.takeoverReason ? { takeoverReason: this.takeoverReason } : {}),
      ...(this.takeoverSummary ? { takeoverSummary: this.takeoverSummary } : {}),
      ...(this.pendingApprovalId ? { pendingApprovalId: this.pendingApprovalId } : {}),
      ...(this.latestScreenshotBase64 ? { latestScreenshotBase64: this.latestScreenshotBase64 } : {}),
      ...(this.latestScreenshotAt ? { latestScreenshotAt: this.latestScreenshotAt } : {}),
      actions: [...this.actions],
      ...(this.activeRunId ? { activeRunId: this.activeRunId } : {}),
      ...(this.activeAgentId ? { activeAgentId: this.activeAgentId } : {}),
      ...(this.activeChannelId ? { activeChannelId: this.activeChannelId } : {}),
      updatedAt: this.updatedAt,
    };
  }

  getStatus(): { session: BrowserSessionSnapshot; config: BrowserConfigState } {
    return {
      session: this.getSnapshot(),
      config: this.getConfig(),
    };
  }

  private emitState() {
    this.updatedAt = Date.now();
    try {
      this.options.onStateChange?.(this.getSnapshot());
    } catch { /* non-fatal UI notification */ }
  }

  private logAction(entry: Omit<BrowserActionLogEntry, "id" | "at">) {
    const record: BrowserActionLogEntry = {
      id: randomUUID(),
      at: Date.now(),
      ...entry,
    };
    this.actions.push(record);
    if (this.actions.length > MAX_ACTION_LOG_ENTRIES) {
      this.actions = this.actions.slice(this.actions.length - MAX_ACTION_LOG_ENTRIES);
    }
    this.emitState();
  }

  private trackContext(ctx?: BrowserActionContext) {
    if (!ctx) return;
    if (ctx.runId) this.activeRunId = ctx.runId;
    if (ctx.agentId) this.activeAgentId = ctx.agentId;
    if (ctx.channelId) this.activeChannelId = ctx.channelId;
  }

  private async waitIfHumanControlling(actor: "agent" | "human" = "agent"): Promise<void> {
    if (actor === "human") return;
    while (this.manualGate) {
      await this.manualGate.promise;
    }
  }

  private instantiateDriver(backend: BrowserBackendKind, detected?: DetectedBrowserInfo): ControlledBrowserDriver {
    if (backend === "chrome_cdp") {
      if (this.options.createCdpDriver) {
        return this.options.createCdpDriver(detected);
      }
      return new ChromeCdpBrowserDriver({
        dataDir: this.options.dataDir,
        executablePath: detected?.executablePath,
        browserName: detected?.name,
      });
    }
    if (this.options.createWebViewDriver) {
      return this.options.createWebViewDriver();
    }
    return new WebViewBrowserDriver(this.options.hostCall);
  }

  private async capturePreviewSilent(driver: ControlledBrowserDriver): Promise<void> {
    if (this.options.autoPreviewOnAction === false) return;
    try {
      const shot = await driver.screenshot();
      if (shot?.base64) {
        this.latestScreenshotBase64 = shot.base64;
        this.latestScreenshotAt = Date.now();
        this.emitState();
      }
    } catch {
      // Non-fatal: preview screenshot is best-effort
    }
  }

  private requireActiveDriver(): ControlledBrowserDriver {
    if (!this.driver || !this.driver.isAlive()) {
      throw new Error("当前没有打开的受控浏览器会话，请先调用 browser_open 打开网页。");
    }
    return this.driver;
  }

  async open(params: {
    url: string;
    backend?: BrowserBackendPreference;
    visible?: boolean;
    context?: BrowserActionContext;
  }): Promise<{ sessionId: string; backend: BrowserBackendKind; backendLabel: string; url: string; title: string }> {
    const actor = params.context?.actor ?? "agent";
    await this.waitIfHumanControlling(actor);
    this.trackContext(params.context);

    const safeUrl = assertSafeHttpUrl(params.url, true);
    const requested = params.backend ? normalizePreference(params.backend) : this.getPreference();
    const detected = this.options.discoverBrowsers
      ? this.options.discoverBrowsers()
      : discoverLocalCdpBrowsers();

    const shouldReuse = this.driver?.isAlive()
      && (requested === "auto" || this.driver.backend === requested);

    let activeDriver: ControlledBrowserDriver | null = shouldReuse ? this.driver : null;
    if (!activeDriver && this.driver) {
      await this.driver.close().catch(() => {});
      this.driver = null;
      this.sessionId = null;
    }

    const openWithDriver = async (drv: ControlledBrowserDriver): Promise<BrowserPageLocation> => {
      const loc = await drv.open(safeUrl, { visible: params.visible ?? true });
      await drv.setOverlayBanner({
        mode: this.controlState === "human" ? "human" : "agent",
        message: actor === "agent" ? "Keyline 伙伴操作中…" : "Keyline 受控浏览器已就绪",
      }).catch(() => {});
      return loc;
    };

    let loc: BrowserPageLocation;
    if (activeDriver) {
      loc = await openWithDriver(activeDriver);
    } else if (requested === "builtin_webview") {
      activeDriver = this.instantiateDriver("builtin_webview");
      loc = await openWithDriver(activeDriver);
    } else if (requested === "chrome_cdp") {
      const primary = detected[0];
      if (!primary && !this.options.createCdpDriver) {
        const msg = "未检测到本机可用的 Chrome / Edge / Chromium 浏览器。请在「受控浏览器」中切换为「Keyline 原生内置窗口」，或先安装 Chrome / Edge。";
        this.logAction({ kind: "open", summary: `打开网页失败：${safeUrl}`, url: safeUrl, ok: false, error: msg, actor });
        throw new Error(msg);
      }
      activeDriver = this.instantiateDriver("chrome_cdp", primary);
      try {
        loc = await openWithDriver(activeDriver);
      } catch (err) {
        await activeDriver.close().catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        this.logAction({ kind: "open", summary: `打开网页失败：${safeUrl}`, url: safeUrl, ok: false, error: msg, actor });
        throw err;
      }
    } else {
      // "auto": prefer Chrome/Edge CDP when available, gracefully fall back to Built-in WebView
      const primary = detected[0];
      if (primary || this.options.createCdpDriver) {
        const cdpCandidate = this.instantiateDriver("chrome_cdp", primary);
        try {
          loc = await openWithDriver(cdpCandidate);
          activeDriver = cdpCandidate;
        } catch {
          await cdpCandidate.close().catch(() => {});
          const fallbackDriver = this.instantiateDriver("builtin_webview");
          loc = await openWithDriver(fallbackDriver);
          activeDriver = fallbackDriver;
        }
      } else {
        const fallbackDriver = this.instantiateDriver("builtin_webview");
        loc = await openWithDriver(fallbackDriver);
        activeDriver = fallbackDriver;
      }
    }

    this.driver = activeDriver;
    if (!this.sessionId) {
      this.sessionId = randomUUID();
    }
    this.url = loc.url || safeUrl;
    this.title = loc.title || "";
    if (this.controlState === "idle") {
      this.controlState = "agent";
    }

    this.logAction({
      kind: "open",
      summary: `打开网页：${this.title || this.url}`,
      url: this.url,
      ok: true,
      actor,
    });
    await this.capturePreviewSilent(activeDriver);
    return {
      sessionId: this.sessionId,
      backend: activeDriver.backend,
      backendLabel: formatBrowserBackendLabel(activeDriver.backend),
      url: this.url,
      title: this.title,
    };
  }

  async navigate(params: {
    action: BrowserNavigateAction;
    url?: string;
    context?: BrowserActionContext;
  }): Promise<BrowserPageLocation> {
    const actor = params.context?.actor ?? "agent";
    await this.waitIfHumanControlling(actor);
    this.trackContext(params.context);

    if (params.action === "url" && (!this.driver || !this.driver.isAlive())) {
      const opened = await this.open({ url: params.url ?? "", context: params.context });
      return { url: opened.url, title: opened.title };
    }

    const driver = this.requireActiveDriver();
    const loc = await driver.navigate(params.action, params.url);
    this.url = loc.url || this.url;
    this.title = loc.title ?? this.title;
    const labelMap: Record<BrowserNavigateAction, string> = {
      url: `跳转至 ${this.url}`,
      back: "页面后退",
      forward: "页面前进",
      reload: "刷新页面",
    };
    this.logAction({
      kind: "navigate",
      summary: labelMap[params.action],
      url: this.url,
      ok: true,
      actor,
    });
    await this.capturePreviewSilent(driver);
    return { url: this.url, title: this.title };
  }

  async snapshot(params?: {
    maxElements?: number;
    maxTextChars?: number;
    context?: BrowserActionContext;
  }): Promise<BrowserPageSnapshot> {
    const actor = params?.context?.actor ?? "agent";
    await this.waitIfHumanControlling(actor);
    this.trackContext(params?.context);

    const driver = this.requireActiveDriver();
    const snap = await driver.snapshot({
      maxElements: params?.maxElements,
      maxTextChars: params?.maxTextChars,
    });
    if (snap.url) this.url = snap.url;
    if (snap.title) this.title = snap.title;
    this.logAction({
      kind: "snapshot",
      summary: `读取页面结构（${snap.elements.length} 个可交互元素）`,
      url: this.url,
      ok: true,
      actor,
    });
    return snap;
  }

  async click(params: BrowserClickTarget & { context?: BrowserActionContext }): Promise<BrowserClickResult> {
    const actor = params.context?.actor ?? "agent";
    await this.waitIfHumanControlling(actor);
    this.trackContext(params.context);

    const driver = this.requireActiveDriver();
    const res = await driver.click({ ref: params.ref, selector: params.selector });
    if (res.url) this.url = res.url;
    if (res.title) this.title = res.title;
    const targetDesc = res.clickedLabel
      ? `「${res.clickedLabel}」`
      : params.ref
        ? `[${params.ref}]`
        : (params.selector ?? "目标元素");
    this.logAction({
      kind: "click",
      summary: res.ok ? `点击 ${targetDesc}` : `点击失败 ${targetDesc}`,
      url: this.url,
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      actor,
    });
    if (res.ok) {
      await this.capturePreviewSilent(driver);
    }
    return res;
  }

  async type(params: BrowserTypeTarget & { context?: BrowserActionContext }): Promise<BrowserTypeResult> {
    const actor = params.context?.actor ?? "agent";
    await this.waitIfHumanControlling(actor);
    this.trackContext(params.context);

    const driver = this.requireActiveDriver();
    const res = await driver.type({
      ref: params.ref,
      selector: params.selector,
      text: params.text,
      clear: params.clear,
      submit: params.submit,
    });
    if (res.url) this.url = res.url;
    if (res.title) this.title = res.title;
    const targetDesc = params.ref ? `[${params.ref}]` : (params.selector ?? "输入框");
    this.logAction({
      kind: "type",
      summary: res.ok
        ? `在 ${targetDesc} 输入文本（${params.text.length} 字${params.submit ? "并提交" : ""}）`
        : `在 ${targetDesc} 输入失败`,
      url: this.url,
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      actor,
    });
    if (res.ok) {
      await this.capturePreviewSilent(driver);
    }
    return res;
  }

  async scroll(params: {
    direction: BrowserScrollDirection;
    amountPx?: number;
    context?: BrowserActionContext;
  }): Promise<BrowserScrollResult> {
    const actor = params.context?.actor ?? "agent";
    await this.waitIfHumanControlling(actor);
    this.trackContext(params.context);

    const driver = this.requireActiveDriver();
    const res = await driver.scroll(params.direction, params.amountPx);
    const dirLabel: Record<BrowserScrollDirection, string> = {
      down: "向下滚动",
      up: "向上滚动",
      top: "回到顶部",
      bottom: "滚动到底部",
    };
    this.logAction({
      kind: "scroll",
      summary: `${dirLabel[params.direction]}（y=${res.scrollY}）`,
      url: this.url,
      ok: true,
      actor,
    });
    await this.capturePreviewSilent(driver);
    return res;
  }

  async screenshot(params?: { context?: BrowserActionContext }): Promise<BrowserScreenshotResult> {
    const actor = params?.context?.actor ?? "agent";
    await this.waitIfHumanControlling(actor);
    this.trackContext(params?.context);

    const driver = this.requireActiveDriver();
    const shot = await driver.screenshot();
    this.latestScreenshotBase64 = shot.base64;
    this.latestScreenshotAt = Date.now();
    this.logAction({
      kind: "screenshot",
      summary: "捕获页面截图",
      url: this.url,
      ok: true,
      actor,
    });
    return shot;
  }

  async refreshPreview(): Promise<BrowserSessionSnapshot> {
    if (!this.driver || !this.driver.isAlive()) {
      return this.getSnapshot();
    }
    try {
      const snap = await this.driver.snapshot({ maxElements: 1, maxTextChars: 200 });
      if (snap.url) this.url = snap.url;
      if (snap.title) this.title = snap.title;
    } catch { /* keep existing url/title */ }
    try {
      const shot = await this.driver.screenshot();
      if (shot.base64) {
        this.latestScreenshotBase64 = shot.base64;
        this.latestScreenshotAt = Date.now();
      }
    } catch { /* best-effort */ }
    this.emitState();
    return this.getSnapshot();
  }

  async focusTarget(): Promise<{ ok: boolean; backend: BrowserBackendKind }> {
    const driver = this.requireActiveDriver();
    await driver.bringToFront();
    return { ok: true, backend: driver.backend };
  }

  async beginManualTakeover(): Promise<BrowserSessionSnapshot> {
    const driver = this.requireActiveDriver();
    if (this.controlState === "human") {
      await driver.bringToFront().catch(() => {});
      return this.getSnapshot();
    }
    if (!this.manualGate) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.manualGate = { promise, resolve: release };
    }
    this.controlState = "human";
    await driver.bringToFront({
      mode: "human",
      message: "你正在手动接管操作",
    }).catch(() => {});
    this.logAction({
      kind: "manual_takeover",
      summary: "用户已一键接管浏览器，伙伴操作已暂停",
      url: this.url,
      ok: true,
      actor: "human",
    });
    return this.getSnapshot();
  }

  async resumeFromHuman(note?: string): Promise<BrowserSessionSnapshot> {
    if (this.pendingApprovalId && this.options.resolveApproval) {
      const approvalId = this.pendingApprovalId;
      await Promise.resolve(this.options.resolveApproval(approvalId, "approved", note, "resume"));
      return this.getSnapshot();
    }
    if (this.manualGate) {
      const gate = this.manualGate;
      this.manualGate = null;
      this.controlState = this.driver?.isAlive() ? "agent" : "idle";
      if (this.driver?.isAlive()) {
        await this.driver.setOverlayBanner({
          mode: "agent",
          message: "Keyline 伙伴操作中…",
        }).catch(() => {});
        await this.refreshPreview().catch(() => {});
      }
      this.logAction({
        kind: "takeover_resumed",
        summary: note?.trim() ? `已交还伙伴继续（${note.trim()}）` : "用户已交还浏览器，伙伴继续执行",
        url: this.url,
        ok: true,
        actor: "human",
      });
      gate.resolve();
    }
    return this.getSnapshot();
  }

  async cancelTakeover(note?: string): Promise<BrowserSessionSnapshot> {
    if (this.pendingApprovalId && this.options.resolveApproval) {
      const approvalId = this.pendingApprovalId;
      await Promise.resolve(this.options.resolveApproval(approvalId, "rejected", note, "cancel"));
      return this.getSnapshot();
    }
    if (this.manualGate) {
      const gate = this.manualGate;
      this.manualGate = null;
      this.controlState = this.driver?.isAlive() ? "agent" : "idle";
      gate.resolve();
      this.emitState();
    }
    return this.getSnapshot();
  }

  async requestHumanTakeover(params: BrowserTakeoverRequestParams): Promise<BrowserTakeoverOutcome> {
    const reason = normalizeTakeoverReason(params.reason);
    const reasonLabel = TAKEOVER_REASON_LABELS[reason];
    const cleanSummary = params.summary.trim() || `请在受控浏览器中完成「${reasonLabel}」后交还伙伴继续。`;

    this.activeRunId = params.runId;
    this.activeAgentId = params.agentId;
    this.activeChannelId = params.channelId;
    this.controlState = "awaiting_human";
    this.takeoverReason = reason;
    this.takeoverSummary = cleanSummary;

    const driver = this.driver?.isAlive() ? this.driver : null;
    if (driver) {
      await driver.bringToFront({
        mode: "awaiting_human",
        message: `等待你接管：${reasonLabel}`,
      }).catch(() => {});
      await this.capturePreviewSilent(driver);
    }
    // Surface Keyline Browser Control HUD so user has 1-click resume button alongside the page.
    await this.options.hostCall("browser_open_hud", {}).catch(() => {});

    this.logAction({
      kind: "takeover_requested",
      summary: `请求人工接管（${reasonLabel}）：${cleanSummary}`,
      url: this.url,
      ok: true,
      actor: "agent",
    });

    const decision = await this.options.requestTakeoverApproval(
      {
        channelId: params.channelId,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        ...(params.rootTaskId ? { rootTaskId: params.rootTaskId } : {}),
        runId: params.runId,
        agentId: params.agentId,
        actionKind: "browser_takeover",
        title: `网页代办需要你接管：${reasonLabel}`,
        summary: cleanSummary,
        options: [
          {
            id: "resume",
            label: "已完成，交还伙伴继续",
            description: "我已在浏览器中完成登录、验证码或确认操作，请伙伴继续推进",
            tone: "primary",
          },
          {
            id: "cancel",
            label: "停止当前网页操作",
            description: "终止当前网页代办步骤",
            tone: "destructive",
          },
        ],
        detail: {
          reason,
          reasonLabel,
          url: this.url,
          title: this.title,
          backend: driver?.backend ?? null,
          backendLabel: formatBrowserBackendLabel(driver?.backend ?? null),
          sessionId: this.sessionId,
        },
      },
      params.signal,
      (approval) => {
        this.pendingApprovalId = approval.id;
        this.emitState();
      },
    );

    this.pendingApprovalId = undefined;
    this.takeoverReason = undefined;
    this.takeoverSummary = undefined;

    const approved = decision.status === "approved" && decision.chosenOptionId !== "cancel";
    const stillAlive = this.driver?.isAlive() ? this.driver : null;
    this.controlState = stillAlive ? "agent" : "idle";

    if (stillAlive) {
      if (approved) {
        await stillAlive.setOverlayBanner({
          mode: "agent",
          message: "Keyline 伙伴操作中…",
        }).catch(() => {});
        try {
          const snap = await stillAlive.snapshot({ maxElements: 1, maxTextChars: 200 });
          if (snap.url) this.url = snap.url;
          if (snap.title) this.title = snap.title;
        } catch { /* best-effort */ }
        await this.capturePreviewSilent(stillAlive);
      } else {
        await stillAlive.setOverlayBanner(null).catch(() => {});
      }
    }

    const actionKind: BrowserActionKind = approved ? "takeover_resumed" : "takeover_cancelled";
    this.logAction({
      kind: actionKind,
      summary: approved
        ? `用户已完成接管，交还伙伴继续${decision.note ? `（${decision.note}）` : ""}`
        : `用户终止当前网页操作${decision.note ? `（${decision.note}）` : ""}`,
      url: this.url,
      ok: approved,
      actor: "human",
    });

    return {
      resumed: approved,
      cancelled: !approved,
      currentUrl: this.url,
      currentTitle: this.title,
      ...(decision.note ? { note: decision.note } : {}),
    };
  }

  async close(actor: "agent" | "human" = "agent"): Promise<{ ok: boolean }> {
    const gate = this.manualGate;
    this.manualGate = null;
    gate?.resolve();

    const active = this.driver;
    this.driver = null;
    if (active) {
      await active.close().catch(() => {});
    }

    const hadSession = Boolean(this.sessionId || active);
    this.sessionId = null;
    this.url = "";
    this.title = "";
    this.controlState = "idle";
    this.takeoverReason = undefined;
    this.takeoverSummary = undefined;
    this.pendingApprovalId = undefined;
    this.latestScreenshotBase64 = undefined;
    this.latestScreenshotAt = undefined;

    if (hadSession) {
      this.logAction({
        kind: "close",
        summary: "已关闭受控浏览器会话",
        ok: true,
        actor,
      });
    } else {
      this.emitState();
    }
    return { ok: true };
  }
}
