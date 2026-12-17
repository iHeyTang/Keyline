import { useEffect, useState, type FormEvent } from "react";
import { useI18n, type LocalePreference } from "../shared/i18n";
import { CloudApiError, cloudBridge, type CloudMetaResponse } from "./cloud-bridge";

export function WebAuthGate({
  meta,
  kickedReason,
}: {
  meta: CloudMetaResponse | null;
  kickedReason?: string | null;
}) {
  const { tr, preference, setPreference } = useI18n();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [needsInvite, setNeedsInvite] = useState(false);
  const [isNewUser, setIsNewUser] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [sendingCode, setSendingCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState(kickedReason || "");

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [cooldown]);

  const inviteRequired = Boolean(meta?.registrationPolicy?.inviteCodeRequired);
  const showInviteField = needsInvite || Boolean(inviteRequired && isNewUser);

  const handleSendCode = async () => {
    const cleanEmail = email.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      setError(tr("请先输入有效的邮箱地址。", "Please enter a valid email address first."));
      return;
    }
    setSendingCode(true);
    setError("");
    setNotice("");
    try {
      const res = await cloudBridge.sendEmailOtp(cleanEmail, inviteCode);
      setCooldown(res.cooldownSeconds ?? 60);
      if (res.isNewUser) setIsNewUser(true);
      if (res.devCode) setCode(res.devCode);
      setNotice(tr("6 位验证码已发送到你的邮箱，10 分钟内有效。", "A 6-digit verification code has been sent to your email. It expires in 10 minutes."));
    } catch (err) {
      if (err instanceof CloudApiError) {
        if (err.inviteCodeRequired) {
          setNeedsInvite(true);
          setIsNewUser(true);
        }
        if (err.retryAfterSeconds) setCooldown(err.retryAfterSeconds);
        setError(err.message);
      } else {
        setError(tr("发送验证码失败，请稍后重试。", "Failed to send verification code. Please try again later."));
      }
    } finally {
      setSendingCode(false);
    }
  };

  const handleSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (submitting) return;
    const cleanEmail = email.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      setError(tr("请输入有效的邮箱地址。", "Please enter a valid email address."));
      return;
    }
    if (!/^\d{6}$/.test(code.trim())) {
      setError(tr("请输入 6 位数字验证码。", "Please enter the 6-digit verification code."));
      return;
    }
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      await cloudBridge.verifyEmailOtp({
        email: cleanEmail,
        code: code.trim(),
        displayName,
        inviteCode,
      });
    } catch (err) {
      if (err instanceof CloudApiError) {
        if (err.inviteCodeRequired) {
          setNeedsInvite(true);
          setIsNewUser(true);
        }
        setError(err.message);
      } else {
        setError(tr("登录失败，请检查验证码后重试。", "Sign-in failed. Please check your verification code and try again."));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="kl-web-auth-page">
      <div className="kl-web-auth-topbar">
        <a href="/" className="kl-web-brand">
          <img src="/icon.svg" alt="" className="kl-web-brand-icon" />
          <span>Keyline</span>
        </a>
        <div className="kl-web-topbar-actions">
          <select
            className="kl-web-locale-select"
            aria-label={tr("切换界面语言", "Switch display language")}
            value={preference}
            onChange={(e) => { void setPreference(e.target.value as LocalePreference); }}
          >
            <option value="system">{tr("跟随系统", "Auto")}</option>
            <option value="zh-CN">简体中文</option>
            <option value="en-US">English</option>
          </select>
          <a href="/" className="kl-web-ghost-link">
            {tr("← 返回官网", "← Back to Website")}
          </a>
        </div>
      </div>

      <main className="kl-web-auth-center">
        <div className="kl-web-auth-card">
          <div className="kl-web-auth-head">
            <img src="/icon.svg" alt="Keyline" className="kl-web-auth-emblem" />
            <h1>{tr("登录 Keyline 官方云工作台", "Sign in to Keyline Cloud Workspace")}</h1>
            <p>{tr("统一账号，直连你电脑上的完整 Keyline 工作台、实时事项与跨设备审批", "One account to access your full Keyline workspace, live matters, and cross-device approvals.")}</p>
            {inviteRequired && (
              <span className="kl-web-beta-pill">{tr("官方云内测中 · 新用户需邀请码，已注册账号直接登录", "Cloud Beta · Invite code required for new accounts; existing users sign in directly")}</span>
            )}
          </div>

          <form className="kl-web-auth-form" onSubmit={(e) => { void handleSubmit(e); }}>
            <label className="kl-web-field">
              <span>{tr("邮箱地址", "Email Address")}</span>
              <input
                type="email"
                autoComplete="email"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={submitting}
                required
              />
            </label>

            {showInviteField && (
              <label className="kl-web-field">
                <span className="kl-web-field-row">
                  <span>{tr("内测邀请码", "Beta Invite Code")}</span>
                  <small>{tr("新邮箱首次注册需要", "Required for new email registration")}</small>
                </span>
                <input
                  type="text"
                  placeholder={tr("输入内测邀请码", "Enter beta invite code")}
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  disabled={submitting}
                />
              </label>
            )}

            <div className="kl-web-field">
              <span>{tr("邮箱验证码", "Email Verification Code")}</span>
              <div className="kl-web-otp-row">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  autoComplete="one-time-code"
                  placeholder={tr("6 位数字验证码", "6-digit code")}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  disabled={submitting}
                />
                <button
                  type="button"
                  className="kl-web-btn-secondary"
                  disabled={sendingCode || submitting || cooldown > 0 || !email.trim()}
                  onClick={() => { void handleSendCode(); }}
                >
                  {sendingCode ? tr("发送中…", "Sending…") : cooldown > 0 ? `${cooldown}s` : tr("发送验证码", "Send Code")}
                </button>
              </div>
            </div>

            {isNewUser && (
              <label className="kl-web-field">
                <span className="kl-web-field-row">
                  <span>{tr("昵称", "Display Name")}</span>
                  <small>{tr("可选", "Optional")}</small>
                </span>
                <input
                  type="text"
                  autoComplete="name"
                  placeholder={tr("例如：阿辉", "e.g., Alex")}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  disabled={submitting}
                />
              </label>
            )}

            {error && <div className="kl-web-feedback is-error" role="alert">{error}</div>}
            {notice && <div className="kl-web-feedback is-ok" role="status">{notice}</div>}

            <button type="submit" className="kl-web-btn-primary" disabled={submitting}>
              {submitting ? tr("正在连接工作台…", "Connecting to workspace…") : tr("验证并进入工作台", "Verify & Open Workspace")}
            </button>
          </form>

          <div className="kl-web-auth-foot">
            {tr("Keyline 桌面客户端可免费本地使用，无需登录官方云；同账号通用桌面端、网页端与手机 PWA。", "The Keyline desktop app is free to use locally without signing in. One account works across Desktop, Web, and Mobile PWA.")}
          </div>
        </div>
      </main>
    </div>
  );
}
