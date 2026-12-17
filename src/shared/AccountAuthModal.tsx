import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../packages/ui/index.js";
import type { CloudStatusSnapshotView } from "./cloud-presentation";
import "./account-auth-modal.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export type AccountAuthModalView = "login" | "register" | "reset";
export type AccountLoginTab = "otp" | "password";

export interface OpenAccountAuthOptions {
  initialView?: AccountAuthModalView;
  initialLoginTab?: AccountLoginTab;
  contextHint?: string;
  onSuccess?: (status: CloudStatusSnapshotView) => void;
}

const OPEN_AUTH_EVENT = "keyline:open-account-auth";

/**
 * Global trigger so any feature (Cloud Sync, Colleague Workstation, Mobile Pairing, Team Collab)
 * can invoke the single unified Keyline Account sign-in modal without coupling to settings forms.
 */
export function openKeylineAccountAuthModal(options: OpenAccountAuthOptions = {}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenAccountAuthOptions>(OPEN_AUTH_EVENT, { detail: options }));
}

export function subscribeKeylineAccountAuthModal(
  handler: (options: OpenAccountAuthOptions) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const custom = event as CustomEvent<OpenAccountAuthOptions>;
    handler(custom.detail ?? {});
  };
  window.addEventListener(OPEN_AUTH_EVENT, listener);
  return () => window.removeEventListener(OPEN_AUTH_EVENT, listener);
}

export interface AccountAuthModalProps {
  open: boolean;
  initialView?: AccountAuthModalView;
  initialLoginTab?: AccountLoginTab;
  contextHint?: string;
  onClose: () => void;
  onSuccess?: (status: CloudStatusSnapshotView) => void;
}

export function AccountAuthModal({
  open,
  initialView = "login",
  initialLoginTab = "otp",
  contextHint,
  onClose,
  onSuccess,
}: AccountAuthModalProps) {
  const [view, setView] = useState<AccountAuthModalView>(initialView);
  const [loginTab, setLoginTab] = useState<AccountLoginTab>(initialLoginTab);
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);

  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [showInviteOverride, setShowInviteOverride] = useState(false);

  const [showAdvancedServer, setShowAdvancedServer] = useState(false);
  const [serverUrlInput, setServerUrlInput] = useState("");

  const [busy, setBusy] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const emailInputRef = useRef<HTMLInputElement | null>(null);

  const refreshMeta = useCallback(async () => {
    try {
      const status = await workspaceRpc<CloudStatusSnapshotView>("cloud_status_get", {
        refreshMeta: true,
        refreshDevices: false,
      });
      setCloudStatus(status);
      setServerUrlInput(status.serverUrl || status.defaultServerUrl || "https://keyline.iheytang.com");
    } catch {
      // Keep default fallback silently if offline
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setView(initialView);
    setLoginTab(initialLoginTab);
    setError("");
    setNotice("");
    setPassword("");
    setCode("");
    setShowAdvancedServer(false);
    void refreshMeta();
    const timer = setTimeout(() => {
      emailInputRef.current?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [open, initialView, initialLoginTab, refreshMeta]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  useEffect(() => {
    if (codeCooldown <= 0) return;
    const timer = setTimeout(() => setCodeCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [codeCooldown]);

  if (!open) return null;

  const policy = cloudStatus?.registrationPolicy;
  const inviteRequired = Boolean(policy?.inviteCodeRequired);
  const requireCodeOnRegister = Boolean(policy?.requireEmailCodeOnRegister);
  const configuredOAuth = (cloudStatus?.oauthProviders ?? []).filter((p) => p.configured);
  const effectiveServerUrl = serverUrlInput.trim() || undefined;

  const showInviteInput =
    (view === "register" && (inviteRequired || showInviteOverride))
    || (view === "login" && loginTab === "otp" && (inviteRequired || showInviteOverride));

  const showCodeRow =
    (view === "login" && loginTab === "otp")
    || view === "reset"
    || (view === "register" && requireCodeOnRegister);

  const handleSaveServerUrl = async () => {
    const trimmed = serverUrlInput.trim();
    if (!trimmed) {
      setError("请输入有效的服务器地址。");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await workspaceRpc<CloudStatusSnapshotView>("cloud_server_url_set", { serverUrl: trimmed });
      await refreshMeta();
      setNotice("已更新服务器地址。");
      setShowAdvancedServer(false);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存服务器地址失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleSendCode = async () => {
    const cleanEmail = email.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      setError("请先输入有效的邮箱地址。");
      return;
    }
    setSendingCode(true);
    setError("");
    setNotice("");
    try {
      const purpose =
        view === "reset"
          ? "reset_password"
          : view === "register"
            ? "register"
            : "login";
      const res = await workspaceRpc<{ sent: boolean; expiresInSeconds: number; devCode?: string }>("cloud_auth_send_code", {
        email: cleanEmail,
        purpose,
        ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
        ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
      });
      setCodeCooldown(60);
      if (res.devCode) {
        setCode(res.devCode);
      }
      setNotice(
        purpose === "reset_password"
          ? "重置验证码已发送到你的邮箱，10 分钟内有效。"
          : "6 位验证码已发送到你的邮箱，请注意查收。",
      );
    } catch (failure) {
      const msg = typeof failure === "string" ? failure : "发送验证码失败，请稍后重试。";
      if (msg.includes("邀请码")) {
        setShowInviteOverride(true);
      }
      setError(msg);
    } finally {
      setSendingCode(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const cleanEmail = email.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      setError("请输入有效的邮箱地址。");
      return;
    }
    if (showCodeRow && !/^\d{6}$/.test(code.trim())) {
      setError("请输入 6 位数字验证码。");
      return;
    }
    if (view === "register" && password.length < 8) {
      setError("请设置至少 8 位登录密码。");
      return;
    }
    if (view === "reset" && password.length < 8) {
      setError("新密码至少需要 8 位字符。");
      return;
    }
    if (view === "login" && loginTab === "password" && !password) {
      setError("请输入登录密码。");
      return;
    }

    setBusy(true);
    setError("");
    setNotice("");
    try {
      let nextStatus: CloudStatusSnapshotView;
      const cleanInvite = inviteCode.trim() || undefined;
      if (view === "login" && loginTab === "otp") {
        nextStatus = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_verify_code", {
          email: cleanEmail,
          code: code.trim(),
          ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
          ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
        });
      } else if (view === "login" && loginTab === "password") {
        nextStatus = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_login", {
          email: cleanEmail,
          password,
          ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
        });
      } else if (view === "register") {
        nextStatus = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_register", {
          email: cleanEmail,
          password,
          ...(code.trim() ? { code: code.trim() } : {}),
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
          ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
          ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
        });
      } else {
        nextStatus = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_reset_password", {
          email: cleanEmail,
          code: code.trim(),
          newPassword: password,
          ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
        });
      }
      setPassword("");
      setCode("");
      onSuccess?.(nextStatus);
      onClose();
    } catch (failure) {
      const msg = typeof failure === "string" ? failure : "登录失败，请检查信息后重试。";
      if (msg.includes("邀请码")) {
        setShowInviteOverride(true);
      }
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleOAuth = async (provider: "github" | "google") => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ authorizationUrl: string }>("cloud_auth_oauth_start", {
        provider,
        ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
      });
      await invoke("agent_runtime_open_url", { url: res.authorizationUrl });
      setNotice(`已在浏览器打开 ${provider === "github" ? "GitHub" : "Google"} 授权页，完成后将自动登录。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "发起第三方登录失败。");
    } finally {
      setBusy(false);
    }
  };

  const title =
    view === "register"
      ? "创建 Keyline 账号"
      : view === "reset"
        ? "重置登录密码"
        : "登录 Keyline 账号";

  const subtitle =
    view === "register"
      ? "一个账号通用云同步、同事工位与跨设备协作"
      : view === "reset"
        ? "输入注册邮箱接收验证码，验证后即可设置新密码"
        : contextHint || "一个账号，连通云同步、同事工位与团队协作";

  const primaryLabel = busy
    ? "请稍候…"
    : view === "register"
      ? "创建账号并登录"
      : view === "reset"
        ? "重置密码并登录"
        : "登录";

  const modalNode = (
    <div
      className="kl-auth-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="kl-auth-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kl-auth-title"
      >
        <button
          type="button"
          className="kl-auth-close"
          aria-label="关闭"
          disabled={busy}
          onClick={onClose}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>

        <div className="kl-auth-head">
          <div className="kl-auth-emblem" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6.8 18.2h10.8a4.2 4.2 0 0 0 .5-8.36A5.6 5.6 0 0 0 7.2 8.2a3.9 3.9 0 0 0-.4 10Z" />
            </svg>
          </div>
          <h2 id="kl-auth-title" className="kl-auth-title">{title}</h2>
          <p className="kl-auth-subtitle">{subtitle}</p>
        </div>

        {view === "login" && (
          <div className="kl-auth-tabs" role="tablist" aria-label="登录方式">
            <button
              type="button"
              role="tab"
              aria-selected={loginTab === "otp"}
              className={`kl-auth-tab${loginTab === "otp" ? " is-active" : ""}`}
              onClick={() => {
                setLoginTab("otp");
                setError("");
                setNotice("");
              }}
            >
              验证码登录
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={loginTab === "password"}
              className={`kl-auth-tab${loginTab === "password" ? " is-active" : ""}`}
              onClick={() => {
                setLoginTab("password");
                setError("");
                setNotice("");
              }}
            >
              密码登录
            </button>
          </div>
        )}

        <form className="kl-auth-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="kl-auth-field">
            <label className="kl-auth-label" htmlFor="kl-auth-email">邮箱地址</label>
            <input
              ref={emailInputRef}
              id="kl-auth-email"
              type="email"
              autoComplete="email"
              className="kl-auth-input"
              placeholder="name@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={busy}
            />
          </div>

          {showInviteInput && (
            <div className="kl-auth-field">
              <div className="kl-auth-label-row">
                <label className="kl-auth-label" htmlFor="kl-auth-invite">内测邀请码</label>
                {view === "login" && (
                  <span className="kl-auth-label-hint">新用户必填 · 老用户可留空</span>
                )}
              </div>
              <input
                id="kl-auth-invite"
                type="text"
                className="kl-auth-input"
                placeholder="输入邀请码"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                disabled={busy}
              />
            </div>
          )}

          {showCodeRow && (
            <div className="kl-auth-field">
              <label className="kl-auth-label" htmlFor="kl-auth-code">
                {view === "reset" ? "重置验证码" : "邮箱验证码"}
              </label>
              <div className="kl-auth-code-row">
                <input
                  id="kl-auth-code"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  autoComplete="one-time-code"
                  className="kl-auth-input"
                  placeholder="6 位数字验证码"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="kl-auth-send-code"
                  disabled={busy || sendingCode || codeCooldown > 0 || !email.trim()}
                  onClick={() => void handleSendCode()}
                >
                  {sendingCode ? "发送中…" : codeCooldown > 0 ? `${codeCooldown}s` : "发送验证码"}
                </button>
              </div>
            </div>
          )}

          {view === "register" && (
            <div className="kl-auth-field">
              <div className="kl-auth-label-row">
                <label className="kl-auth-label" htmlFor="kl-auth-name">昵称</label>
                <span className="kl-auth-label-hint">可选</span>
              </div>
              <input
                id="kl-auth-name"
                type="text"
                autoComplete="name"
                className="kl-auth-input"
                placeholder="例如：阿辉"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                disabled={busy}
              />
            </div>
          )}

          {((view === "login" && loginTab === "password") || view === "register" || view === "reset") && (
            <div className="kl-auth-field">
              <div className="kl-auth-label-row">
                <label className="kl-auth-label" htmlFor="kl-auth-password">
                  {view === "reset" ? "新密码" : view === "register" ? "设置密码" : "密码"}
                </label>
                {view === "login" && loginTab === "password" && (
                  <button
                    type="button"
                    className="kl-auth-inline-link"
                    disabled={busy}
                    onClick={() => {
                      setView("reset");
                      setPassword("");
                      setCode("");
                      setError("");
                      setNotice("");
                    }}
                  >
                    忘记密码？
                  </button>
                )}
              </div>
              <input
                id="kl-auth-password"
                type="password"
                autoComplete={view === "login" ? "current-password" : "new-password"}
                className="kl-auth-input"
                placeholder={view === "login" ? "输入登录密码" : "至少 8 位字符"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
              />
            </div>
          )}

          {error && <div className="kl-auth-feedback is-error" role="alert">{error}</div>}
          {notice && <div className="kl-auth-feedback is-notice" role="status">{notice}</div>}

          <button type="submit" className="kl-auth-submit" disabled={busy}>
            {primaryLabel}
          </button>
        </form>

        {configuredOAuth.length > 0 && view !== "reset" && (
          <div className="kl-auth-oauth">
            <div className="kl-auth-divider"><span>或使用其他方式</span></div>
            <div className="kl-auth-oauth-row">
              {configuredOAuth.map((p) => (
                <Button
                  key={p.provider}
                  variant="capsule"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleOAuth(p.provider)}
                >
                  {p.provider === "github" ? "GitHub 继续" : "Google 继续"}
                </Button>
              ))}
            </div>
          </div>
        )}

        <div className="kl-auth-footer">
          <div className="kl-auth-switch">
            {view === "login" ? (
              <>
                <span>还没有账号？</span>
                <button
                  type="button"
                  className="kl-auth-inline-link"
                  disabled={busy}
                  onClick={() => {
                    setView("register");
                    setPassword("");
                    setCode("");
                    setError("");
                    setNotice("");
                  }}
                >
                  立即注册
                </button>
              </>
            ) : (
              <>
                <span>已有账号？</span>
                <button
                  type="button"
                  className="kl-auth-inline-link"
                  disabled={busy}
                  onClick={() => {
                    setView("login");
                    setPassword("");
                    setCode("");
                    setError("");
                    setNotice("");
                  }}
                >
                  返回登录
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            className="kl-auth-advanced-btn"
            aria-expanded={showAdvancedServer}
            onClick={() => setShowAdvancedServer((v) => !v)}
          >
            高级
          </button>
        </div>

        {showAdvancedServer && (
          <div className="kl-auth-advanced-panel">
            <div className="kl-auth-label-row">
              <span className="kl-auth-label">自定义服务器地址</span>
              {cloudStatus?.defaultServerUrl && serverUrlInput.trim() !== cloudStatus.defaultServerUrl && (
                <button
                  type="button"
                  className="kl-auth-inline-link"
                  onClick={() => setServerUrlInput(cloudStatus.defaultServerUrl)}
                >
                  恢复官方默认
                </button>
              )}
            </div>
            <div className="kl-auth-code-row">
              <input
                type="url"
                className="kl-auth-input is-compact"
                placeholder="https://keyline.iheytang.com"
                value={serverUrlInput}
                onChange={(e) => setServerUrlInput(e.target.value)}
                disabled={busy}
              />
              <button
                type="button"
                className="kl-auth-send-code"
                disabled={busy}
                onClick={() => void handleSaveServerUrl()}
              >
                保存
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}
