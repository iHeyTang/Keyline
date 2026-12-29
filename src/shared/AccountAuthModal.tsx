import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../packages/ui/index.js";
import type { HumanAnswer, HumanChallenge } from "../../packages/agent/human-verification.ts";
import { HumanVerification } from "./HumanVerification";
import type { CloudStatusSnapshotView } from "./cloud-presentation";
import { useI18n } from "./i18n";
import "./account-auth-modal.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export type OAuthResult = CloudStatusSnapshotView | { challenge: HumanChallenge; message: string };

interface OAuthVerification {
  challenge: HumanChallenge;
  exchange: (human?: HumanAnswer) => Promise<OAuthResult>;
  onComplete: (status: CloudStatusSnapshotView) => void;
}

interface SendEmailCodeRpcResult {
  challenge?: HumanChallenge;
  sent: boolean;
  expiresInSeconds?: number;
  devCode?: string;
  isNewUser?: boolean;
  inviteCodeRequired?: boolean;
  inviteCodeInvalid?: boolean;
  message?: string;
}

export interface OpenAccountAuthOptions {
  /** A sign-in opened from a native <dialog> must join the browser's top layer too. */
  nativeDialog?: boolean;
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

export interface AccountAuthModalProps extends OpenAccountAuthOptions {
  oauthVerification?: OAuthVerification;
  open: boolean;
  onClose: () => void;
}

export function AccountAuthModal({
  open,
  nativeDialog,
  oauthVerification,
  contextHint,
  onClose,
  onSuccess,
}: AccountAuthModalProps) {
  const { tr } = useI18n();
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);

  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [inviteRequiredForEmail, setInviteRequiredForEmail] = useState<string | null>(null);
  const [isNewUserFlow, setIsNewUserFlow] = useState(false);

  const [showAdvancedServer, setShowAdvancedServer] = useState(false);
  const [serverUrlInput, setServerUrlInput] = useState("");

  const [busy, setBusy] = useState(false);
  const [verification, setVerification] = useState<{ challenge: HumanChallenge } | OAuthVerification>();
  const requestSequence = useRef(0);
  const [sendingCode, setSendingCode] = useState(false);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const [infoHint, setInfoHint] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const layerRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!open || !layer) return;
    layer.showModal();
    return () => layer.close();
  }, [open, nativeDialog]);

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
    requestSequence.current++;
    setSendingCode(false);
    setVerification(open ? oauthVerification : undefined);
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
  }, [open, oauthVerification, refreshMeta]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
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
      setError(tr("请输入有效的服务器地址。", "Please enter a valid server URL."));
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
      setNotice(tr("已更新服务器地址。", "Server URL updated."));
      setShowAdvancedServer(false);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("保存服务器地址失败。", "Failed to save server URL."));
    } finally {
      setBusy(false);
    }
  };

  const handleSendCode = async (human?: HumanAnswer) => {
    const cleanEmail = email.trim();
    if (!cleanEmail || !SIMPLE_EMAIL_RE.test(cleanEmail)) {
      setInfoHint("");
      setNotice("");
      setError(tr("请先输入有效的邮箱地址。", "Please enter a valid email address first."));
      emailInputRef.current?.focus();
      return;
    }
    const cleanInvite = showInviteInput ? inviteCode.trim() : "";
    if (showInviteInput && !cleanInvite) {
      setInfoHint("");
      setNotice("");
      setError(tr("请先填写内测邀请码。", "Please enter a beta invite code first."));
      inviteInputRef.current?.focus();
      return;
    }

    const request = ++requestSequence.current;
    setSendingCode(true);
    setError("");
    setNotice("");
    setInfoHint("");
    try {
      const res = await workspaceRpc<SendEmailCodeRpcResult>("cloud_auth_send_code", {
        email: cleanEmail,
        ...(human ? { human } : {}),
        ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
        ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
      });

      if (request !== requestSequence.current) return;
      if (!res.sent && res.challenge) {
        setVerification({ challenge: res.challenge });
        if (human) setError(tr("图形验证码错误或已过期，请重试。", "Incorrect or expired image code. Please try again."));
        return;
      }
      setVerification(undefined);
      if (!res.sent && res.inviteCodeRequired) {
        setInviteRequiredForEmail(normalizedEmail);
        setIsNewUserFlow(true);
        if (res.inviteCodeInvalid) {
          setError(res.message || tr("内测邀请码无效，请核对后重试。", "Invalid beta invite code. Please check and try again."));
          setTimeout(() => {
            inviteInputRef.current?.focus();
            inviteInputRef.current?.select();
          }, 30);
        } else {
          setInfoHint(
            res.message || tr(
              "该邮箱尚未注册，请填写内测邀请码后再发送验证码。",
              "This email isn't registered yet. Enter a beta invite code before requesting a verification code.",
            ),
          );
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
          ? tr(
              "验证码已发送到你的邮箱，验证后将自动完成注册并登录。",
              "Verification code sent to your email. Verifying will automatically create your account and sign you in.",
            )
          : tr(
              "6 位验证码已发送到你的邮箱，请注意查收。",
              "A 6-digit verification code has been sent to your email.",
            ),
      );
      setTimeout(() => {
        codeInputRef.current?.focus();
      }, 30);
    } catch (failure) {
      if (request !== requestSequence.current) return;
      setVerification(undefined);
      const msg = typeof failure === "string"
        ? failure
        : tr("发送验证码失败，请稍后重试。", "Failed to send verification code. Please try again later.");
      if (msg.includes("邀请码") || /\binvite(?:\s+code)?\b/i.test(msg)) {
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
      if (request === requestSequence.current) setSendingCode(false);
    }
  };

  const handleVerification = async (human?: HumanAnswer) => {
    if (!verification || !("exchange" in verification)) return handleSendCode(human);
    const { exchange } = verification;
    setBusy(true);
    setError("");
    try {
      const result = await exchange(human);
      if ("challenge" in result) {
        setVerification({ ...verification, challenge: result.challenge });
        if (human) setError(tr("图形验证码错误或已过期，请重试。", "Incorrect or expired image code. Please try again."));
        return;
      }
      verification.onComplete(result);
      onClose();
    } catch (failure) {
      setVerification(undefined);
      setError(typeof failure === "string" ? failure : tr("请重新发起第三方登录。", "Please restart third-party sign-in."));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || sendingCode) return;
    const cleanEmail = email.trim();
    if (!cleanEmail || !SIMPLE_EMAIL_RE.test(cleanEmail)) {
      setInfoHint("");
      setError(tr("请输入有效的邮箱地址。", "Please enter a valid email address."));
      emailInputRef.current?.focus();
      return;
    }
    const cleanInvite = showInviteInput ? inviteCode.trim() : "";
    if (showInviteInput && !cleanInvite) {
      setInfoHint("");
      setError(tr("请先填写内测邀请码。", "Please enter a beta invite code first."));
      inviteInputRef.current?.focus();
      return;
    }
    if (!/^\d{6}$/.test(code.trim())) {
      setInfoHint("");
      setError(tr("请输入 6 位数字验证码。", "Please enter the 6-digit verification code."));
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
      const msg = typeof failure === "string"
        ? failure
        : tr("登录失败，请检查信息后重试。", "Sign-in failed. Please check your details and try again.");
      if (msg.includes("邀请码") || /\binvite(?:\s+code)?\b/i.test(msg)) {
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
      setNotice(
        tr(
          "已在浏览器打开 {provider} 授权页，完成后将自动登录。",
          "Opened {provider} authorization page in your browser. You will be signed in automatically once complete.",
          { provider: provider === "github" ? "GitHub" : "Google" },
        ),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("发起第三方登录失败。", "Failed to start third-party sign-in."));
    } finally {
      setBusy(false);
    }
  };

  const primaryLabel = busy
    ? tr("请稍候…", "Please wait…")
    : isNewUserFlow
      ? tr("注册并登录", "Sign Up & Sign In")
      : tr("登录", "Sign In");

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
        role={nativeDialog ? undefined : "dialog"}
        aria-modal={nativeDialog ? undefined : "true"}
        aria-labelledby="kl-auth-title"
      >
        <button
          type="button"
          className="kl-auth-close"
          aria-label={tr("关闭", "Close")}
          disabled={busy}
          onClick={onClose}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>

        <div className="kl-auth-head">
          <div className="kl-auth-emblem" aria-hidden="true">
            <svg viewBox="0 0 100 100" aria-hidden="true">
              <defs>
                <radialGradient id="kl-auth-mallow-body" cx="38%" cy="26%" r="70%">
                  <stop offset="0%" stopColor="#323438" />
                  <stop offset="52%" stopColor="#1D1F22" />
                  <stop offset="100%" stopColor="#121316" />
                </radialGradient>
              </defs>
              <path
                d="M50 25.633 C72.273 25.633 87.75 39.115 87.75 57.091 C87.75 72.321 76.048 75.567 50 75.567 C23.952 75.567 12.25 72.321 12.25 57.091 C12.25 39.115 27.727 25.633 50 25.633 Z"
                fill="url(#kl-auth-mallow-body)"
              />
              <ellipse cx="34.523" cy="47.216" rx="3.247" ry="3.851" fill="#FFFFFF" />
              <path d="M60.041 49.677 Q65.478 40.506 70.914 49.677" fill="none" stroke="#FFFFFF" strokeWidth="4.983" strokeLinecap="round" />
            </svg>
          </div>
          <h2 id="kl-auth-title" className="kl-auth-title">{tr("登录 Keyline 账号", "Sign In to Keyline")}</h2>
          <p className="kl-auth-subtitle">
            {contextHint || tr("登录后可远程访问在线电脑、处理异机审批，并使用内置 AI 与团队协作", "Sign in for remote computer access, cross-device approvals, built-in AI, and teams")}
          </p>
        </div>

        {verification ? (
          <HumanVerification key={verification.challenge.id} desktop oauth={"exchange" in verification}
            challenge={verification.challenge} busy={busy || sendingCode} error={error}
            onVerify={handleVerification} onBack={() => { setVerification(undefined); setError(""); }} />
        ) : <>
        <form className="kl-auth-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="kl-auth-field">
            <label className="kl-auth-label" htmlFor="kl-auth-email">{tr("邮箱地址", "Email Address")}</label>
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
              disabled={busy || sendingCode}
            />
          </div>

          {showInviteInput && (
            <div className="kl-auth-field is-revealed">
              <div className="kl-auth-label-row">
                <label className="kl-auth-label" htmlFor="kl-auth-invite">{tr("内测邀请码", "Beta Invite Code")}</label>
                <span className="kl-auth-label-hint">{tr("新用户注册需填写", "Required for new accounts")}</span>
              </div>
              <input
                ref={inviteInputRef}
                id="kl-auth-invite"
                type="text"
                autoComplete="off"
                className="kl-auth-input"
                placeholder={tr("输入内测邀请码", "Enter beta invite code")}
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
                disabled={busy || sendingCode}
              />
            </div>
          )}

          <div className="kl-auth-field">
            <label className="kl-auth-label" htmlFor="kl-auth-code">{tr("邮箱验证码", "Verification Code")}</label>
            <div className="kl-auth-code-row">
              <input
                ref={codeInputRef}
                id="kl-auth-code"
                type="text"
                inputMode="numeric"
                maxLength={6}
                autoComplete="one-time-code"
                className="kl-auth-input"
                placeholder={tr("6 位数字验证码", "6-digit code")}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                  if (error) setError("");
                }}
                disabled={busy || sendingCode}
              />
              <button
                type="button"
                className="kl-auth-send-code"
                disabled={busy || sendingCode || codeCooldown > 0 || !email.trim()}
                onClick={() => void handleSendCode()}
              >
                {sendingCode ? tr("发送中…", "Sending…") : codeCooldown > 0 ? `${codeCooldown}s` : tr("发送验证码", "Send Code")}
              </button>
            </div>
          </div>

          {error && <div className="kl-auth-feedback is-error" role="alert">{error}</div>}
          {!error && infoHint && <div className="kl-auth-feedback is-info" role="status">{infoHint}</div>}
          {!error && !infoHint && notice && <div className="kl-auth-feedback is-notice" role="status">{notice}</div>}

          <button type="submit" className="kl-auth-submit" disabled={busy || sendingCode}>
            {primaryLabel}
          </button>
        </form>

        {configuredOAuth.length > 0 && (
          <div className="kl-auth-oauth">
            <div className="kl-auth-divider"><span>{tr("或使用其他方式", "Or continue with")}</span></div>
            <div className="kl-auth-oauth-row">
              {configuredOAuth.map((p) => (
                <Button
                  key={p.provider}
                  variant="capsule"
                  size="small"
                  disabled={busy || sendingCode}
                  onClick={() => void handleOAuth(p.provider)}
                >
                  {p.provider === "github" ? tr("GitHub 继续", "Continue with GitHub") : tr("Google 继续", "Continue with Google")}
                </Button>
              ))}
            </div>
          </div>
        )}

        <div className="kl-auth-footer">
          <span className="kl-auth-footer-hint">{tr("未注册邮箱验证后将自动注册", "New emails are registered automatically upon verification")}</span>
          <button
            type="button"
            className="kl-auth-advanced-btn"
            aria-expanded={showAdvancedServer}
            onClick={() => setShowAdvancedServer((v) => !v)}
          >
            {tr("高级", "Advanced")}
          </button>
        </div>

        {showAdvancedServer && (
          <div className="kl-auth-advanced-panel">
            <div className="kl-auth-label-row">
              <span className="kl-auth-label">{tr("自定义服务器地址", "Custom Server URL")}</span>
              {cloudStatus?.defaultServerUrl && serverUrlInput.trim() !== cloudStatus.defaultServerUrl && (
                <button
                  type="button"
                  className="kl-auth-inline-link"
                  disabled={busy || sendingCode}
                  onClick={() => setServerUrlInput(cloudStatus.defaultServerUrl)}
                >
                  {tr("恢复官方默认", "Reset to Default")}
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
                disabled={busy || sendingCode}
              />
              <button
                type="button"
                className="kl-auth-send-code"
                disabled={busy || sendingCode}
                onClick={() => void handleSaveServerUrl()}
              >
                {tr("保存", "Save")}
              </button>
            </div>
          </div>
        )}
        </>}
      </div>
    </div>
  );

  const content = nativeDialog ? (
    <dialog
      ref={layerRef}
      className="kl-auth-top-layer"
      aria-labelledby="kl-auth-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      {modalNode}
    </dialog>
  ) : modalNode;
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
