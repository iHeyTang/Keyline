import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  BrowserBackendPreference,
  BrowserConfigState,
  BrowserSessionSnapshot,
  BrowserTakeoverReason,
} from "../../packages/agent/protocol.ts";
import { Button } from "../../packages/ui/index.js";
import "./controlled-browser.css";

interface BrowserStatusPayload {
  session: BrowserSessionSnapshot;
  config: BrowserConfigState;
}

const TAKEOVER_REASON_TEXT: Record<BrowserTakeoverReason, string> = {
  login: "扫码 / 账号登录",
  captcha: "人机验证 / 验证码",
  payment: "支付与金额确认",
  confirm_submit: "提交前最终确认",
  manual_step: "手动介入操作",
};

const BACKEND_CHOICES: Array<{ id: BrowserBackendPreference; label: string; title: string }> = [
  { id: "auto", label: "自动", title: "优先使用本机 Chrome/Edge (CDP)，未安装时自动回退至 Keyline 内置窗口" },
  { id: "chrome_cdp", label: "Chrome CDP", title: "托管独立 Profile 的本地 Chrome / Edge / Chromium" },
  { id: "builtin_webview", label: "内置窗口", title: "Keyline 原生内置受控浏览器窗口（零外部依赖）" },
];

function formatTimeStamp(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "操作失败，请重试。";
}

export function ControlledBrowserWindow() {
  const [status, setStatus] = useState<BrowserStatusPayload | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [takeoverNote, setTakeoverNote] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [timelineOpen, setTimelineOpen] = useState(true);

  const isMac = useMemo(() => navigator.platform.toLowerCase().includes("mac"), []);

  const refreshStatus = useCallback(async () => {
    try {
      const payload = await invoke<BrowserStatusPayload>("agent_workspace_rpc", {
        method: "browser_status",
        args: {},
      });
      setStatus(payload);
      if (payload?.session?.url) {
        setUrlDraft((prev) => (prev ? prev : payload.session.url));
      }
      setError("");
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    let unlisten: UnlistenFn | undefined;
    void refreshStatus();

    void listen<BrowserSessionSnapshot>("browser-state", ({ payload }) => {
      if (!mounted || !payload) return;
      setStatus((prev) => {
        if (!prev) {
          void refreshStatus();
          return prev;
        }
        return { ...prev, session: payload };
      });
      if (payload.url) {
        setUrlDraft(payload.url);
      }
    }).then((dispose) => {
      if (mounted) unlisten = dispose;
      else dispose();
    }).catch(() => {});

    const onFocus = () => {
      void refreshStatus();
    };
    window.addEventListener("focus", onFocus);

    return () => {
      mounted = false;
      unlisten?.();
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshStatus]);

  const runRpc = useCallback(async (actionKey: string, method: string, args: Record<string, unknown> = {}) => {
    setBusyAction(actionKey);
    setError("");
    try {
      const res = await invoke<Partial<BrowserStatusPayload>>("agent_workspace_rpc", { method, args });
      if (res && res.session && res.config) {
        setStatus({ session: res.session, config: res.config });
        if (res.session.url) setUrlDraft(res.session.url);
      } else {
        await refreshStatus();
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyAction(null);
    }
  }, [refreshStatus]);

  const session = status?.session ?? null;
  const config = status?.config ?? null;
  const hasActiveSession = Boolean(session?.sessionId && session?.backend);
  const controlState = session?.controlState ?? "idle";
  const preference = config?.preference ?? "auto";
  const actions = useMemo(() => [...(session?.actions ?? [])].reverse(), [session?.actions]);

  const handleOpenUrl = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const target = urlDraft.trim();
    if (!target || busyAction) return;
    await runRpc("open", "browser_open_url", { url: target });
  };

  const handleSwitchBackend = async (nextPref: BrowserBackendPreference) => {
    if (busyAction || nextPref === preference) return;
    await runRpc("config", "browser_config_set", { preference: nextPref });
  };

  const handleFocusTarget = async () => {
    if (busyAction) return;
    setBusyAction("focus");
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "browser_focus_target",
        args: {},
      });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyAction(null);
    }
  };

  const stateBadgeText = controlState === "awaiting_human"
    ? "等待你接管"
    : controlState === "human"
      ? "手动接管中"
      : controlState === "agent"
        ? (session?.backendLabel ?? "运行中")
        : "待命中";

  return (
    <div className="cb-shell">
      <header className="cb-titlebar" data-mac={isMac ? "true" : undefined} data-tauri-drag-region>
        <div className="cb-titlebar-left" data-tauri-drag-region>
          <span className="cb-title" data-tauri-drag-region>受控浏览器</span>
          <span className="cb-state-pill" data-state={controlState}>
            <span className="cb-dot" data-pulse={controlState === "agent" || controlState === "awaiting_human" ? "true" : undefined} />
            <span>{stateBadgeText}</span>
          </span>
        </div>

        <div className="cb-backend-switch" role="group" aria-label="选择浏览器后端">
          {BACKEND_CHOICES.map((choice) => (
            <button
              key={choice.id}
              type="button"
              className="cb-backend-btn"
              title={choice.title}
              aria-pressed={preference === choice.id}
              disabled={Boolean(busyAction)}
              onClick={() => { void handleSwitchBackend(choice.id); }}
            >
              {choice.label}
            </button>
          ))}
        </div>
      </header>

      <div className="cb-toolbar">
        <button
          type="button"
          className="cb-icon-btn"
          title="后退"
          aria-label="后退"
          disabled={!hasActiveSession || Boolean(busyAction)}
          onClick={() => { void runRpc("back", "browser_navigate", { action: "back" }); }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10 3.5 5.5 8l4.5 4.5" />
          </svg>
        </button>
        <button
          type="button"
          className="cb-icon-btn"
          title="前进"
          aria-label="前进"
          disabled={!hasActiveSession || Boolean(busyAction)}
          onClick={() => { void runRpc("forward", "browser_navigate", { action: "forward" }); }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 3.5 10.5 8 6 12.5" />
          </svg>
        </button>
        <button
          type="button"
          className="cb-icon-btn"
          title="刷新网页"
          aria-label="刷新网页"
          disabled={!hasActiveSession || Boolean(busyAction)}
          onClick={() => { void runRpc("reload", "browser_navigate", { action: "reload" }); }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M13 8a5 5 0 1 1-1.3-3.35M13 3.2v2.4h-2.4" />
          </svg>
        </button>

        <form className="cb-address-form" onSubmit={(e) => { void handleOpenUrl(e); }}>
          <input
            type="text"
            className="cb-address-input"
            value={urlDraft}
            placeholder="输入 https:// 网址回车打开，或等待伙伴自动启动…"
            disabled={Boolean(busyAction)}
            onChange={(e) => setUrlDraft(e.target.value)}
          />
          <Button
            type="submit"
            variant="capsule"
            size="small"
            disabled={!urlDraft.trim() || Boolean(busyAction)}
          >
            {busyAction === "open" ? "打开中…" : "前往"}
          </Button>
        </form>

        {hasActiveSession && (
          <button
            type="button"
            className="cb-icon-btn"
            title="关闭当前受控浏览器会话"
            aria-label="关闭浏览器"
            disabled={Boolean(busyAction)}
            onClick={() => { void runRpc("close", "browser_close"); }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
            </svg>
          </button>
        )}
      </div>

      {controlState === "agent" && hasActiveSession && (
        <section className="cb-banner" data-mode="agent" aria-label="伙伴操作状态">
          <div className="cb-banner-head">
            <div className="cb-banner-copy">
              <span className="cb-banner-title">
                <span className="cb-dot" data-pulse="true" style={{ color: "var(--keyline-accent, #0a84ff)" }} />
                伙伴正在托管网页操作
              </span>
              <p className="cb-banner-desc">你可以随时点击「一键接管」暂停伙伴并亲自操作，完成后再交还继续。</p>
            </div>
          </div>
          <div className="cb-banner-actions">
            <Button
              type="button"
              variant="filled"
              size="small"
              disabled={Boolean(busyAction)}
              onClick={() => { void runRpc("takeover", "browser_takeover_begin"); }}
            >
              一键接管
            </Button>
            <Button
              type="button"
              variant="glass"
              size="small"
              disabled={Boolean(busyAction)}
              onClick={() => { void handleFocusTarget(); }}
            >
              切到真实窗口
            </Button>
            <Button
              type="button"
              variant="glass"
              size="small"
              disabled={Boolean(busyAction)}
              onClick={() => { void runRpc("preview", "browser_refresh_preview"); }}
            >
              {busyAction === "preview" ? "刷新中…" : "刷新画面"}
            </Button>
          </div>
        </section>
      )}

      {controlState === "awaiting_human" && (
        <section className="cb-banner" data-mode="awaiting_human" aria-label="等待人工接管">
          <div className="cb-banner-head">
            <div className="cb-banner-copy">
              <span className="cb-banner-title">
                <span className="cb-dot" data-pulse="true" style={{ color: "#d97706" }} />
                等待你接管：{session?.takeoverReason ? TAKEOVER_REASON_TEXT[session.takeoverReason] : "手动介入操作"}
              </span>
              <p className="cb-banner-desc">
                {session?.takeoverSummary || "请在真实浏览器窗口中完成登录、验证码或确认操作，完成后点击下方按钮交还伙伴继续。"}
              </p>
            </div>
          </div>
          <div className="cb-banner-actions">
            <input
              type="text"
              className="cb-note-input"
              value={takeoverNote}
              placeholder="可选：给伙伴的补充说明…"
              disabled={Boolean(busyAction)}
              onChange={(e) => setTakeoverNote(e.target.value)}
            />
          </div>
          <div className="cb-banner-actions">
            {hasActiveSession && (
              <Button
                type="button"
                variant="glass"
                size="small"
                disabled={Boolean(busyAction)}
                onClick={() => { void handleFocusTarget(); }}
              >
                前往浏览器操作
              </Button>
            )}
            <Button
              type="button"
              variant="filled"
              size="small"
              disabled={Boolean(busyAction)}
              onClick={() => {
                const note = takeoverNote.trim() || undefined;
                setTakeoverNote("");
                void runRpc("resume", "browser_takeover_resume", note ? { note } : {});
              }}
            >
              {busyAction === "resume" ? "交还中…" : "已完成，交还伙伴继续"}
            </Button>
            <Button
              type="button"
              variant="glass"
              size="small"
              disabled={Boolean(busyAction)}
              onClick={() => {
                const note = takeoverNote.trim() || undefined;
                setTakeoverNote("");
                void runRpc("cancel", "browser_takeover_resume", { cancel: true, ...(note ? { note } : {}) });
              }}
            >
              终止
            </Button>
          </div>
        </section>
      )}

      {controlState === "human" && hasActiveSession && (
        <section className="cb-banner" data-mode="human" aria-label="手动接管中">
          <div className="cb-banner-head">
            <div className="cb-banner-copy">
              <span className="cb-banner-title">
                <span className="cb-dot" style={{ color: "#2563eb" }} />
                你正在手动接管网页
              </span>
              <p className="cb-banner-desc">伙伴的后续操作已安全暂停，不会与你的点击或输入冲突。操作完成后点击交还即可继续。</p>
            </div>
          </div>
          <div className="cb-banner-actions">
            <Button
              type="button"
              variant="glass"
              size="small"
              disabled={Boolean(busyAction)}
              onClick={() => { void handleFocusTarget(); }}
            >
              前往浏览器窗口
            </Button>
            <Button
              type="button"
              variant="filled"
              size="small"
              disabled={Boolean(busyAction)}
              onClick={() => { void runRpc("resume", "browser_takeover_resume"); }}
            >
              交还伙伴继续
            </Button>
          </div>
        </section>
      )}

      {error && (
        <div className="cb-error-bar" role="alert">
          {error}
        </div>
      )}

      <main className="cb-stage">
        {hasActiveSession && session ? (
          <div className="cb-preview-card">
            <div
              className="cb-preview-viewport"
              title="点击切换到真实受控浏览器窗口"
              onClick={() => { void handleFocusTarget(); }}
            >
              {session.latestScreenshotBase64 ? (
                <>
                  <img
                    className="cb-preview-img"
                    src={`data:image/png;base64,${session.latestScreenshotBase64}`}
                    alt={session.title || session.url || "受控浏览器实时画面"}
                  />
                  <span className="cb-preview-overlay-hint">
                    点击切到真实窗口
                    {session.latestScreenshotAt ? ` · ${formatTimeStamp(session.latestScreenshotAt)}` : ""}
                  </span>
                </>
              ) : (
                <div className="cb-empty" style={{ border: 0, background: "transparent" }}>
                  <p>已连接到 {session.backendLabel}，点击下方刷新画面或切到真实窗口查看实时页面。</p>
                  <div className="cb-banner-actions">
                    <Button
                      type="button"
                      variant="glass"
                      size="small"
                      disabled={Boolean(busyAction)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runRpc("preview", "browser_refresh_preview");
                      }}
                    >
                      刷新画面
                    </Button>
                    <Button
                      type="button"
                      variant="filled"
                      size="small"
                      disabled={Boolean(busyAction)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleFocusTarget();
                      }}
                    >
                      切到真实窗口
                    </Button>
                  </div>
                </div>
              )}
            </div>

            <div className="cb-preview-meta">
              <div className="cb-preview-meta-copy">
                <span className="cb-preview-title">{session.title || "未命名网页"}</span>
                <span className="cb-preview-url">{session.url || "about:blank"}</span>
              </div>
              <Button
                type="button"
                variant="text"
                size="small"
                disabled={Boolean(busyAction)}
                onClick={() => { void runRpc("preview", "browser_refresh_preview"); }}
              >
                刷新
              </Button>
            </div>
          </div>
        ) : (
          <div className="cb-empty">
            <div className="cb-empty-icon" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <path d="M3.6 9h16.8M3.6 15h16.8M12 3c2.4 2.6 3.7 5.7 3.7 9s-1.3 6.4-3.7 9c-2.4-2.6-3.7-5.7-3.7-9s1.3-6.4 3.7-9Z" />
              </svg>
            </div>
            <h2>受控浏览器待命中</h2>
            <p>
              当伙伴需要执行网页代办时会自动打开独立托管浏览器；遇到登录、验证码或支付确认会自动交由你一键接管。你也可以在上方地址栏输入网址立即体验。
            </p>
            <div className="cb-detected-list" aria-label="可用浏览器后端">
              {config?.detectedCdpBrowsers.length ? (
                config.detectedCdpBrowsers.slice(0, 3).map((b) => (
                  <span key={b.executablePath} className="cb-detected-badge" data-ready="true">
                    {b.name} ✓
                  </span>
                ))
              ) : (
                <span className="cb-detected-badge">未检测到本地 Chrome/Edge</span>
              )}
              <span className="cb-detected-badge" data-ready="true">
                Keyline 内置窗口 ✓
              </span>
            </div>
          </div>
        )}
      </main>

      <section className="cb-timeline" aria-label="操作轨迹">
        <button
          type="button"
          className="cb-timeline-toggle"
          aria-expanded={timelineOpen}
          onClick={() => setTimelineOpen((v) => !v)}
        >
          <span>操作轨迹（{actions.length}）</span>
          <span>{timelineOpen ? "收起" : "展开"}</span>
        </button>
        {timelineOpen && (
          <div className="cb-timeline-list">
            {actions.length === 0 ? (
              <div className="cb-timeline-row">
                <span className="cb-timeline-text" style={{ color: "var(--keyline-text-secondary)" }}>
                  暂无网页操作记录
                </span>
              </div>
            ) : (
              actions.map((item) => (
                <div key={item.id} className="cb-timeline-row" data-ok={item.ok ? "true" : "false"}>
                  <span className="cb-timeline-time">{formatTimeStamp(item.at)}</span>
                  <span className="cb-timeline-actor">{item.actor === "human" ? "手动" : "伙伴"}</span>
                  <span className="cb-timeline-text" title={item.error || item.summary}>
                    {item.summary}{item.error ? ` · ${item.error}` : ""}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </section>
    </div>
  );
}
