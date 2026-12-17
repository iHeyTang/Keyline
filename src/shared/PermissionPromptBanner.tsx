import { useEffect, useState } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "./i18n";
import {
  fetchSystemPermissions,
  openSystemPermissionSettings,
  PERMISSION_PROMPT_META,
  type SystemPermissionKind,
} from "./system-permissions";
import "./permission-prompt.css";

export function PermissionGlyph({ kind, size = 14 }: { kind: SystemPermissionKind; size?: number }) {
  switch (kind) {
    case "microphone":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="5.8" y="2.2" width="4.4" height="7.2" rx="2.2" />
          <path d="M3.5 7.8a4.5 4.5 0 0 0 9 0M8 12.3v1.8M5.8 14.1h4.4" />
        </svg>
      );
    case "speech_recognition":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="M3 6.5v3M5.5 4.3v7.4M8 2.6v10.8M10.5 4.8v6.4M13 6.5v3" />
        </svg>
      );
    case "screen_recording":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.2" y="3" width="11.6" height="8.6" rx="2" />
          <path d="M5.6 13.6h4.8" />
          <circle cx="8" cy="7.3" r="1.7" />
        </svg>
      );
    case "accessibility":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="3.6" r="1.25" />
          <path d="M3.4 6.2h9.2M8 6.2v3.3m0 0-2.1 4m2.1-4 2.1 4" />
        </svg>
      );
    case "input_monitoring":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="3.8" width="12" height="8.4" rx="2" />
          <path d="M4.6 6.8h.1m2.1 0h.1m2.1 0h.1m2.1 0h.1M5.4 9.5h5.2" />
        </svg>
      );
    case "notifications":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.3a3.6 3.6 0 0 0-3.6 3.6v2.2c0 .7-.3 1.4-.9 1.9l-.6.5h10.2l-.6-.5c-.6-.5-.9-1.2-.9-1.9V5.9A3.6 3.6 0 0 0 8 2.3Z" />
          <path d="M6.6 12.6a1.5 1.5 0 0 0 2.8 0" />
        </svg>
      );
  }
}

export function PermissionPromptBanner({
  kind,
  variant = "card",
  title,
  subtitle,
  onDismiss,
  onGranted,
  className = "",
}: {
  kind: SystemPermissionKind;
  variant?: "card" | "compact";
  title?: string;
  subtitle?: string;
  onDismiss?: () => void;
  onGranted?: () => void;
  className?: string;
}) {
  const { tr } = useI18n();
  const [opening, setOpening] = useState(false);
  const meta = PERMISSION_PROMPT_META[kind];

  // Auto-dismiss as soon as the user enables the permission in System Settings and returns
  useEffect(() => {
    let active = true;
    const check = () => {
      void fetchSystemPermissions()
        .then((snap) => {
          if (!active || !snap) return;
          const item = snap.items.find((entry) => entry.kind === kind);
          if (item?.status === "granted") {
            onGranted?.();
            onDismiss?.();
          }
        })
        .catch(() => {});
    };
    window.addEventListener("focus", check);
    return () => {
      active = false;
      window.removeEventListener("focus", check);
    };
  }, [kind, onDismiss, onGranted]);

  async function handleOpenSettings() {
    if (opening) return;
    setOpening(true);
    try {
      await openSystemPermissionSettings(kind);
    } finally {
      setOpening(false);
    }
  }

  if (variant === "compact") {
    return (
      <div className={`kl-perm-banner kl-perm-banner-compact ${className}`.trim()} role="alert">
        <span className="kl-perm-icon-sm" aria-hidden="true">
          <PermissionGlyph kind={kind} size={12.5} />
        </span>
        <span className="kl-perm-compact-text" title={subtitle || meta.settingsPath}>
          {title || meta.shortTitle}
        </span>
        <button
          type="button"
          className="kl-perm-compact-cta"
          disabled={opening}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { void handleOpenSettings(); }}
        >
          <span>{opening ? tr("打开中…", "Opening…") : tr("前往设置", "Open Settings")}</span>
          <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5.5 4.5h6v6M11.5 4.5l-7 7" />
          </svg>
        </button>
        {onDismiss && (
          <Tooltip content={tr("关闭提示", "Dismiss")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="kl-perm-dismiss"
              aria-label={tr("关闭提示", "Dismiss")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onDismiss}
            >
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
              </svg>
            </button>
          )} />
        )}
      </div>
    );
  }

  return (
    <div className={`kl-perm-banner ${className}`.trim()} role="alert">
      <span className="kl-perm-icon" aria-hidden="true">
        <PermissionGlyph kind={kind} size={14} />
      </span>
      <div className="kl-perm-copy">
        <div className="kl-perm-title">{title || meta.title}</div>
        <div className="kl-perm-sub">{subtitle || meta.subtitle}</div>
      </div>
      <div className="kl-perm-actions">
        <button
          type="button"
          className="kl-perm-cta"
          disabled={opening}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { void handleOpenSettings(); }}
        >
          <span>{opening ? tr("正在打开…", "Opening…") : tr("前往设置", "Open Settings")}</span>
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5.5 4.5h6v6M11.5 4.5l-7 7" />
          </svg>
        </button>
        {onDismiss && (
          <Tooltip content={tr("关闭提示", "Dismiss")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="kl-perm-dismiss"
              aria-label={tr("关闭提示", "Dismiss")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onDismiss}
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
              </svg>
            </button>
          )} />
        )}
      </div>
    </div>
  );
}
