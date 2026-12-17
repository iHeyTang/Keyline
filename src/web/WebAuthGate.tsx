import { useEffect, useState, type FormEvent } from "react";
import { CloudApiError, cloudBridge, type CloudMetaResponse } from "./cloud-bridge";

export function WebAuthGate({
  meta,
  kickedReason,
}: {
  meta: CloudMetaResponse | null;
  kickedReason?: string | null;
}) {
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
      setError("请先输入有效的邮箱地址。");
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
      setNotice("6 位验证码已发送到你的邮箱，10 分钟内有效。");
    } catch (err) {
      if (err instanceof CloudApiError) {
        if (err.inviteCodeRequired) {
          setNeedsInvite(true);
          setIsNewUser(true);
        }
        if (err.retryAfterSeconds) setCooldown(err.retryAfterSeconds);
        setError(err.message);
      } else {
        setError("发送验证码失败，请稍后重试。");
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
      setError("请输入有效的邮箱地址。");
      return;
    }
    if (!/^\d{6}$/.test(code.trim())) {
      setError("请输入 6 位数字验证码。");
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
        setError("登录失败，请检查验证码后重试。");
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
        <a href="/" className="kl-web-ghost-link">
          ← 返回官网
        </a>
      </div>

      <main className="kl-web-auth-center">
        <div className="kl-web-auth-card">
          <div className="kl-web-auth-head">
            <img src="/icon.svg" alt="Keyline" className="kl-web-auth-emblem" />
            <h1>登录 Keyline 官方云工作台</h1>
            <p>统一账号，直连你电脑上的完整 Keyline 工作台、实时事项与跨设备审批</p>
            {inviteRequired && (
              <span className="kl-web-beta-pill">官方云内测中 · 新用户需邀请码，已注册账号直接登录</span>
            )}
          </div>

          <form className="kl-web-auth-form" onSubmit={(e) => { void handleSubmit(e); }}>
            <label className="kl-web-field">
              <span>邮箱地址</span>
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
                  <span>内测邀请码</span>
                  <small>新邮箱首次注册需要</small>
                </span>
                <input
                  type="text"
                  placeholder="输入内测邀请码"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  disabled={submitting}
                />
              </label>
            )}

            <div className="kl-web-field">
              <span>邮箱验证码</span>
              <div className="kl-web-otp-row">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  autoComplete="one-time-code"
                  placeholder="6 位数字验证码"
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
                  {sendingCode ? "发送中…" : cooldown > 0 ? `${cooldown}s` : "发送验证码"}
                </button>
              </div>
            </div>

            {isNewUser && (
              <label className="kl-web-field">
                <span className="kl-web-field-row">
                  <span>昵称</span>
                  <small>可选</small>
                </span>
                <input
                  type="text"
                  autoComplete="name"
                  placeholder="例如：阿辉"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  disabled={submitting}
                />
              </label>
            )}

            {error && <div className="kl-web-feedback is-error" role="alert">{error}</div>}
            {notice && <div className="kl-web-feedback is-ok" role="status">{notice}</div>}

            <button type="submit" className="kl-web-btn-primary" disabled={submitting}>
              {submitting ? "正在连接工作台…" : "验证并进入工作台"}
            </button>
          </form>

          <div className="kl-web-auth-foot">
            Keyline 桌面客户端可免费本地使用，无需登录官方云；同账号通用桌面端、网页端与手机 PWA。
          </div>
        </div>
      </main>
    </div>
  );
}
