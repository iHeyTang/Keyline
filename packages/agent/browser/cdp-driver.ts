import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DetectedBrowserInfo } from "../protocol.ts";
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

interface BrowserCandidate {
  id: string;
  name: string;
  paths: string[];
}

function browserCandidatesForPlatform(platform: NodeJS.Platform): BrowserCandidate[] {
  const home = homedir();
  if (platform === "darwin") {
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        paths: [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
        ],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        paths: [
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          join(home, "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
        ],
      },
      {
        id: "brave",
        name: "Brave Browser",
        paths: [
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          join(home, "Applications", "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
        ],
      },
      {
        id: "chromium",
        name: "Chromium",
        paths: [
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          join(home, "Applications", "Chromium.app", "Contents", "MacOS", "Chromium"),
        ],
      },
      {
        id: "arc",
        name: "Arc",
        paths: [
          "/Applications/Arc.app/Contents/MacOS/Arc",
          join(home, "Applications", "Arc.app", "Contents", "MacOS", "Arc"),
        ],
      },
      {
        id: "chrome-canary",
        name: "Google Chrome Canary",
        paths: [
          "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
          join(home, "Applications", "Google Chrome Canary.app", "Contents", "MacOS", "Google Chrome Canary"),
        ],
      },
    ];
  }

  if (platform === "win32") {
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        paths: [
          join(pf, "Google", "Chrome", "Application", "chrome.exe"),
          join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
          join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
        ],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        paths: [
          join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
          join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
          join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
        ],
      },
      {
        id: "brave",
        name: "Brave Browser",
        paths: [
          join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          join(pf86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        ],
      },
      {
        id: "chromium",
        name: "Chromium",
        paths: [
          join(localAppData, "Chromium", "Application", "chrome.exe"),
          join(pf, "Chromium", "Application", "chrome.exe"),
        ],
      },
    ];
  }

  return [
    {
      id: "chrome",
      name: "Google Chrome",
      paths: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/google-chrome"],
    },
    {
      id: "edge",
      name: "Microsoft Edge",
      paths: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"],
    },
    {
      id: "brave",
      name: "Brave Browser",
      paths: ["/usr/bin/brave-browser", "/usr/bin/brave"],
    },
    {
      id: "chromium",
      name: "Chromium",
      paths: ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"],
    },
  ];
}

export function discoverLocalCdpBrowsers(opts?: {
  platform?: NodeJS.Platform;
  envExecutable?: string;
  exists?: (p: string) => boolean;
}): DetectedBrowserInfo[] {
  const exists = opts?.exists ?? existsSync;
  const platform = opts?.platform ?? process.platform;
  const envPath = (opts?.envExecutable ?? process.env.KEYLINE_BROWSER_EXECUTABLE ?? "").trim();
  const seen = new Set<string>();
  const detected: DetectedBrowserInfo[] = [];

  if (envPath && exists(envPath)) {
    seen.add(envPath);
    detected.push({
      id: "custom",
      name: "自定义 Chromium 浏览器",
      executablePath: envPath,
    });
  }

  for (const candidate of browserCandidatesForPlatform(platform)) {
    for (const candidatePath of candidate.paths) {
      if (!seen.has(candidatePath) && exists(candidatePath)) {
        seen.add(candidatePath);
        detected.push({
          id: candidate.id,
          name: candidate.name,
          executablePath: candidatePath,
        });
        break;
      }
    }
  }

  return detected;
}

interface PendingCdpCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCdpCommand>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private connected = false;

  isConnected(): boolean {
    return this.connected && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(wsUrl: string, timeoutMs = 10_000): Promise<void> {
    if (this.isConnected()) return;
    await this.close();

    const WS = globalThis.WebSocket;
    if (typeof WS !== "function") {
      throw new Error("当前 Node 运行时缺少内置 WebSocket 支持，无法连接 CDP。");
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WS(wsUrl);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`连接浏览器调试通道超时（${wsUrl}）。`));
      }, timeoutMs);
      timer.unref?.();

      const handleOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connected = true;
        resolve();
      };

      const handleError = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`无法连接到浏览器调试端口：${wsUrl}`));
        }
      };

      const handleClose = () => {
        this.connected = false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("浏览器调试连接在握手阶段意外关闭。"));
        }
        this.rejectAllPending(new Error("浏览器调试连接已断开。"));
      };

      const handleMessage = (event: MessageEvent) => {
        const raw = typeof event.data === "string"
          ? event.data
          : event.data instanceof ArrayBuffer
            ? Buffer.from(event.data).toString("utf8")
            : String(event.data ?? "");
        let packet: {
          id?: number;
          result?: unknown;
          error?: { code?: number; message?: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        try {
          packet = JSON.parse(raw) as typeof packet;
        } catch {
          return;
        }
        if (typeof packet.id === "number") {
          const entry = this.pending.get(packet.id);
          if (!entry) return;
          this.pending.delete(packet.id);
          clearTimeout(entry.timer);
          if (packet.error) {
            entry.reject(new Error(packet.error.message || `CDP 错误 (${packet.error.code ?? -1})`));
          } else {
            entry.resolve(packet.result ?? {});
          }
          return;
        }
        if (typeof packet.method === "string") {
          const listeners = this.eventListeners.get(packet.method);
          if (listeners) {
            const params = packet.params && typeof packet.params === "object" ? packet.params : {};
            for (const fn of [...listeners]) {
              try {
                fn(params);
              } catch { /* isolate listener errors */ }
            }
          }
        }
      };

      ws.addEventListener("open", handleOpen);
      ws.addEventListener("error", handleError);
      ws.addEventListener("close", handleClose);
      ws.addEventListener("message", handleMessage);
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    if (!this.isConnected() || !this.ws) {
      return Promise.reject(new Error("浏览器调试通道尚未连接。"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 指令超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  onEvent(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.eventListeners.delete(method);
    };
  }

  async close(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.rejectAllPending(new Error("浏览器调试连接已关闭。"));
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch { /* ignore */ }
    }
  }

  private rejectAllPending(error: Error) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}

export interface ChromeCdpDriverOptions {
  dataDir: string;
  executablePath?: string;
  browserName?: string;
  wsEndpointOverride?: string;
  headless?: boolean;
  fetchImpl?: typeof fetch;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  if (raw && typeof raw === "object") {
    return raw as T;
  }
  return fallback;
}

export class ChromeCdpBrowserDriver implements ControlledBrowserDriver {
  readonly backend = "chrome_cdp" as const;
  private readonly dataDir: string;
  private readonly executablePath?: string;
  private readonly wsEndpointOverride?: string;
  private readonly headlessDefault: boolean;
  private readonly fetchImpl: typeof fetch;
  private child: ChildProcess | null = null;
  private cdp: CdpClient | null = null;
  private debugPort: number | null = null;
  private lastBanner: BrowserOverlayBanner | null = null;

  constructor(options: ChromeCdpDriverOptions) {
    this.dataDir = options.dataDir;
    this.executablePath = options.executablePath;
    this.wsEndpointOverride = options.wsEndpointOverride;
    this.headlessDefault = options.headless === true;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  isAlive(): boolean {
    return Boolean(this.cdp?.isConnected());
  }

  private async ensureLaunched(visible = true): Promise<CdpClient> {
    if (this.cdp?.isConnected()) {
      return this.cdp;
    }

    if (this.wsEndpointOverride) {
      let pageWsUrl = this.wsEndpointOverride;
      if (/^https?:\/\//i.test(pageWsUrl)) {
        const parsed = new URL(pageWsUrl);
        pageWsUrl = await this.resolvePageTargetWs(Number(parsed.port || 80), parsed.hostname);
      }
      const client = new CdpClient();
      await client.connect(pageWsUrl);
      await this.enableCdpDomains(client);
      this.cdp = client;
      return client;
    }

    const executable = this.executablePath || discoverLocalCdpBrowsers()[0]?.executablePath;
    if (!executable || !existsSync(executable)) {
      throw new Error("未检测到本机可用的 Chrome / Edge / Chromium 浏览器，请切换为「Keyline 内置浏览器窗口」。");
    }

    const profileDir = join(this.dataDir, "browser-profile");
    mkdirSync(profileDir, { recursive: true });
    const activePortPath = join(profileDir, "DevToolsActivePort");
    try {
      rmSync(activePortPath, { force: true });
    } catch { /* ignore stale active port file */ }

    const args = [
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate",
      "--window-size=1280,860",
    ];
    if (this.headlessDefault || visible === false) {
      args.push("--headless=new");
    }
    args.push("about:blank");

    const child = spawn(executable, args, {
      stdio: ["ignore", "ignore", "pipe"],
      detached: false,
    });
    this.child = child;
    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.debugPort = null;
        void this.cdp?.close();
        this.cdp = null;
      }
    });

    const port = await this.waitForDebugPort(child, activePortPath, 15_000);
    this.debugPort = port;
    const pageWsUrl = await this.resolvePageTargetWs(port, "127.0.0.1");

    const client = new CdpClient();
    await client.connect(pageWsUrl);
    await this.enableCdpDomains(client);
    this.cdp = client;
    return client;
  }

  private async enableCdpDomains(client: CdpClient): Promise<void> {
    await client.send("Page.enable").catch(() => {});
    await client.send("Runtime.enable").catch(() => {});
  }

  private waitForDebugPort(child: ChildProcess, activePortPath: string, timeoutMs: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      let stderrBuf = "";
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(pollTimer);
        child.stderr?.off("data", onStderr);
        child.off("error", onError);
        child.off("exit", onExit);
        fn();
      };

      const onStderr = (chunk: Buffer | string) => {
        stderrBuf += String(chunk);
        const match = /DevTools listening on ws:\/\/[^:\s]+:(\d+)\//i.exec(stderrBuf);
        if (match) {
          const port = Number(match[1]);
          if (Number.isInteger(port) && port > 0) {
            finish(() => resolve(port));
          }
        }
      };

      const onError = (err: Error) => {
        finish(() => reject(new Error(`无法启动托管浏览器进程：${err.message}`)));
      };

      const onExit = (code: number | null) => {
        finish(() => reject(new Error(`托管浏览器启动后提前退出（退出码 ${code ?? "unknown"}）。`)));
      };

      const pollTimer = setInterval(() => {
        try {
          if (!existsSync(activePortPath)) return;
          const lines = readFileSync(activePortPath, "utf8").trim().split(/\r?\n/);
          const parsedPort = Number(lines[0]?.trim());
          if (Number.isInteger(parsedPort) && parsedPort > 0) {
            finish(() => resolve(parsedPort));
          }
        } catch { /* retry on next tick */ }
      }, 150);
      pollTimer.unref?.();

      const timeoutTimer = setTimeout(() => {
        finish(() => reject(new Error("等待 Chrome/Edge 调试端口就绪超时（15 秒）。")));
      }, timeoutMs);
      timeoutTimer.unref?.();

      child.stderr?.on("data", onStderr);
      child.once("error", onError);
      child.once("exit", onExit);
    });
  }

  private async resolvePageTargetWs(port: number, host = "127.0.0.1"): Promise<string> {
    const base = `http://${host}:${port}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const res = await this.fetchImpl(`${base}/json/list`);
        if (res.ok) {
          const targets = await res.json() as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
          const page = targets.find((t) => t.type === "page" && typeof t.webSocketDebuggerUrl === "string")
            ?? targets.find((t) => typeof t.webSocketDebuggerUrl === "string");
          if (page?.webSocketDebuggerUrl) {
            return page.webSocketDebuggerUrl;
          }
          const created = await this.fetchImpl(`${base}/json/new?about:blank`, { method: "PUT" }).catch(() => null);
          if (created?.ok) {
            const target = await created.json() as { webSocketDebuggerUrl?: string };
            if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl;
          }
        }
      } catch {
        // retry shortly while browser initializes target list
      }
      await delay(150);
    }
    throw new Error(`无法获取托管浏览器页面调试端点（${base}/json/list）。`);
  }

  private async evalJson<T>(expression: string, fallback: T): Promise<T> {
    const client = await this.ensureLaunched();
    const res = await client.send<{
      result?: { value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "页面脚本执行异常";
      throw new Error(msg);
    }
    return parseJsonValue<T>(res.result?.value, fallback);
  }

  private async waitForLoadSettle(client: CdpClient, action: () => Promise<void>, timeoutMs = 8_000): Promise<void> {
    let loaded = false;
    let resolveLoad: (() => void) | null = null;
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    const unsub = client.onEvent("Page.loadEventFired", () => {
      loaded = true;
      resolveLoad?.();
    });
    try {
      await action();
      if (!loaded) {
        await Promise.race([loadPromise, delay(timeoutMs)]);
      }
      // Small settle beat for SPA hydration
      await delay(120);
    } finally {
      unsub();
    }
  }

  private async readLocation(): Promise<BrowserPageLocation> {
    return this.evalJson<BrowserPageLocation>(buildPageMetaScript(), { url: "", title: "" });
  }

  async open(url: string, opts?: { visible?: boolean }): Promise<BrowserPageLocation> {
    const safeUrl = assertSafeHttpUrl(url, true);
    await this.ensureLaunched(opts?.visible ?? true);
    return this.navigate("url", safeUrl);
  }

  async navigate(action: BrowserNavigateAction, url?: string): Promise<BrowserPageLocation> {
    const client = await this.ensureLaunched();
    if (action === "url") {
      const safeUrl = assertSafeHttpUrl(url ?? "", true);
      await this.waitForLoadSettle(client, async () => {
        const navRes = await client.send<{ errorText?: string }>("Page.navigate", { url: safeUrl });
        if (navRes.errorText) {
          throw new Error(`页面加载失败：${navRes.errorText}`);
        }
      });
    } else if (action === "reload") {
      await this.waitForLoadSettle(client, async () => {
        await client.send("Page.reload", { ignoreCache: false });
      });
    } else if (action === "back" || action === "forward") {
      const history = await client.send<{
        currentIndex?: number;
        entries?: Array<{ id: number; url?: string }>;
      }>("Page.getNavigationHistory");
      const currentIdx = typeof history.currentIndex === "number" ? history.currentIndex : -1;
      const entries = Array.isArray(history.entries) ? history.entries : [];
      const targetIdx = action === "back" ? currentIdx - 1 : currentIdx + 1;
      const entry = entries[targetIdx];
      if (entry) {
        await this.waitForLoadSettle(client, async () => {
          await client.send("Page.navigateToHistoryEntry", { entryId: entry.id });
        }, 4_000);
      }
    }

    if (this.lastBanner) {
      await this.setOverlayBanner(this.lastBanner).catch(() => {});
    }
    return this.readLocation();
  }

  async snapshot(opts?: { maxElements?: number; maxTextChars?: number }): Promise<BrowserPageSnapshot> {
    const result = await this.evalJson<BrowserPageSnapshot & { error?: string }>(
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
    await delay(180);
    if (result.ok) {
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
      await delay(300);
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
    const client = await this.ensureLaunched();
    const res = await client.send<{ data?: string }>("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
    });
    if (!res.data) {
      throw new Error("Chrome CDP 截图返回为空。");
    }
    return {
      base64: res.data,
      mimeType: "image/png",
    };
  }

  async bringToFront(banner?: BrowserOverlayBanner): Promise<void> {
    if (banner !== undefined) {
      await this.setOverlayBanner(banner).catch(() => {});
    }
    if (!this.cdp?.isConnected()) return;
    await this.cdp.send("Page.bringToFront").catch(() => {});
    if (process.platform === "darwin" && this.child?.pid) {
      const pid = this.child.pid;
      await new Promise<void>((resolve) => {
        execFile(
          "osascript",
          ["-e", `tell application "System Events" to set frontmost of first process whose unix id is ${pid} to true`],
          { timeout: 1_500 },
          () => resolve(),
        );
      });
    }
  }

  async setOverlayBanner(banner: BrowserOverlayBanner | null): Promise<void> {
    this.lastBanner = banner;
    if (!this.cdp?.isConnected()) return;
    await this.evalJson(buildOverlayBannerScript(banner), { ok: true }).catch(() => {});
  }

  async close(): Promise<void> {
    this.lastBanner = null;
    this.debugPort = null;
    const client = this.cdp;
    this.cdp = null;
    if (client) {
      await client.close();
    }
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch { /* ignore */ }
      await delay(150);
      if (child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch { /* ignore */ }
      }
    }
  }
}
