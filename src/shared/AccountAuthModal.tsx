import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../packages/ui/index.js";
import type { CloudStatusSnapshotView } from "./cloud-presentation";
import "./account-auth-modal.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

interface SendEmailCodeRpcResult {
  sent: boolean;
  expiresInSeconds?: number;
  devCode?: string;
  isNewUser?: boolean;
  inviteCodeRequired?: boolean;
  inviteCodeInvalid?: boolean;
  message?: string;
}

export interface OpenAccountAuthOptions {
  contextHint?: string;
  onSuccess?: (status: CloudStatusSnapshotView) => void;
}

const OPEN_AUTH_EVENT = "keyline:open-account-auth";
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  contextHint?: string;
  onClose: () => void;
  onSuccess?: (status: CloudStatusSnapshotView) => void;
}

export function AccountAuthModal({
  open,
  contextHint,
  onClose,
  onSuccess,
}: AccountAuthModalProps) {
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);

  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [inviteRequiredForEmail, setInviteRequiredForEmail] = useState<string | null>(null);
  const [isNewUserFlow, setIsNewUserFlow] = useState(false);

  const [showAdvancedServer, setShowAdvancedServer] = useState(false);
  const [serverUrlInput, setServerUrlInput] = useState("");

  const [busy, setBusy] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const [infoHint, setInfoHint] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const inviteInputRef = useRef<HTMLInputElement | null>(null);
  const codeInputRef = useRef<HTMLInputElement | null>(null);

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
    setError("");
    setNotice("");
    setInfoHint("");
    setCode("");
    setInviteCode("");
    setInviteRequiredForEmail(null);
    setIsNewUserFlow(false);
    setCodeCooldown(0);
    setShowAdvancedServer(false);
    void refreshMeta();
    const timer = setTimeout(() => {
      emailInputRef.current?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [open, refreshMeta]);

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

  const normalizedEmail = email.trim().toLowerCase();
  const showInviteInput = inviteRequiredForEmail !== null && inviteRequiredForEmail === normalizedEmail;
  const configuredOAuth = (cloudStatus?.oauthProviders ?? []).filter((p) => p.configured);
  const effectiveServerUrl = serverUrlInput.trim() || undefined;

  const handleEmailChange = (nextValue: string) => {
    const nextNorm = nextValue.trim().toLowerCase();
    setEmail(nextValue);
    if (nextNorm !== normalizedEmail) {
      if (inviteRequiredForEmail && inviteRequiredForEmail !== nextNorm) {
        setInviteRequiredForEmail(null);
        setInviteCode("");
      }
      setIsNewUserFlow(false);
      setCode("");
      setCodeCooldown(0);
      setError("");
      setNotice("");
      setInfoHint("");
    }
  };

  const handleSaveServerUrl = async () => {
    const trimmed = serverUrlInput.trim();
    if (!trimmed) {
      setError("请输入有效的服务器地址。");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    setInfoHint("");
    try {
      await workspaceRpc<CloudStatusSnapshotView>("cloud_server_url_set", { serverUrl: trimmed });
      await refreshMeta();
      setInviteRequiredForEmail(null);
      setIsNewUserFlow(false);
      setInviteCode("");
      setCode("");
      setCodeCooldown(0);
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
    if (!cleanEmail || !SIMPLE_EMAIL_RE.test(cleanEmail)) {
      setInfoHint("");
      setNotice("");
      setError("请先输入有效的邮箱地址。");
      emailInputRef.current?.focus();
      return;
    }
    const cleanInvite = showInviteInput ? inviteCode.trim() : "";
    if (showInviteInput && !cleanInvite) {
      setInfoHint("");
      setNotice("");
      setError("请先填写内测邀请码。");
      inviteInputRef.current?.focus();
      return;
    }

    setSendingCode(true);
    setError("");
    setNotice("");
    setInfoHint("");
    try {
      const res = await workspaceRpc<SendEmailCodeRpcResult>("cloud_auth_send_code", {
        email: cleanEmail,
        ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
        ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
      });

      if (!res.sent && res.inviteCodeRequired) {
        setInviteRequiredForEmail(normalizedEmail);
        setIsNewUserFlow(true);
        if (res.inviteCodeInvalid) {
          setError(res.message || "内测邀请码无效，请核对后重试。");
          setTimeout(() => {
            inviteInputRef.current?.focus();
            inviteInputRef.current?.select();
          }, 30);
        } else {
          setInfoHint(res.message || "该邮箱尚未注册，请填写内测邀请码后再发送验证码。");
          setTimeout(() => {
            inviteInputRef.current?.focus();
          }, 30);
        }
        return;
      }

      setCodeCooldown(60);
      if (typeof res.isNewUser === "boolean") {
        setIsNewUserFlow(res.isNewUser);
      }
      if (res.devCode) {
        setCode(res.devCode);
      }
      setNotice(
        res.isNewUser
          ? "验证码已发送到你的邮箱，验证后将自动完成注册并登录。"
          : "6 位验证码已发送到你的邮箱，请注意查收。",
      );
      setTimeout(() => {
        codeInputRef.current?.focus();
      }, 30);
    } catch (failure) {
      const msg = typeof failure === "string" ? failure : "发送验证码失败，请稍后重试。";
      if (msg.includes("邀请码")) {
        setInviteRequiredForEmail(normalizedEmail);
        setIsNewUserFlow(true);
        if (!cleanInvite) {
          setInfoHint(msg);
          setTimeout(() => {
            inviteInputRef.current?.focus();
          }, 30);
        } else {
          setError(msg);
          setTimeout(() => {
            inviteInputRef.current?.focus();
            inviteInputRef.current?.select();
          }, 30);
        }
        return;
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
    if (!cleanEmail || !SIMPLE_EMAIL_RE.test(cleanEmail)) {
      setInfoHint("");
      setError("请输入有效的邮箱地址。");
      emailInputRef.current?.focus();
      return;
    }
    const cleanInvite = showInviteInput ? inviteCode.trim() : "";
    if (showInviteInput && !cleanInvite) {
      setInfoHint("");
      setError("请先填写内测邀请码。");
      inviteInputRef.current?.focus();
      return;
    }
    if (!/^\d{6}$/.test(code.trim())) {
      setInfoHint("");
      setError("请输入 6 位数字验证码。");
      codeInputRef.current?.focus();
      return;
    }

    setBusy(true);
    setError("");
    setNotice("");
    setInfoHint("");
    try {
      const nextStatus = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_verify_code", {
        email: cleanEmail,
        code: code.trim(),
        ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
        ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
      });
      setCode("");
      setInviteCode("");
      setInviteRequiredForEmail(null);
      setIsNewUserFlow(false);
      onSuccess?.(nextStatus);
      onClose();
    } catch (failure) {
      const msg = typeof failure === "string" ? failure : "登录失败，请检查信息后重试。";
      if (msg.includes("邀请码")) {
        setInviteRequiredForEmail(normalizedEmail);
        setIsNewUserFlow(true);
        setTimeout(() => {
          inviteInputRef.current?.focus();
          if (cleanInvite) inviteInputRef.current?.select();
        }, 30);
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
    setInfoHint("");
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

  const primaryLabel = busy
    ? "请稍候…"
    : isNewUserFlow
      ? "注册并登录"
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
          <h2 id="kl-auth-title" className="kl-auth-title">登录 Keyline 账号</h2>
          <p className="kl-auth-subtitle">
            {contextHint || "一个账号，连通云同步、同事工位与团队协作"}
          </p>
        </div>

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
              onChange={(e) => handleEmailChange(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter"
                  && !e.nativeEvent.isComposing
                  && code.trim().length < 6
                  && !showInviteInput
                ) {
                  e.preventDefault();
                  if (!busy && !sendingCode && codeCooldown === 0 && email.trim()) {
                    void handleSendCode();
                  }
                }
              }}
              disabled={busy}
            />
          </div>

          {showInviteInput && (
            <div className="kl-auth-field is-revealed">
              <div className="kl-auth-label-row">
                <label className="kl-auth-label" htmlFor="kl-auth-invite">内测邀请码</label>
                <span className="kl-auth-label-hint">新用户注册需填写</span>
              </div>
              <input
                ref={inviteInputRef}
                id="kl-auth-invite"
                type="text"
                autoComplete="off"
                className="kl-auth-input"
                placeholder="输入内测邀请码"
                value={inviteCode}
                onChange={(e) => {
                  setInviteCode(e.target.value);
                  if (error) setError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && code.trim().length < 6) {
                    e.preventDefault();
                    if (!busy && !sendingCode && codeCooldown === 0) {
                      void handleSendCode();
                    }
                  }
                }}
                disabled={busy}
              />
            </div>
          )}

          <div className="kl-auth-field">
            <label className="kl-auth-label" htmlFor="kl-auth-code">邮箱验证码</label>
            <div className="kl-auth-code-row">
              <input
                ref={codeInputRef}
                id="kl-auth-code"
                type="text"
                inputMode="numeric"
                maxLength={6}
                autoComplete="one-time-code"
                className="kl-auth-input"
                placeholder="6 位数字验证码"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                  if (error) setError("");
                }}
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

          {error && <div className="kl-auth-feedback is-error" role="alert">{error}</div>}
          {!error && infoHint && <div className="kl-auth-feedback is-info" role="status">{infoHint}</div>}
          {!error && !infoHint && notice && <div className="kl-auth-feedback is-notice" role="status">{notice}</div>}

          <button type="submit" className="kl-auth-submit" disabled={busy}>
            {primaryLabel}
          </button>
        </form>

        {configuredOAuth.length > 0 && (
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
          <span className="kl-auth-footer-hint">未注册邮箱验证后将自动注册</span>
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
