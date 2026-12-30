import {
  createContext,
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useImperativeHandle,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  type Ref,
  type TouchEvent,
} from "react";
import { useMobileDraft, type DraftSlot } from "./mobile-draft.ts";
import { createPortal } from "react-dom";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";
import {
  detectUnfencedCodeBlock,
  formatCode,
  getCodeLanguageLabel,
  normalizeCodeLanguage,
  shouldAutoFormatCode,
} from "../../../packages/agent/code-syntax.ts";
import { stripAgentDirectives } from "../../../packages/agent/text-sanitize.ts";
import { A2UIErrorBoundary } from "../../a2ui/A2UIErrorBoundary";
import { agentInternalLink } from "../../panels/agent-links.ts";
import { isUnclosedFence, richFenceKind } from "../../panels/agent-markdown-fence.ts";
import { pendingInlineBlockLabel } from "../../panels/agent-markdown-pending.ts";
import { splitMarkdownDisclosures } from "../../panels/markdown-disclosure.ts";
import { MobileCardWorkspace } from "./mobile-card-context.ts";
import { renderHighlightedCode } from "../../shared/code-highlight.tsx";
import { applyPrefillFocusToComposer, mergePrefillIntoDraft, type ComposerPrefillOutcome } from "../../shared/composer-prefill.ts";
import { getClipboardFiles } from "../../shared/clipboard-files.ts";
import { useNotice } from "../../shared/FloatingNotice";
import { useI18n } from "../../shared/i18n.ts";
import { UserMofliAvatar } from "../../shared/UserMofliAvatar.tsx";
import { classifyRuntimeAnomaly } from "../../shared/runtime-recovery.ts";
import {
  getThemeRuntimeSnapshot,
  setMetaThemeColorOverride,
  subscribeThemeRuntime,
} from "../../shared/theme-runtime.ts";
import type { ConnectorPlatform } from "../../../packages/agent/protocol.ts";
import { provider } from "../../plugins/provider-ui.ts";
import type { ExternalOriginScopeKind } from "../../shared/external-message-origin.ts";
import type { BridgeWsStatus, CloudTranscriptionRequest, CloudTranscriptionResult } from "../cloud-bridge.ts";
import { useMobileCloudVoice } from "./useMobileCloudVoice.ts";
import {
  MobileVoiceHoldOverlay,
  MobileVoiceStatusBar,
  MobileVoiceTriggerButton,
  type HoldVoiceGestureZone,
} from "./MobileVoiceControl.tsx";
import {
  computeMobileSheetStatusBarColor,
  sanitizeExternalHref,
  type MobileRootTab,
} from "./mobile-helpers.ts";

/* ============================================================================
   Mobile Tab Bar Icons — Native iOS Outline (Gray) -> Solid Filled (Theme Accent)
   ============================================================================ */

export function TasksTabIcon({ active }: { active?: boolean }) {
  if (active) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="5" fill="currentColor" />
        <path
          d="m8.4 12.2 2.4 2.4 4.8-5.1"
          stroke="var(--m-canvas)"
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
      <path d="m8.4 12.2 2.4 2.4 4.8-5.1" />
    </svg>
  );
}

export function PartnersTabIcon({ active }: { active?: boolean }) {
  if (active) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 9.2v3.1m0 0H7.4a1.5 1.5 0 0 0-1.5 1.5v1.1m6.1-2.6h4.6a1.5 1.5 0 0 1 1.5 1.5v1.1"
          stroke="currentColor"
          strokeWidth="2.05"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="6.1" r="3.25" fill="currentColor" />
        <circle cx="5.9" cy="17.4" r="2.85" fill="currentColor" />
        <circle cx="18.1" cy="17.4" r="2.85" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="6.2" r="2.75" />
      <circle cx="5.9" cy="17.3" r="2.35" />
      <circle cx="18.1" cy="17.3" r="2.35" />
      <path d="M12 9v3.2m0 0H7.4a1.5 1.5 0 0 0-1.5 1.5V15m6.1-2.8h4.6a1.5 1.5 0 0 1 1.5 1.5V15" />
    </svg>
  );
}

export function InboxTabIcon({ active }: { active?: boolean }) {
  if (active) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M4.6 5.2A2.4 2.4 0 0 1 7 2.8h10a2.4 2.4 0 0 1 2.4 2.4v13.6a2.4 2.4 0 0 1-2.4 2.4H7a2.4 2.4 0 0 1-2.4-2.4V5.2Z"
          fill="currentColor"
        />
        <path
          d="M4.6 13.6h4.2l1.4 2.1h3.6l1.4-2.1h4.2"
          stroke="var(--m-canvas)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="3.5" width="16" height="17" rx="3" />
      <path d="M4 13.5h4.4l1.5 2.2h4.2l1.5-2.2H20" />
    </svg>
  );
}

export function DevicesTabIcon({ active }: { active?: boolean }) {
  if (active) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="3" y="4" width="18" height="12.6" rx="2.8" fill="currentColor" />
        <path d="M8.5 19.6h7" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
        <path d="M12 16.4v3.2" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.4" y="4.4" width="17.2" height="11.8" rx="2.4" />
      <path d="M8.5 19.6h7M12 16.2v3.4" />
    </svg>
  );
}

export function ApprovalsTabIcon({ active }: { active?: boolean }) {
  if (active) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M12 2.8 4.6 6v5.4c0 4.6 3.1 8.5 7.4 9.8 4.3-1.3 7.4-5.2 7.4-9.8V6L12 2.8Z" fill="currentColor" />
        <path
          d="m8.8 12.1 2.1 2.1 4.4-4.5"
          stroke="var(--m-canvas)"
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3.2 5 6.2v5.2c0 4.4 3 8.1 7 9.4 4-1.3 7-5 7-9.4V6.2L12 3.2Z" />
      <path d="m8.8 12.1 2.1 2.1 4.4-4.5" />
    </svg>
  );
}

export function MeTabIcon({ active }: { active?: boolean }) {
  if (active) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="7.9" r="4" fill="currentColor" />
        <path d="M4.6 19.7c.6-3.8 3.6-6 7.4-6s6.8 2.2 7.4 6a.95.95 0 0 1-.95 1.1H5.55a.95.95 0 0 1-.95-1.1Z" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 19.6c.8-3.4 3.5-5.2 7-5.2s6.2 1.8 7 5.2" />
    </svg>
  );
}

export function BackChevronIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12.5 4.5 7 10l5.5 5.5" />
    </svg>
  );
}

export function ChevronRightIcon() {
  return (
    <svg className="m-chevron" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.5 5 12.5 10 7.5 15" />
    </svg>
  );
}

export function PlusIcon({ circled = false }: { circled?: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" aria-hidden="true">
      {circled && <circle cx="10" cy="10" r="8.4" />}
      <path d={circled ? "M10 5.8v8.4M5.8 10h8.4" : "M10 4.2v11.6M4.2 10h11.6"} />
    </svg>
  );
}

export function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <circle cx="9.1" cy="9.1" r="5.6" />
      <path d="m13.4 13.4 3.4 3.4" />
    </svg>
  );
}

export function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={spinning ? { animation: "m-spin 700ms linear infinite" } : undefined}
    >
      <path d="M16.2 10A6.2 6.2 0 1 1 14.4 5.6L16.2 7.4M16.2 3.8v3.6h-3.6" />
    </svg>
  );
}

export function MoreIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <circle cx="4.5" cy="10" r="1.4" />
      <circle cx="10" cy="10" r="1.4" />
      <circle cx="15.5" cy="10" r="1.4" />
    </svg>
  );
}

export function SendArrowIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 15.5V4.8M5.5 9.2 10 4.8l4.5 4.4" />
    </svg>
  );
}

export function StopSquareIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="10" height="10" rx="2.4" />
    </svg>
  );
}

export function PaperclipIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17.2 9.4 9.8 16.8a4.2 4.2 0 0 1-5.94-5.94l7.4-7.4a2.8 2.8 0 0 1 3.96 3.96l-7.4 7.4a1.4 1.4 0 1 1-1.98-1.98l6.6-6.6" />
    </svg>
  );
}

export function MicIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="7.2" y="2.8" width="5.6" height="9.4" rx="2.8" />
      <path d="M4.6 9.8a5.4 5.4 0 0 0 10.8 0M10 15.2v2.4M7.4 17.6h5.2" />
    </svg>
  );
}

export function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4.8 10.4 3.5 3.5 7-7.2" />
    </svg>
  );
}

export function ComputerIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.8" y="3.8" width="14.4" height="9.8" rx="2" />
      <path d="M2 16.2h16" />
    </svg>
  );
}

export function FileIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.8 3h5.4l4 4v10H5.8a1.2 1.2 0 0 1-1.2-1.2V4.2A1.2 1.2 0 0 1 5.8 3Z" />
      <path d="M11 3v4.2h4.2" />
    </svg>
  );
}

export function ChevronDownIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5.5 7.8 4.5 4.5 4.5-4.5" />
    </svg>
  );
}

export function VerifyShieldIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 2.6 4.2 5.1v4.4c0 3.7 2.5 6.8 5.8 7.9 3.3-1.1 5.8-4.2 5.8-7.9V5.1L10 2.6Z" />
      <path d="m7.4 10.1 1.8 1.8 3.6-3.7" />
    </svg>
  );
}

export function ExternalMessagesIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 5.4A2.4 2.4 0 0 1 5.9 3h8.2a2.4 2.4 0 0 1 2.4 2.4v6.2a2.4 2.4 0 0 1-2.4 2.4H8.6l-3.7 2.8v-2.8H5.9a2.4 2.4 0 0 1-2.4-2.4V5.4Z" />
      <path d="M7.2 7.6h5.6M7.2 10.4h3.6" />
    </svg>
  );
}

export function ExternalPlatformIcon({
  platformKey,
  scopeKind,
  platformLabel,
  size = 28,
  iconUrl,
}: {
  platformKey: ConnectorPlatform | "external";
  scopeKind: ExternalOriginScopeKind;
  platformLabel?: string;
  size?: number;
  iconUrl?: string;
}) {
  const registeredLogo = platformKey !== "external" ? provider(platformKey)?.iconDataUrl : undefined;
  const logoSrc = iconUrl || registeredLogo;
  if (logoSrc) {
    return (
      <img
        src={logoSrc}
        alt=""
        width={size}
        height={size}
        className="m-ext-platform-logo"
        draggable={false}
        aria-hidden="true"
      />
    );
  }

  const normalizedKey = String(platformKey || "external")
    .replace(/^ext:/, "")
    .replace(/^keyline-(?:connector-|provider-)?/, "")
    .toLowerCase();
  const iconSize = Math.max(13, Math.round(size * 0.56));

  let inner: ReactNode;
  if (normalizedKey === "feishu" || normalizedKey === "lark") {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
        <path d="M4.2 3.4 15.8 7.8c.5.2.5.9 0 1.1l-4.2 1.7 3.8 5.2c.3.4 0 1-.5.9l-5.9-1.2-3.2 1.9c-.4.2-1-.1-.9-.6l.7-4.8-2.2-7.8c-.1-.5.3-.9.8-.8Z" />
      </svg>
    );
  } else if (normalizedKey === "wechat") {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8.4 4.2c-3.1 0-5.4 2-5.4 4.5 0 1.3.7 2.5 1.8 3.3l-.5 1.9 2-.9c.7.2 1.4.3 2.1.3 3.1 0 5.4-2 5.4-4.6 0-2.5-2.3-4.5-5.4-4.5Z" />
        <path d="M13.5 9.1c2.1.3 3.6 1.7 3.6 3.5 0 1-.5 1.9-1.4 2.6l.4 1.5-1.6-.7c-.6.2-1.2.2-1.8.2-1.8 0-3.3-.8-4.1-2" />
      </svg>
    );
  } else if (normalizedKey === "wecom") {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="3.8" width="14" height="10.4" rx="3" />
        <path d="m7.2 14.2-2.6 2.4v-2.4" />
        <path d="M6.8 9h6.4M10 6.6v4.8" />
      </svg>
    );
  } else if (normalizedKey === "dingtalk") {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
        <path d="M15.4 4.6c-2.6.2-6.1-.8-9.2-1.8-.6-.2-1.1.4-.9 1 .6 1.7 1.8 3.2 3.3 4.1-1.1.2-2.2.1-3.2-.1-.5-.1-.9.4-.7.9.8 1.9 2.7 3.2 4.9 3.4l-1.5 4.2c-.2.5.4.9.8.6l6.7-5.6c.4-.3.2-1-.3-1h-2.1l2.8-4.6c.3-.5-.1-1.1-.6-1.1Z" />
      </svg>
    );
  } else if (platformKey !== "external" && (platformLabel || normalizedKey)) {
    const glyph = (platformLabel || normalizedKey).trim().slice(0, 1).toUpperCase();
    inner = <span className="m-ext-platform-glyph">{glyph}</span>;
  } else if (scopeKind === "group") {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="6" cy="5.5" r="2.2" />
        <path d="M2.2 13c.4-2.1 1.9-3.3 3.8-3.3s3.4 1.2 3.8 3.3" />
        <circle cx="11.2" cy="6.2" r="1.7" />
        <path d="M10.8 10c1.4.2 2.5 1.1 2.9 2.7" />
      </svg>
    );
  } else if (scopeKind === "forum") {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6.2 2.8 4.8 13.2M11.2 2.8 9.8 13.2M3 6.2h10.2M2.4 10h10.2" />
      </svg>
    );
  } else if (scopeKind === "relay") {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 8h9.5M8.8 4.8 12 8l-3.2 3.2" />
      </svg>
    );
  } else {
    inner = (
      <svg width={iconSize} height={iconSize} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 4.2a1.7 1.7 0 0 1 1.7-1.7h6.6A1.7 1.7 0 0 1 13 4.2v4.9a1.7 1.7 0 0 1-1.7 1.7H7.2L4.2 13.3v-2.5H4.7A1.7 1.7 0 0 1 3 9.1V4.2Z" />
      </svg>
    );
  }

  return (
    <span
      className="m-ext-platform-icon"
      data-platform={normalizedKey}
      data-scope={scopeKind}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {inner}
    </span>
  );
}

/* ============================================================================
   Navigation Bar & Bottom Tab Bar (100% Solid Opaque Keyline Surfaces)
   ============================================================================ */

export function MobileNavBar({
  left,
  title,
  subtitle,
  right,
}: {
  left?: ReactNode;
  title: string;
  subtitle?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <header className="m-navbar">
      <div className="m-navbar-left">{left}</div>
      <div className="m-navbar-center">
        <h1 className="m-navbar-title">{title}</h1>
        {subtitle && <div className="m-navbar-subtitle">{subtitle}</div>}
      </div>
      <div className="m-navbar-right">{right}</div>
    </header>
  );
}

export function MobileTabBar({
  activeTab,
  onSelectTab,
  onCreateTask,
  canCreateTask = true,
  tasksBadge,
  tasksUrgent = false,
  meAlertDot,
}: {
  activeTab: MobileRootTab;
  onSelectTab: (tab: MobileRootTab) => void;
  onCreateTask?: () => void;
  canCreateTask?: boolean;
  tasksBadge: number;
  tasksUrgent?: boolean;
  meAlertDot: boolean;
}) {
  const { tr } = useI18n();
  const renderTab = (item: {
    id: MobileRootTab;
    label: string;
    icon: (active: boolean) => ReactNode;
    badge?: number;
    badgeTone?: "danger" | "warn" | "ink";
    dot?: "live" | "warn";
  }) => {
    const active = activeTab === item.id;
    return (
      <button
        key={item.id}
        type="button"
        className={`m-tab-btn${active ? " is-active" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={() => onSelectTab(item.id)}
      >
        <span className="m-tab-icon-wrap">
          {item.icon(active)}
          {item.badge !== undefined && (
            <span
              className={`m-tab-badge${
                item.badgeTone === "warn" ? " is-warn" : item.badgeTone === "danger" ? " is-danger" : ""
              }`}
            >
              {item.badge > 99 ? "99+" : item.badge}
            </span>
          )}
          {item.badge === undefined && item.dot && (
            <span className={`m-tab-dot${item.dot === "warn" ? " is-warn" : item.dot === "live" ? " is-live" : ""}`} />
          )}
        </span>
        <span className="m-tab-label">{item.label}</span>
      </button>
    );
  };

  return (
    <nav className="m-tabbar" aria-label={tr("主导航", "Main Navigation")}>
      <div className="m-tabbar-dock">
        <div className="m-tabbar-pill">
          {renderTab({
            id: "tasks",
            label: tr("任务", "Tasks"),
            icon: (a) => <TasksTabIcon active={a} />,
            badge: tasksBadge > 0 ? tasksBadge : undefined,
            badgeTone: tasksUrgent ? "danger" : "warn",
          })}
          <button
            type="button"
            className="m-tab-create-btn"
            aria-label={tr("新建任务", "New task")}
            disabled={!canCreateTask || !onCreateTask}
            onClick={() => onCreateTask?.()}
          >
            <PlusIcon />
          </button>
          {renderTab({
            id: "me",
            label: tr("我的", "Me"),
            icon: (a) => <MeTabIcon active={a} />,
            dot: meAlertDot ? "warn" : undefined,
          })}
        </div>
      </div>
    </nav>
  );
}

/* ============================================================================
   Monochrome User Account Monogram (Mirrors Desktop SidebarAccountDock)
   ============================================================================ */

export function MobileUserAvatar({
  userId,
  name,
  email,
  avatarUrl,
}: {
  userId?: string;
  name: string;
  email?: string;
  avatarUrl?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);
  const showImg = Boolean(avatarUrl) && !failed;
  return (
    <span
      className="m-user-avatar"
      aria-hidden="true"
      style={showImg ? undefined : { background: "transparent", overflow: "visible" }}
    >
      {showImg ? (
        <img
          src={avatarUrl}
          alt=""
          style={{ width: "100%", height: "100%", objectFit: "cover", borderRadius: "999px", display: "block" }}
          onError={() => setFailed(true)}
        />
      ) : (
        <UserMofliAvatar userId={userId} displayName={name} email={email} size="md" />
      )}
    </span>
  );
}

/* ============================================================================
   Connection Banner
   ============================================================================ */

export function MobileConnectionBanner({
  wsStatus,
  onReconnect,
}: {
  wsStatus: BridgeWsStatus;
  onReconnect: () => void;
}) {
  const { tr } = useI18n();
  if (wsStatus === "reconnecting" || wsStatus === "disconnected") {
    return (
      <div className="m-conn-banner" role="status">
        <div className="m-conn-banner-text">
          <span className="m-live-dot is-warn" />
          <span>
            {wsStatus === "reconnecting"
              ? tr("云端实时通道重连中…", "Reconnecting to Keyline Cloud…")
              : tr("云端连接已断开，请检查网络", "Disconnected from Keyline Cloud")}
          </span>
        </div>
        <button type="button" className="m-conn-banner-btn" onClick={onReconnect}>
          {tr("重试", "Retry")}
        </button>
      </div>
    );
  }

  return null;
}

/* ============================================================================
   Bottom Sheet (Crisp Opaque Paper Sheet with Swipe-Down Dismiss & Status-Bar Scrim Sync)
   ============================================================================ */

const MOBILE_SHEET_THEME_TOKEN = Symbol("keyline-mobile-sheet-scrim");
const mobileSheetStack: symbol[] = [];
let activeMobileSheetCount = 0;
let unsubscribeSheetTheme: (() => void) | null = null;

function syncMobileSheetStatusBarScrim(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (activeMobileSheetCount <= 0) {
    setMetaThemeColorOverride(MOBILE_SHEET_THEME_TOKEN, null);
    delete root.dataset.mobileSheetOpen;
    root.style.removeProperty("--m-sheet-status-bg");
    return;
  }
  const snap = getThemeRuntimeSnapshot();
  const isDark = snap.resolvedAppearance === "dark";
  const dimmed = computeMobileSheetStatusBarColor(snap.compiled.metaThemeColor, isDark);
  root.dataset.mobileSheetOpen = "true";
  root.style.setProperty("--m-sheet-status-bg", dimmed);
  setMetaThemeColorOverride(MOBILE_SHEET_THEME_TOKEN, dimmed);
}

function acquireMobileSheetStatusBarScrim(): () => void {
  activeMobileSheetCount += 1;
  if (activeMobileSheetCount === 1) {
    unsubscribeSheetTheme = subscribeThemeRuntime(() => {
      syncMobileSheetStatusBarScrim();
    });
  }
  syncMobileSheetStatusBarScrim();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeMobileSheetCount = Math.max(0, activeMobileSheetCount - 1);
    if (activeMobileSheetCount === 0 && unsubscribeSheetTheme) {
      unsubscribeSheetTheme();
      unsubscribeSheetTheme = null;
    }
    syncMobileSheetStatusBarScrim();
  };
}

export function MobileBottomSheet({
  open,
  title,
  subtitle,
  tall,
  panelClassName,
  onClose,
  footer,
  children,
}: {
  open: boolean;
  title?: string;
  subtitle?: ReactNode;
  tall?: boolean;
  panelClassName?: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { tr } = useI18n();
  const [dragY, setDragY] = useState(0);
  const startYRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setDragY(0);
    const sheetToken = Symbol("keyline-mobile-sheet");
    mobileSheetStack.push(sheetToken);
    const releaseScrim = acquireMobileSheetStatusBarScrim();
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && mobileSheetStack[mobileSheetStack.length - 1] === sheetToken) {
        ev.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      const idx = mobileSheetStack.lastIndexOf(sheetToken);
      if (idx >= 0) mobileSheetStack.splice(idx, 1);
      releaseScrim();
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const handleTouchStart = (ev: TouchEvent<HTMLDivElement>) => {
    startYRef.current = ev.touches[0]?.clientY ?? null;
  };

  const handleHeadTouchStart = (ev: TouchEvent<HTMLDivElement>) => {
    const target = ev.target as HTMLElement | null;
    if (target?.closest?.(".m-sheet-close")) return;
    handleTouchStart(ev);
  };

  const handleTouchMove = (ev: TouchEvent<HTMLDivElement>) => {
    if (startYRef.current === null) return;
    const dy = (ev.touches[0]?.clientY ?? startYRef.current) - startYRef.current;
    if (dy > 0) setDragY(dy);
  };

  const handleTouchEnd = () => {
    if (dragY > 88) {
      onClose();
    }
    setDragY(0);
    startYRef.current = null;
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="m-sheet-portal" role="dialog" aria-modal="true" aria-label={title || tr("面板", "Sheet")}>
      <div className="m-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div
        className={`m-sheet${tall ? " is-tall" : ""}${panelClassName ? ` ${panelClassName}` : ""}`}
        style={dragY > 0 ? { transform: `translate3d(0, ${dragY}px, 0)`, transition: "none" } : undefined}
      >
        <div
          className="m-sheet-handle-zone"
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
        >
          <span className="m-sheet-handle" />
        </div>
        {(title || subtitle) && (
          <div
            className="m-sheet-head"
            onTouchStart={handleHeadTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
          >
            <div className="m-sheet-head-copy">
              {title && <h2 className="m-sheet-title">{title}</h2>}
              {subtitle && <div className="m-sheet-subtitle">{subtitle}</div>}
            </div>
            <button
              type="button"
              className="m-sheet-close"
              aria-label={tr("关闭", "Close")}
              onClick={onClose}
            >
              ×
            </button>
          </div>
        )}
        <div className="m-sheet-body">{children}</div>
        {footer && <div className="m-sheet-footer">{footer}</div>}
      </div>
      <div
        className="m-sheet-skirt"
        aria-hidden="true"
        style={dragY > 0 ? { transform: `translate3d(0, ${dragY}px, 0)`, transition: "none" } : undefined}
      />
    </div>,
    document.body,
  );
}

/* ============================================================================
   Lightweight Desktop-Consistent Markdown Renderer
   ============================================================================ */

const MOBILE_REMARK_PLUGINS: NonNullable<ComponentProps<typeof Markdown>["remarkPlugins"]> = [
  [remarkGfm, { singleTilde: false }],
];

function MobileCodeCard({ language, code, streaming = false }: { language?: string; code: string; streaming?: boolean }) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);

  const explicitLang = normalizeCodeLanguage(language);
  const inferredLang = useMemo(
    () => (explicitLang === "plain" && !streaming ? detectUnfencedCodeBlock(code)?.language : undefined),
    [explicitLang, streaming, code],
  );
  const effectiveRawLang = explicitLang !== "plain" ? language : inferredLang;
  const normalizedLang = normalizeCodeLanguage(effectiveRawLang);
  const langLabel = getCodeLanguageLabel(effectiveRawLang) || language || "code";

  const formattedCode = useMemo(
    () => (!streaming ? formatCode(code, effectiveRawLang) : null),
    [streaming, code, effectiveRawLang],
  );
  const defaultFormatted = useMemo(
    () => Boolean(!streaming && formattedCode && shouldAutoFormatCode(code, effectiveRawLang)),
    [streaming, formattedCode, code, effectiveRawLang],
  );
  const [formattedMode, setFormattedMode] = useState(defaultFormatted);

  useEffect(() => {
    setFormattedMode(defaultFormatted);
  }, [defaultFormatted, code, language]);

  const displayCode = formattedMode && formattedCode ? formattedCode : code;
  const highlighted = useMemo(
    () => (normalizedLang !== "plain" ? renderHighlightedCode(displayCode, normalizedLang) : displayCode),
    [displayCode, normalizedLang],
  );

  const handleCopy = () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(displayCode).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      }).catch(() => {});
    }
  };

  return (
    <div
      className="m-md-code-card"
      data-language={normalizedLang !== "plain" ? normalizedLang : undefined}
    >
      <div className="m-md-code-head">
        <span>{langLabel}</span>
        <div className="m-md-code-actions">
          {!streaming && formattedCode && (
            <button
              type="button"
              className="m-md-code-format"
              onClick={() => setFormattedMode((prev) => !prev)}
            >
              {formattedMode ? tr("原文", "Raw") : tr("格式化", "Format")}
            </button>
          )}
          <button type="button" className="m-md-code-copy" onClick={handleCopy}>
            {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
          </button>
        </div>
      </div>
      <pre>
        <code className={normalizedLang !== "plain" ? `language-${normalizedLang}` : undefined}>
          {highlighted}
        </code>
      </pre>
    </div>
  );
}

const MobileRichBlock = lazy(() => import("./MobileRichBlock.tsx"));
const NOOP_MOBILE_OPEN_LINK = () => {};
const MobileMarkdownContext = createContext<{
  lines?: string[];
  superseded: boolean;
  onOpenLink: (href: string) => void;
}>({
  superseded: true,
  onOpenLink: NOOP_MOBILE_OPEN_LINK,
});

function mobileMarkdownUrlTransform(url: string, key: string): string | undefined {
  if (key !== "href") return undefined;
  if (agentInternalLink(url)) return url;
  return sanitizeExternalHref(url) ?? undefined;
}

const MobileMarkdownAnchor: Components["a"] = ({ node: _node, href, children, ...rest }) => {
  const { onOpenLink } = useContext(MobileMarkdownContext);
  if (!href) return <span>{children}</span>;
  if (agentInternalLink(href)) {
    return (
      <a
        {...rest}
        href={href}
        className="m-md-internal-link"
        onClick={(ev) => {
          ev.preventDefault();
          onOpenLink(href);
        }}
      >
        {children}
      </a>
    );
  }
  const safeHref = sanitizeExternalHref(href);
  if (!safeHref) return <span>{children}</span>;
  return (
    <a {...rest} href={safeHref} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
};

const MobileMarkdownPre: Components["pre"] = ({ node, children, ...props }) => {
  const { lines, superseded } = useContext(MobileMarkdownContext);
  const code = node?.children.length === 1 ? node.children[0] : undefined;
  if (code?.type !== "element" || code.tagName !== "code") return <pre {...props}>{children}</pre>;
  const classes = code.properties.className;
  const language = Array.isArray(classes) ? String(classes[0] ?? "").replace(/^language-/, "") : "";
  const source = code.children.map(part => part.type === "text" ? part.value : "").join("").replace(/\n$/, "");
  const line = node?.position?.start.line;
  const unclosed = isUnclosedFence(lines, line, node?.position?.end.line);
  const fallback = <MobileCodeCard language={language} code={source} streaming={unclosed} />;
  const kind = richFenceKind(language);
  if (!kind) return fallback;

  const pending = (
    <p role="status">{pendingInlineBlockLabel(kind === "mermaid" || kind === "vega-lite" ? "visual" : kind, source)}</p>
  );
  if (unclosed && kind !== "a2ui") return pending;
  return (
    <A2UIErrorBoundary resetKey={source} contextLabel="MobileRichBlock" fallback={unclosed ? pending : fallback}>
      <Suspense fallback={pending}>
        <MobileRichBlock
          kind={kind}
          source={source}
          line={line}
          unclosed={unclosed}
          superseded={superseded}
          fallback={unclosed ? pending : fallback}
        />
      </Suspense>
    </A2UIErrorBoundary>
  );
};

const MOBILE_MD_COMPONENTS: Components = {
  a: MobileMarkdownAnchor,
  pre: MobileMarkdownPre,
  table: ({ node: _node, children, ...props }) => (
    <div className="m-md-table-wrap">
      <table {...props}>{children}</table>
    </div>
  ),
};

const MobileMarkdownChunk = memo(function MobileMarkdownChunk({
  text,
  streaming,
  superseded,
  onOpenLink,
}: {
  text: string;
  streaming: boolean;
  superseded: boolean;
  onOpenLink: (href: string) => void;
}) {
  const cleaned = useMemo(
    () => (streaming ? remend(text, { katex: false, linkMode: "text-only", singleTilde: false }) : text),
    [text, streaming],
  );
  const context = useMemo(() => ({
    lines: streaming ? text.split("\n") : undefined,
    superseded: superseded || streaming,
    onOpenLink,
  }), [text, streaming, superseded, onOpenLink]);

  if (!cleaned.trim()) return null;

  return (
    <MobileMarkdownContext.Provider value={context}>
      <Markdown
        skipHtml
        remarkPlugins={MOBILE_REMARK_PLUGINS}
        urlTransform={mobileMarkdownUrlTransform}
        components={MOBILE_MD_COMPONENTS}
      >
        {cleaned}
      </Markdown>
    </MobileMarkdownContext.Provider>
  );
});

const MobileMarkdownDisclosure = memo(function MobileMarkdownDisclosure({
  summary,
  body,
  defaultOpen,
  unclosed,
  streaming,
  superseded,
  onOpenLink,
}: {
  summary: string;
  body: string;
  defaultOpen: boolean;
  unclosed: boolean;
  streaming: boolean;
  superseded: boolean;
  onOpenLink: (href: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const isExpanded = open || (unclosed && streaming);
  const detectedCode = useMemo(
    () => (!(streaming && unclosed) ? detectUnfencedCodeBlock(body, summary) : null),
    [streaming, unclosed, body, summary],
  );

  return (
    <div className="m-md-disclosure" data-open={isExpanded ? "true" : undefined}>
      <button
        type="button"
        className="m-md-disclosure-trigger"
        aria-expanded={isExpanded}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="m-md-disclosure-chevron" aria-hidden="true">›</span>
        <span className="m-md-disclosure-title">{summary}</span>
      </button>
      {isExpanded && body && (
        <div className="m-md-disclosure-body">
          {detectedCode ? (
            <MobileCodeCard language={detectedCode.language} code={detectedCode.code} />
          ) : (
            <MobileMarkdown
              text={body}
              streaming={streaming && unclosed}
              superseded={superseded}
              onOpenLink={onOpenLink}
            />
          )}
        </div>
      )}
    </div>
  );
});

export const MobileMarkdown = memo(function MobileMarkdown({
  text,
  streaming = false,
  superseded = false,
  onOpenLink,
}: {
  text: string;
  streaming?: boolean;
  superseded?: boolean;
  onOpenLink?: (href: string) => void;
}) {
  const workspace = useContext(MobileCardWorkspace);
  const resolvedOpenLink = onOpenLink ?? workspace.onOpenLink;
  const stripped = useMemo(() => stripAgentDirectives(text || "", streaming), [text, streaming]);
  const disclosureSegments = useMemo(() => splitMarkdownDisclosures(stripped), [stripped]);

  if (!stripped.trim()) return null;

  return (
    <div className="m-md">
      {disclosureSegments ? (
        disclosureSegments.map((seg, index) => {
          const isLast = index === disclosureSegments.length - 1;
          if (seg.kind === "disclosure") {
            return (
              <MobileMarkdownDisclosure
                key={`disc-${index}-${seg.summary}`}
                summary={seg.summary}
                body={seg.body}
                defaultOpen={seg.defaultOpen}
                unclosed={seg.unclosed}
                streaming={streaming && isLast}
                superseded={superseded}
                onOpenLink={resolvedOpenLink}
              />
            );
          }
          return (
            <MobileMarkdownChunk
              key={`md-${index}`}
              text={seg.text}
              streaming={streaming && isLast}
              superseded={superseded}
              onOpenLink={resolvedOpenLink}
            />
          );
        })
      ) : (
        <MobileMarkdownChunk
          text={stripped}
          streaming={streaming}
          superseded={superseded}
          onOpenLink={resolvedOpenLink}
        />
      )}
    </div>
  );
});

/* ============================================================================
   Desktop-Style Mobile Composer (Keyline Rounded Composer Box)
   ============================================================================ */

export interface MobileUploadedAttachment {
  localFile?: Blob;
  stagedAttachmentId: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export function MobileComposer({
  draftSlot,
  prefillRef,
  placeholder,
  disabled,
  running,
  runningSendModeLabel,
  runningSendMode,
  onToggleRunningSendMode,
  hintText,
  topAccessory,
  onSend,
  onStop,
  onUploadFiles,
  onTranscribeAudio,
}: {
  draftSlot: DraftSlot;
  prefillRef?: Ref<(prompt: string) => ComposerPrefillOutcome | void>;
  placeholder: string;
  disabled?: boolean;
  running?: boolean;
  runningSendModeLabel?: string;
  runningSendMode?: "queue" | "insert";
  onToggleRunningSendMode?: () => void;
  hintText?: string;
  topAccessory?: ReactNode;
  onSend: (text: string, attachments: MobileUploadedAttachment[]) => Promise<void> | void;
  onStop?: () => void;
  onUploadFiles: (files: FileList | File[]) => Promise<MobileUploadedAttachment[]>;
  onTranscribeAudio?: (req: CloudTranscriptionRequest) => Promise<CloudTranscriptionResult>;
}) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const { draft: { text, attachments }, edit, setAttachments, clearSubmitted } = useMobileDraft(draftSlot);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [holdVoice, setHoldVoice] = useState<{ active: boolean; zone: HoldVoiceGestureZone }>({
    active: false,
    zone: "transcribe",
  });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef(text);
  const attachmentsRef = useRef(attachments);
  textRef.current = text;
  attachmentsRef.current = attachments;

  const submitPayload = useCallback(async (payloadText: string, payloadAtts: MobileUploadedAttachment[]) => {
    const clean = payloadText.trim() || (payloadAtts.length > 0 ? tr("[附件]", "[Attachment]") : "");
    if (!clean || disabled || uploading || sending) return;
    setSending(true);
    try {
      await onSend(clean, payloadAtts);
      clearSubmitted();
    } catch (err) {
      // Keep the draft and its attachments if the request did not reach the selected computer.
      showNotice(err instanceof Error ? err.message : tr("发送失败，请重试", "Failed to send message"), { tone: "error" });
    } finally {
      setSending(false);
    }
  }, [clearSubmitted, disabled, onSend, sending, showNotice, tr, uploading]);

  const voice = useMobileCloudVoice({
    getCurrentText: () => textRef.current,
    getSelectionRange: () => {
      const el = textareaRef.current;
      if (!el || document.activeElement !== el) return null;
      return { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length };
    },
    onTextChange: (nextText) => edit({ text: nextText }),
    transcribeAudio: onTranscribeAudio,
    onNotice: (message, tone) => showNotice(message, { tone: tone === "error" ? "error" : "info" }),
    onTranscribed: ({ mergedText, autoSend }) => {
      if (autoSend && !disabled && !uploading && !sending) {
        void submitPayload(mergedText, [...attachmentsRef.current]);
      }
    },
    disabled: Boolean(disabled || sending),
  });

  const lastPrefill = useRef<string | undefined>(undefined);
  useImperativeHandle(prefillRef, () => (prompt: string) => {
    if (disabled || sending) return;
    const merged = mergePrefillIntoDraft(text, prompt, lastPrefill.current);
    if (!merged) return;
    lastPrefill.current = merged.nextLastPrefilledText;
    edit({ text: merged.text });
    // iOS requires focus in the tap handler. Position the caret after React commits.
    textareaRef.current?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (textareaRef.current === document.activeElement) {
        applyPrefillFocusToComposer(textareaRef.current, merged.cursorOffset);
      }
    });
    return merged.mode;
  });

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(120, Math.max(24, el.scrollHeight))}px`;
  }, []);

  useLayoutEffect(() => {
    adjustHeight();
  }, [text, adjustHeight]);

  const handleFileChange = async (ev: ChangeEvent<HTMLInputElement>) => {
    const files = ev.target.files;
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const uploaded = await onUploadFiles(files);
      if (uploaded.length > 0) {
        setAttachments((prev) => [...prev, ...uploaded].slice(0, 6));
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : tr("上传附件失败", "Failed to upload attachment"), { tone: "error" });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const hasDraft = text.trim().length > 0 || attachments.length > 0;
  const canSend = !disabled && !uploading && !sending && !voice.isBusy && hasDraft;
  const canStop = running && onStop;

  const handleSubmit = async (ev?: FormEvent) => {
    ev?.preventDefault();
    if (!canSend) return;
    const payloadText = text.trim() || tr("[附件]", "[Attachment]");
    await submitPayload(payloadText, [...attachments]);
  };

  const canVoiceAutoSend = !disabled && !uploading && !sending;
  const showLockedVoiceBar = (voice.isRecording && !holdVoice.active) || voice.isTranscribing;

  return (
    <form className="m-composer-dock" onSubmit={(e) => { void handleSubmit(e); }}>
      <MobileVoiceHoldOverlay
        active={holdVoice.active}
        zone={holdVoice.zone}
        levels={voice.levels}
        formattedDuration={voice.formattedDuration}
        remainingSec={voice.remainingSec}
        isNearLimit={voice.isNearLimit}
        canAutoSend={canVoiceAutoSend}
      />
      {topAccessory}
      {hintText && <div className="m-composer-hint"><span>{hintText}</span></div>}

      {voice.hasRetryableAudio && (
        <div className="m-composer-voice-retry-banner">
          <MobileVoiceStatusBar voice={voice} canAutoSend={canVoiceAutoSend} />
        </div>
      )}

      {voice.isRecording && !holdVoice.active && text.trim().length > 0 && (
        <div className="m-composer-draft-peek" aria-label={tr("已有草稿", "Existing draft")}>
          <span className="m-composer-draft-peek-tag">{tr("草稿", "Draft")}</span>
          <span className="m-composer-draft-peek-text">{text.trim()}</span>
        </div>
      )}

      {attachments.length > 0 && (
        <div className="m-composer-files">
          {attachments.map((att) => (
            <span key={att.stagedAttachmentId} className="m-composer-att-chip">
              <span>📎 {att.name}</span>
              <button
                type="button"
                className="m-composer-att-remove"
                aria-label={tr("移除 {name}", "Remove {name}", { name: att.name })}
                onClick={() => setAttachments((prev) => prev.filter((a) => a.stagedAttachmentId !== att.stagedAttachmentId))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      <div className={`m-composer-box${voice.isRecording ? " is-recording" : ""}${voice.isTranscribing ? " is-transcribing" : ""}`}>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => { void handleFileChange(e); }}
        />

        {showLockedVoiceBar ? (
          <MobileVoiceStatusBar voice={voice} canAutoSend={canVoiceAutoSend} />
        ) : (
          <>
            <button
              type="button"
              className="m-composer-attach-btn"
              aria-label={tr("上传图片或文件", "Upload photos or files")}
              disabled={disabled || uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? <span className="m-spinner is-sm" /> : <PaperclipIcon />}
            </button>

            <div className="m-composer-input-wrap">
              <textarea
                ref={textareaRef}
                className="m-composer-textarea"
                rows={1}
                placeholder={placeholder}
                value={text}
                disabled={disabled}
                onChange={(e) => edit({ text: e.target.value })}
                onPaste={(e) => {
                  if (disabled || uploading) return;
                  const pastedFiles = getClipboardFiles(e.clipboardData);
                  if (!pastedFiles.length) return;
                  e.preventDefault();
                  setUploading(true);
                  void onUploadFiles(pastedFiles)
                    .then((uploaded) => {
                      if (uploaded.length > 0) {
                        setAttachments((prev) => [...prev, ...uploaded].slice(0, 6));
                      }
                    })
                    .catch((err) => {
                      showNotice(err instanceof Error ? err.message : tr("上传附件失败", "Failed to upload attachment"), { tone: "error" });
                    })
                    .finally(() => {
                      setUploading(false);
                    });
                }}
              />
            </div>

            {running && runningSendMode && onToggleRunningSendMode && (
              <button
                type="button"
                className={`m-composer-mode-pill${runningSendMode === "insert" ? " is-insert" : ""}`}
                data-send-mode={runningSendMode}
                aria-label={runningSendMode === "insert"
                  ? tr("当前为立即插入，点击切换为排队发送", "Sending immediately; tap to queue instead")
                  : tr("当前为排队发送，点击切换为立即插入", "Queuing after current turn; tap to insert immediately")}
                onClick={onToggleRunningSendMode}
              >
                <span>{runningSendModeLabel ?? (runningSendMode === "insert" ? tr("插入", "Insert") : tr("排队", "Queue"))}</span>
                <span className="m-composer-mode-caret" aria-hidden="true">▾</span>
              </button>
            )}

            <MobileVoiceTriggerButton
              voice={voice}
              disabled={disabled || sending}
              canAutoSend={canVoiceAutoSend}
              className="m-composer-voice-btn"
              onHoldStateChange={setHoldVoice}
            />

            {canStop && (
              <button
                type="button"
                className="m-composer-send-btn is-stop"
                aria-label={tr("停止生成", "Stop")}
                onClick={onStop}
              >
                <StopSquareIcon />
              </button>
            )}
            {(!canStop || hasDraft) && (
              <button
                type="submit"
                className="m-composer-send-btn"
                aria-label={tr("发送", "Send")}
                disabled={!canSend}
              >
                {sending ? <span className="m-spinner is-sm" /> : <SendArrowIcon />}
              </button>
            )}
          </>
        )}
      </div>
    </form>
  );
}

/* ============================================================================
   Shared Mobile Run Recovery / Terminal Status Card
   ============================================================================ */

export function MobileRecoveryCard({
  status,
  error,
  busy = false,
  canRetry = false,
  onRetry,
  availableProviders = [],
  currentProviderId,
  onRetryWithProvider,
}: {
  status: "failed" | "interrupted" | "stopped";
  error?: string | null;
  busy?: boolean;
  canRetry?: boolean;
  onRetry?: () => Promise<void> | void;
  availableProviders?: ReadonlyArray<{ id: string; name?: string; available?: boolean }>;
  currentProviderId?: string;
  onRetryWithProvider?: (providerId: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [retrying, setRetrying] = useState(false);
  const [engineSheetOpen, setEngineSheetOpen] = useState(false);

  const handleRetry = () => {
    if (!onRetry || busy || retrying) return;
    setRetrying(true);
    void Promise.resolve(onRetry()).finally(() => setRetrying(false));
  };

  const alternateProviders = availableProviders.filter(
    (p) => p.available !== false && p.id && p.id !== currentProviderId,
  );
  const canSwitchEngine = Boolean(canRetry && onRetryWithProvider && alternateProviders.length > 0);

  const handleSwitchProvider = (providerId: string) => {
    if (!onRetryWithProvider || busy || retrying) return;
    setEngineSheetOpen(false);
    setRetrying(true);
    void Promise.resolve(onRetryWithProvider(providerId)).finally(() => setRetrying(false));
  };

  if (status === "stopped") {
    return (
      <div className="m-recovery-card is-muted" role="status">
        <div className="m-recovery-head">
          <span className="m-pill is-muted">{tr("已停止", "Stopped")}</span>
          <span className="m-recovery-desc">
            {error?.trim() || tr("已停止本轮回复，可继续补充或重试。", "Stopped this reply. You can add instructions or retry.")}
          </span>
        </div>
        {canRetry && onRetry && (
          <div className="m-recovery-actions">
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              disabled={busy || retrying}
              onClick={handleRetry}
            >
              {retrying ? tr("重试中…", "Retrying…") : tr("重试", "Retry")}
            </button>
          </div>
        )}
      </div>
    );
  }

  const info = classifyRuntimeAnomaly(status, error);
  return (
    <section
      className="m-recovery-card"
      data-tone={info.severity}
      aria-label={info.title}
    >
      <div className="m-recovery-head">
        <span className={`m-pill ${info.severity === "error" ? "is-danger" : "is-warn"}`}>
          {info.pillLabel}
        </span>
        <strong className="m-recovery-title">{info.title}</strong>
      </div>
      <p className="m-recovery-desc">{info.description}</p>
      {info.technicalDetail && (
        <details className="m-recovery-details">
          <summary>{tr("查看技术详情", "View technical details")}</summary>
          <pre>{info.technicalDetail}</pre>
        </details>
      )}
      {canRetry && onRetry && (
        <div className="m-recovery-actions">
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-sm"
            disabled={busy || retrying}
            onClick={handleRetry}
          >
            {retrying ? tr("恢复中…", "Resuming…") : info.primaryLabel}
          </button>
          {canSwitchEngine && (
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              disabled={busy || retrying}
              aria-haspopup="dialog"
              onClick={() => setEngineSheetOpen(true)}
            >
              {tr("换引擎重试", "Switch Engine")}
            </button>
          )}
        </div>
      )}
      {canSwitchEngine && (
        <MobileBottomSheet
          open={engineSheetOpen}
          title={tr("选择引擎重试", "Retry With Another Engine")}
          subtitle={tr("保留已有上下文，切到其他可用引擎继续执行", "Keep context and retry on another available engine")}
          onClose={() => setEngineSheetOpen(false)}
        >
          <div className="m-sheet-actions">
            {alternateProviders.map((prov) => (
              <button
                key={prov.id}
                type="button"
                className="m-sheet-action-btn"
                disabled={busy || retrying}
                onClick={() => handleSwitchProvider(prov.id)}
              >
                <span>{prov.name?.trim() || prov.id}</span>
                <ChevronRightIcon />
              </button>
            ))}
          </div>
        </MobileBottomSheet>
      )}
    </section>
  );
}
