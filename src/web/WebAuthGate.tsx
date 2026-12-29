import { HumanVerification } from "../shared/HumanVerification";
import type { HumanAnswer, HumanChallenge } from "../../packages/agent/human-verification.ts";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useI18n, type LocalePreference } from "../shared/i18n";
import { CloudApiError, cloudBridge, type CloudMetaResponse } from "./cloud-bridge";
import {
  detectMobileInstallEnvironment,
  extractHandoffCodeFromText,
  type MobileInstallEnvironment,
} from "./mobile-install-env";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

type AuthTabMode = "email" | "handoff";

function AuthShareIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="m7.5 7.5 4.5-4.5 4.5 4.5" />
      <path d="M5 12.5v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" />
    </svg>
  );
}

function AuthAddHomeIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
      <path d="M12 8.2v7.6M8.2 12h7.6" />
    </svg>
  );
}

function AuthMenuDotsIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5.5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="18.5" cy="12" r="1.8" />
    </svg>
  );
}

function AuthCheckIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.6 12.2 2.3 2.3 4.6-4.8" />
    </svg>
  );
}

export function WebAuthGate({
  meta,
  kickedReason,
  isMobileWeb = false,
}: {
  meta: CloudMetaResponse | null;
  kickedReason?: string | null;
  isMobileWeb?: boolean;
}) {
  const { tr, preference, setPreference } = useI18n();
  const [authMode, setAuthMode] = useState<AuthTabMode>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [handoffCode, setHandoffCode] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [needsInvite, setNeedsInvite] = useState(false);
  const [isNewUser, setIsNewUser] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [challenge, setChallenge] = useState<HumanChallenge>();
  const [sendingCode, setSendingCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState(kickedReason || "");

  useEffect(() => {
    setError(kickedReason || "");
  }, [kickedReason]);

  const [installEnv, setInstallEnv] = useState<MobileInstallEnvironment>(() => detectMobileInstallEnvironment());
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [showInstallSteps, setShowInstallSteps] = useState(false);
  const handoffInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onBeforeInstall = (ev: Event) => {
      ev.preventDefault();
      setDeferredPrompt(ev as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setDeferredPrompt(null);
      setShowInstallSteps(false);
      setInstallEnv("standalone");
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [cooldown]);

  const inviteRequired = Boolean(meta?.registrationPolicy?.inviteCodeRequired);
  const showInviteField = needsInvite || Boolean(inviteRequired && isNewUser);
  const isStandalone = installEnv === "standalone";
  const showPreLoginInstallCard = isMobileWeb && !isStandalone;

  const handleNativeInstall = async () => {
    if (!deferredPrompt) {
      setShowInstallSteps((v) => !v);
      return;
    }
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      setDeferredPrompt(null);
      if (choice.outcome === "accepted") {
        setInstallEnv("standalone");
      }
    } catch {
      setShowInstallSteps(true);
    }
  };

  const handleSendCode = async (human?: HumanAnswer) => {
    const cleanEmail = email.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      setError(tr("请先输入有效的邮箱地址。", "Please enter a valid email address first."));
      return;
    }
    setSendingCode(true);
    setError("");
    setNotice("");
    try {
      const res = await cloudBridge.sendEmailOtp(cleanEmail, inviteCode, human);
      setChallenge(undefined);
      setCooldown(res.cooldownSeconds ?? 60);
      if (res.isNewUser) setIsNewUser(true);
      if (res.devCode) setCode(res.devCode);
      setNotice(tr("6 位验证码已发送到你的邮箱，10 分钟内有效。", "A 6-digit verification code has been sent to your email. It expires in 10 minutes."));
    } catch (err) {
      if (err instanceof CloudApiError && err.challenge) {
        setChallenge(err.challenge);
        if (human) setError(err.message);
        return;
      }
      setChallenge(undefined);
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

  const handleEmailSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (submitting || sendingCode) return;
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

  const submitHandoffCode = useCallback(async (rawCode: string) => {
    const normalized = extractHandoffCodeFromText(rawCode);
    if (!normalized) {
      setError(tr("请输入有效的同步口令（格式如 KL-XXXX-XXXX）。", "Please enter a valid handoff code (e.g. KL-XXXX-XXXX)."));
      return;
    }
    setHandoffCode(normalized);
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      await cloudBridge.redeemHandoffCode(normalized);
    } catch (err) {
      if (err instanceof CloudApiError) {
        setError(err.message);
      } else {
        setError(tr("口令登录失败，请确认口令未过期后重试。", "Handoff sign-in failed. Please check the code and try again."));
      }
    } finally {
      setSubmitting(false);
    }
  }, [tr]);

  const handleHandoffSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (submitting) return;
    await submitHandoffCode(handoffCode);
  };

  const handlePasteHandoff = async () => {
    if (submitting) return;
    setError("");
    setNotice("");
    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
      handoffInputRef.current?.focus();
      setNotice(tr("请长按上方输入框粘贴同步口令。", "Long-press the input box above to paste your handoff code."));
      return;
    }
    try {
      const clipText = await navigator.clipboard.readText();
      const extracted = extractHandoffCodeFromText(clipText);
      if (!extracted) {
        handoffInputRef.current?.focus();
        setError(tr("剪贴板中未找到有效的 KL 同步口令，请先在原浏览器生成并复制。", "No valid KL handoff code found in clipboard. Generate and copy one in your signed-in browser first."));
        return;
      }
      await submitHandoffCode(extracted);
    } catch {
      handoffInputRef.current?.focus();
      setNotice(tr("未授权读取剪贴板，请直接长按输入框粘贴口令。", "Clipboard access unavailable. Paste the code directly into the input box."));
    }
  };

  const installTitle =
    installEnv === "in_app_browser"
      ? tr("请先在 Safari / 系统浏览器中打开", "Open in Safari or System Browser First")
      : installEnv === "ios_safari" || installEnv === "ios_other"
        ? tr("建议先添加到手机桌面再登录", "Add to Home Screen Before Signing In")
        : tr("推荐先添加到手机桌面", "Install Keyline on Your Home Screen");

  const installDesc =
    installEnv === "in_app_browser"
      ? tr("内置浏览器无法添加到桌面，切换系统浏览器后再添加并登录一次即可长期保活。", "In-app browsers cannot install home screen apps. Switch to Safari/system browser first.")
      : installEnv === "ios_safari" || installEnv === "ios_other"
        ? tr("iPhone 桌面应用与浏览器数据独立，先添加到桌面再登录一次，免去重复收验证码。", "iOS Home Screen apps keep separate storage from Safari. Add it first so you only sign in once.")
        : tr("添加到桌面后可全屏无地址栏启动，获得原生移动端体验。", "Launch full-screen without browser bars for a native mobile experience.");

  const installSteps =
    installEnv === "in_app_browser"
      ? [
          { icon: <AuthMenuDotsIcon />, text: tr("点击右上角「···」菜单，选择「在 Safari / 默认浏览器中打开」", "Tap the top-right “···” menu and choose “Open in Safari / Browser”") },
          { icon: <AuthShareIcon />, text: tr("在系统浏览器中点击「分享」或菜单按钮", "Tap Share or the browser menu in your system browser") },
          { icon: <AuthAddHomeIcon />, text: tr("选择「添加到主屏幕」，再从桌面图标打开登录", "Choose “Add to Home Screen”, then open Keyline from your Home Screen") },
        ]
      : installEnv === "ios_safari"
        ? [
            { icon: <AuthShareIcon />, text: tr("轻点 Safari 底部工具栏中间的「分享」按钮", "Tap the Share button in Safari’s bottom toolbar") },
            { icon: <AuthAddHomeIcon />, text: tr("向下滑动菜单，轻点「添加到主屏幕」", "Scroll down and tap “Add to Home Screen”") },
            { icon: <AuthCheckIcon />, text: tr("点右上角「添加」，回到桌面打开 Keyline 登录即可", "Tap “Add”, then open Keyline from your Home Screen to sign in") },
          ]
        : installEnv === "ios_other"
          ? [
              { icon: <AuthShareIcon />, text: tr("轻点地址栏右侧「分享」（或先用 Safari 打开本页）", "Tap Share beside the address bar (or open this page in Safari)") },
              { icon: <AuthAddHomeIcon />, text: tr("选择「添加到主屏幕」，再从桌面打开登录", "Tap “Add to Home Screen”, then open Keyline from your Home Screen") },
            ]
          : [
              { icon: <AuthMenuDotsIcon />, text: tr("点击浏览器右上角「⋮」菜单", "Open your browser’s ⋮ menu") },
              { icon: <AuthAddHomeIcon />, text: tr("选择「安装应用 / 添加到主屏幕」即可全屏使用", "Tap “Install App” or “Add to Home Screen”") },
            ];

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
            <p>{tr("登录后即可远程访问在线电脑、处理异机审批与接收团队分享。跨设备附件与文件传输需开通个人云服务。", "Sign in for remote access to your online computers, cross-device approvals, and team shares. Cross-device file transfers require Personal Cloud.")}</p>
            {inviteRequired && (
              <span className="kl-web-beta-pill">{tr("官方云内测中 · 新用户需邀请码，已注册账号直接登录", "Cloud Beta · Invite code required for new accounts; existing users sign in directly")}</span>
            )}
          </div>

          {showPreLoginInstallCard && (
            <div className="kl-web-install-tip" role="region" aria-label={tr("添加到手机桌面引导", "Add to Home Screen guide")}>
              <div className="kl-web-install-tip-head">
                <div className="kl-web-install-tip-copy">
                  <strong>{installTitle}</strong>
                  <p>{installDesc}</p>
                </div>
                <button
                  type="button"
                  className="kl-web-install-tip-btn"
                  onClick={() => { void handleNativeInstall(); }}
                >
                  {deferredPrompt
                    ? tr("立即安装", "Install")
                    : showInstallSteps
                      ? tr("收起", "Hide")
                      : tr("查看步骤", "Steps")}
                </button>
              </div>
              {showInstallSteps && (
                <ol className="kl-web-install-steps">
                  {installSteps.map((step, idx) => (
                    <li key={step.text}>
                      <span className="kl-web-install-step-ico" aria-hidden="true">{step.icon}</span>
                      <span>
                        <b>{idx + 1}. </b>
                        {step.text}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}

          <div className="kl-web-auth-tabs" role="tablist" aria-label={tr("登录方式", "Sign-in method")}>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === "email"}
              className={`kl-web-auth-tab${authMode === "email" ? " is-active" : ""}`}
              disabled={sendingCode || submitting}
              onClick={() => {
                setChallenge(undefined);
                setAuthMode("email");
                setError("");
                setNotice("");
              }}
            >
              {tr("邮箱验证码", "Email Code")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === "handoff"}
              className={`kl-web-auth-tab${authMode === "handoff" ? " is-active" : ""}`}
              disabled={sendingCode || submitting}
              onClick={() => {
                setChallenge(undefined);
                setAuthMode("handoff");
                setError("");
                setNotice("");
              }}
            >
              {tr("60 秒口令快登", "60s Sync Code")}
            </button>
          </div>

          {challenge ? (
            <HumanVerification key={challenge.id} challenge={challenge} busy={sendingCode} error={error}
              onVerify={handleSendCode} onBack={() => { setChallenge(undefined); setError(""); }} />
          ) : authMode === "email" ? (
            <form className="kl-web-auth-form" onSubmit={(e) => { void handleEmailSubmit(e); }}>
              <label className="kl-web-field">
                <span>{tr("邮箱地址", "Email Address")}</span>
                <input
                  type="email"
                  autoComplete="email"
                  placeholder="name@example.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setNeedsInvite(false);
                    setIsNewUser(false);
                    setCode("");
                    setInviteCode("");
                    setNotice("");
                    setError("");
                  }}
                  disabled={submitting || sendingCode}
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
          ) : (
            <form className="kl-web-auth-form" onSubmit={(e) => { void handleHandoffSubmit(e); }}>
              <p className="kl-web-handoff-hint">
                {tr(
                  "已在浏览器登录？在原页面打开「我的 → 添加到桌面并同步登录」生成 60 秒一次性口令，在此粘贴即可免收验证码直接进入。",
                  "Already signed in on your browser? Open Me → Add to Home Screen & Sync to generate a 60s one-time code, then paste it here.",
                )}
              </p>

              <div className="kl-web-field">
                <span>{tr("60 秒同步口令", "60s Sync Code")}</span>
                <div className="kl-web-otp-row">
                  <input
                    ref={handoffInputRef}
                    type="text"
                    className="kl-web-handoff-input"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="KL-XXXX-XXXX"
                    value={handoffCode}
                    onChange={(e) => setHandoffCode(e.target.value.toUpperCase())}
                    disabled={submitting}
                  />
                  <button
                    type="button"
                    className="kl-web-btn-secondary"
                    disabled={submitting}
                    onClick={() => { void handlePasteHandoff(); }}
                  >
                    {tr("一键粘贴", "Paste")}
                  </button>
                </div>
              </div>

              {error && <div className="kl-web-feedback is-error" role="alert">{error}</div>}
              {notice && <div className="kl-web-feedback is-ok" role="status">{notice}</div>}

              <button type="submit" className="kl-web-btn-primary" disabled={submitting || !handoffCode.trim()}>
                {submitting ? tr("正在同步登录…", "Syncing session…") : tr("验证口令并进入工作台", "Sign In with Sync Code")}
              </button>
            </form>
          )}

          <div className="kl-web-auth-foot">
            {tr("Keyline 桌面端可免费在本机使用，无需登录。一个账号通用桌面端、网页端与手机端。", "The Keyline desktop app is free to use locally without signing in. One account works across Desktop, Web, and Mobile PWA.")}
          </div>
        </div>
      </main>
    </div>
  );
}
