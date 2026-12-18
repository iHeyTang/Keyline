import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useI18n } from "../../shared/i18n.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import {
  detectMobileInstallEnvironment,
  type MobileInstallEnvironment,
} from "../mobile-install-env.ts";
import { MobileBottomSheet } from "./MobilePrimitives.tsx";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface MobilePwaInstallGuideState {
  env: MobileInstallEnvironment;
  isStandalone: boolean;
  canNativeInstall: boolean;
  sheetOpen: boolean;
  openGuide: () => void;
  closeGuide: () => void;
  triggerNativeInstall: () => Promise<boolean>;
}

export function useMobilePwaInstallGuide(): MobilePwaInstallGuideState {
  const [env, setEnv] = useState<MobileInstallEnvironment>(() => detectMobileInstallEnvironment());
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);

  useEffect(() => {
    const onBeforeInstall = (ev: Event) => {
      ev.preventDefault();
      setDeferredPrompt(ev as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setDeferredPrompt(null);
      setSheetOpen(false);
      setEnv("standalone");
    };
    const mql = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(display-mode: standalone)")
      : null;
    const onDisplayChange = () => {
      setEnv(detectMobileInstallEnvironment());
    };

    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    mql?.addEventListener?.("change", onDisplayChange);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
      mql?.removeEventListener?.("change", onDisplayChange);
    };
  }, []);

  const triggerNativeInstall = useCallback(async () => {
    if (!deferredPrompt) return false;
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      setDeferredPrompt(null);
      if (choice.outcome === "accepted") {
        setSheetOpen(false);
        setEnv("standalone");
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, [deferredPrompt]);

  const openGuide = useCallback(() => {
    setSheetOpen(true);
  }, []);

  const closeGuide = useCallback(() => {
    setSheetOpen(false);
  }, []);

  const isStandalone = env === "standalone";

  return {
    env,
    isStandalone,
    canNativeInstall: deferredPrompt !== null,
    sheetOpen,
    openGuide,
    closeGuide,
    triggerNativeInstall,
  };
}

function KeylineAppMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      className="m-install-app-mark"
      aria-hidden="true"
    >
      <rect width="100" height="100" rx="22" fill="#f4f4f6" />
      <path
        d="M50 25.6C72.3 25.6 87.8 39.1 87.8 57.1 87.8 72.3 76 75.6 50 75.6 24 75.6 12.2 72.3 12.2 57.1 12.2 39.1 27.7 25.6 50 25.6Z"
        fill="#1c1e22"
      />
      <ellipse cx="34.5" cy="47.2" rx="3.3" ry="3.9" fill="#ffffff" />
      <path
        d="M60 49.7Q65.5 40.5 70.9 49.7"
        fill="none"
        stroke="#ffffff"
        strokeWidth="5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IosShareIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="m7.5 7.5 4.5-4.5 4.5 4.5" />
      <path d="M5 12.5v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" />
    </svg>
  );
}

function AddHomeSquareIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
      <path d="M12 8.2v7.6M8.2 12h7.6" />
    </svg>
  );
}

function BrowserMenuDotsIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5.5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="18.5" cy="12" r="1.8" />
    </svg>
  );
}

function SafariCompassIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <polygon points="15.4 8.6 13.4 13.4 8.6 15.4 10.6 10.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function DoneCheckCircleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.6 12.2 2.3 2.3 4.6-4.8" />
    </svg>
  );
}

export function MobileHandoffCodePanel({
  active,
  onToast,
}: {
  active: boolean;
  onToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}) {
  const { tr } = useI18n();
  const [code, setCode] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number>(0);
  const [remainingSec, setRemainingSec] = useState<number>(0);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!active) {
      setCode(null);
      setExpiresAt(0);
      setRemainingSec(0);
      setCopied(false);
    }
  }, [active]);

  useEffect(() => {
    if (!expiresAt) return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setRemainingSec(left);
      if (left <= 0) {
        setCode(null);
        setExpiresAt(0);
        setCopied(false);
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  const copyText = useCallback(async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through to manual fallback
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }, []);

  const handleGenerate = async () => {
    if (generating) return;
    setGenerating(true);
    try {
      const res = await cloudBridge.createHandoffCode();
      setCode(res.code);
      setExpiresAt(res.expiresAt);
      setRemainingSec(res.expiresInSeconds);
      const didCopy = await copyText(res.code);
      setCopied(didCopy);
      onToast?.(
        didCopy
          ? tr("已生成并复制 60 秒同步口令", "60s sync code copied")
          : tr("已生成 60 秒同步口令，请轻点复制", "60s sync code generated"),
        "ok",
      );
    } catch (err) {
      onToast?.(
        err instanceof Error ? err.message : tr("生成口令失败，请稍后重试", "Failed to generate sync code"),
        "error",
      );
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyAgain = async () => {
    if (!code) return;
    const ok = await copyText(code);
    setCopied(ok);
    onToast?.(
      ok ? tr("同步口令已复制", "Sync code copied") : tr("请长按上方口令手动复制", "Long-press the code to copy"),
      ok ? "ok" : "info",
    );
  };

  return (
    <div className="m-handoff-panel">
      <div className="m-handoff-head">
        <strong>{tr("60 秒免验证同步口令", "60s One-Time Sync Code")}</strong>
        {code && remainingSec > 0 && (
          <span className="m-pill is-info">{tr("{n}s 后失效", "{n}s left", { n: remainingSec })}</span>
        )}
      </div>
      <p className="m-handoff-desc">
        {tr(
          "因为 iPhone 桌面应用与浏览器数据隔离，可先生成一次性口令；打开桌面 Keyline 后切到「60 秒口令快登」粘贴即可免收验证码直接进入。",
          "iOS Home Screen apps use isolated storage. Generate a one-time code, open Keyline from your Home Screen, and paste it under “60s Sync Code”.",
        )}
      </p>

      {code ? (
        <div className="m-handoff-code-box">
          <div className="m-handoff-code-value" aria-label={tr("一次性同步口令", "One-time sync code")}>
            {code}
          </div>
          <div className="m-handoff-code-actions">
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              onClick={() => { void handleCopyAgain(); }}
            >
              {copied ? tr("已复制口令", "Copied") : tr("复制口令", "Copy Code")}
            </button>
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              disabled={generating}
              onClick={() => { void handleGenerate(); }}
            >
              {generating ? <span className="m-spinner is-sm" /> : tr("重新生成", "Regenerate")}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="m-btn m-btn-primary m-btn-sm m-btn-block"
          disabled={generating}
          onClick={() => { void handleGenerate(); }}
        >
          {generating
            ? <span className="m-spinner is-sm" />
            : tr("生成并复制 60 秒同步口令", "Generate & Copy 60s Sync Code")}
        </button>
      )}
    </div>
  );
}

export function MobileInstallSheet({
  guide,
  onToast,
}: {
  guide: MobilePwaInstallGuideState;
  onToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}) {
  const { tr } = useI18n();

  const steps: Array<{ icon: ReactNode; title: string; desc: string }> = (() => {
    if (guide.env === "in_app_browser") {
      return [
        {
          icon: <BrowserMenuDotsIcon />,
          title: tr("点击右上角「···」菜单", "Tap the top-right “···” menu"),
          desc: tr("当前处于应用内置浏览器，暂不支持直接添加到桌面。", "In-app browsers cannot install home screen apps directly."),
        },
        {
          icon: <SafariCompassIcon />,
          title: tr("选择「在默认浏览器 / Safari 中打开」", "Choose “Open in Safari / Default Browser”"),
          desc: tr("切换到系统浏览器后即可添加到手机桌面。", "Switch to your system browser to unlock full-screen install."),
        },
        {
          icon: <AddHomeSquareIcon />,
          title: tr("选择「添加到主屏幕」后用口令快登", "Add to Home Screen & paste sync code"),
          desc: tr("打开桌面上的 Keyline 图标，切到「60 秒口令快登」粘贴即可免验证进入。", "Open Keyline from your Home Screen and paste your 60s sync code."),
        },
      ];
    }

    if (guide.env === "ios_safari") {
      return [
        {
          icon: <IosShareIcon />,
          title: tr("轻点底部工具栏「分享」按钮", "Tap the Share button in Safari’s toolbar"),
          desc: tr("在 Safari 屏幕底部中间位置找到方框向上箭头图标。", "Look for the square-with-arrow icon at the bottom of Safari."),
        },
        {
          icon: <AddHomeSquareIcon />,
          title: tr("向下滑动并轻点「添加到主屏幕」", "Scroll down and tap “Add to Home Screen”"),
          desc: tr("轻点右上角「添加」，桌面上会生成 Keyline 独立应用图标。", "Tap Add to create the standalone Keyline app on your Home Screen."),
        },
        {
          icon: <DoneCheckCircleIcon />,
          title: tr("打开桌面 Keyline，粘贴同步口令进入", "Open Keyline & paste your sync code"),
          desc: tr("在登录页切到「60 秒口令快登」点「一键粘贴」，无需再收邮箱验证码。", "Switch to “60s Sync Code” on the sign-in screen and tap Paste."),
        },
      ];
    }

    if (guide.env === "ios_other") {
      return [
        {
          icon: <IosShareIcon />,
          title: tr("轻点地址栏右侧「分享」按钮", "Tap the Share button beside the address bar"),
          desc: tr("若当前浏览器未提供该入口，建议先在 Safari 中打开本页。", "If unavailable in this browser, open this link in Safari first."),
        },
        {
          icon: <AddHomeSquareIcon />,
          title: tr("选择「添加到主屏幕」并粘贴口令进入", "Add to Home Screen & paste sync code"),
          desc: tr("打开桌面上的 Keyline 图标，在「60 秒口令快登」粘贴刚复制的口令即可。", "Open Keyline from your Home Screen and paste your 60s sync code."),
        },
      ];
    }

    return [
      {
        icon: <BrowserMenuDotsIcon />,
        title: tr("点击浏览器右上角菜单按钮", "Open your browser’s menu"),
        desc: tr("在 Chrome / Edge 等浏览器右上角找到「⋮」或「···」菜单。", "Tap the ⋮ or ··· button in your browser toolbar."),
      },
      {
        icon: <AddHomeSquareIcon />,
        title: tr("选择「安装应用」或「添加到主屏幕」", "Tap “Install App” or “Add to Home Screen”"),
        desc: tr("确认后将在手机桌面创建 Keyline 图标，支持全屏无地址栏运行。", "Confirm to add Keyline to your Home Screen as a full-screen app."),
      },
    ];
  })();

  return (
    <MobileBottomSheet
      open={guide.sheetOpen}
      title={tr("添加到桌面并同步登录", "Add to Home Screen & Sync")}
      tall
      onClose={guide.closeGuide}
      footer={
        guide.canNativeInstall ? (
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-block"
            onClick={() => { void guide.triggerNativeInstall(); }}
          >
            {tr("立即安装到桌面", "Install Now")}
          </button>
        ) : (
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-block"
            onClick={guide.closeGuide}
          >
            {tr("我知道了", "Got It")}
          </button>
        )
      }
    >
      <div className="m-install-hero">
        <KeylineAppMark size={44} />
        <div className="m-install-hero-copy">
          <strong>{tr("Keyline 云工作台", "Keyline Cloud")}</strong>
          <span>{tr("独立全屏运行 · 实时审批与 AI 伙伴随手触达", "Full-screen mobile workspace · Realtime approvals & AI Partners")}</span>
        </div>
      </div>

      {!guide.canNativeInstall && (
        <MobileHandoffCodePanel active={guide.sheetOpen} onToast={onToast} />
      )}

      <ol className="m-install-steps">
        {steps.map((step, idx) => (
          <li key={step.title} className="m-install-step">
            <span className="m-install-step-icon" aria-hidden="true">
              {step.icon}
            </span>
            <div className="m-install-step-body">
              <div className="m-install-step-title">
                <span className="m-install-step-num">{idx + 1}.</span>
                <span>{step.title}</span>
              </div>
              <p className="m-install-step-desc">{step.desc}</p>
            </div>
          </li>
        ))}
      </ol>
    </MobileBottomSheet>
  );
}

export function MobileHandoffSheet({
  open,
  onClose,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  onToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}) {
  const { tr } = useI18n();
  return (
    <MobileBottomSheet
      open={open}
      title={tr("同步登录到新设备", "Sync Login to Another Device")}
      onClose={onClose}
      footer={
        <button
          type="button"
          className="m-btn m-btn-secondary m-btn-block"
          onClick={onClose}
        >
          {tr("关闭", "Close")}
        </button>
      }
    >
      <MobileHandoffCodePanel active={open} onToast={onToast} />
    </MobileBottomSheet>
  );
}
