import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useI18n } from "../../shared/i18n.ts";
import {
  detectMobileInstallEnvironment,
  dismissMobileInstallBanner,
  isMobileInstallBannerDismissed,
  type MobileInstallEnvironment,
} from "./mobile-helpers.ts";
import { MobileBottomSheet } from "./MobilePrimitives.tsx";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface MobilePwaInstallGuideState {
  env: MobileInstallEnvironment;
  isStandalone: boolean;
  showBanner: boolean;
  canNativeInstall: boolean;
  sheetOpen: boolean;
  openGuide: () => void;
  closeGuide: () => void;
  dismissBanner: () => void;
  triggerNativeInstall: () => Promise<boolean>;
}

export function useMobilePwaInstallGuide(): MobilePwaInstallGuideState {
  const [env, setEnv] = useState<MobileInstallEnvironment>(() => detectMobileInstallEnvironment());
  const [dismissed, setDismissed] = useState<boolean>(() => isMobileInstallBannerDismissed());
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

  const dismissBanner = useCallback(() => {
    dismissMobileInstallBanner();
    setDismissed(true);
  }, []);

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
    showBanner: !isStandalone && !dismissed,
    canNativeInstall: deferredPrompt !== null,
    sheetOpen,
    openGuide,
    closeGuide,
    dismissBanner,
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

export function MobileInstallBanner({
  guide,
}: {
  guide: MobilePwaInstallGuideState;
}) {
  const { tr } = useI18n();
  if (!guide.showBanner) return null;

  const isInApp = guide.env === "in_app_browser";

  return (
    <div className="m-install-banner" role="region" aria-label={tr("添加到手机桌面", "Add to Home Screen")}>
      <KeylineAppMark size={30} />
      <div className="m-install-banner-copy">
        <div className="m-install-banner-title">
          {tr("添加到手机桌面", "Add Keyline to Home Screen")}
        </div>
        <div className="m-install-banner-sub">
          {isInApp
            ? tr("建议先在系统浏览器中打开再添加到桌面", "Open in Safari/browser first to install")
            : tr("全屏独立启动 · 像原生 App 一样顺滑", "Launch full-screen with a native app feel")}
        </div>
      </div>
      <div className="m-install-banner-actions">
        <button
          type="button"
          className="m-install-banner-cta"
          onClick={() => {
            if (guide.canNativeInstall) {
              void guide.triggerNativeInstall();
            } else {
              guide.openGuide();
            }
          }}
        >
          {guide.canNativeInstall ? tr("安装", "Install") : tr("去添加", "Guide")}
        </button>
        <button
          type="button"
          className="m-install-banner-close"
          aria-label={tr("暂不提示", "Dismiss")}
          onClick={guide.dismissBanner}
        >
          ×
        </button>
      </div>
    </div>
  );
}

export function MobileInstallSheet({
  guide,
}: {
  guide: MobilePwaInstallGuideState;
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
          desc: tr("切换到系统浏览器后即可保留登录态继续操作。", "Switch to your system browser to unlock full-screen install."),
        },
        {
          icon: <AddHomeSquareIcon />,
          title: tr("选择「添加到主屏幕」", "Tap “Add to Home Screen”"),
          desc: tr("添加后即可从手机桌面图标一键全屏启动 Keyline。", "Launch Keyline full-screen straight from your Home Screen."),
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
          desc: tr("在操作菜单中找到带「+」号的添加到主屏幕选项。", "Select “Add to Home Screen” in the share sheet."),
        },
        {
          icon: <DoneCheckCircleIcon />,
          title: tr("轻点右上角「添加」完成安装", "Tap “Add” in the top-right corner"),
          desc: tr("回到手机桌面点击 Keyline 图标，即可无地址栏全屏使用。", "Open Keyline from your Home Screen for a full-screen experience."),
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
          title: tr("选择「添加到主屏幕」", "Choose “Add to Home Screen”"),
          desc: tr("确认名称后轻点「添加」，即可在桌面生成独立应用图标。", "Confirm and tap Add to create a standalone Home Screen app."),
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
      title={tr("添加到手机桌面", "Add to Home Screen")}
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
