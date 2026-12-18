import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  type TouchEvent,
} from "react";
import { createPortal } from "react-dom";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";
import { stripAgentDirectives } from "../../../packages/agent/text-sanitize.ts";
import { useI18n } from "../../shared/i18n.ts";
import type { BridgeWsStatus } from "../cloud-bridge.ts";
import {
  pickAvatarTint,
  sanitizeExternalHref,
  type MobileRootTab,
} from "./mobile-helpers.ts";

/* ============================================================================
   Crisp Mobile SVG Icons (20–24px SF-Symbol inspired)
   ============================================================================ */

export function TasksTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="23" height="23" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="3.5"
        y="4"
        width="17"
        height="16"
        rx="4"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? "0.14" : "0"}
        stroke="currentColor"
        strokeWidth="1.9"
      />
      <path
        d="M8 9.5l1.6 1.6L12.5 8.2M14.5 9.8h2.5M8 14.8l1.6 1.6 2.9-2.9M14.5 15h2.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function PartnersTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="23" height="23" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4.5 11.5c0-4.14 3.36-7 7.5-7s7.5 2.86 7.5 7-3.36 7-7.5 7c-1.17 0-2.28-.23-3.27-.65L5 19.2l1.02-3.04A6.6 6.6 0 0 1 4.5 11.5Z"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? "0.14" : "0"}
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <circle cx="9.2" cy="11.5" r="1.15" fill="currentColor" />
      <circle cx="12" cy="11.5" r="1.15" fill="currentColor" />
      <circle cx="14.8" cy="11.5" r="1.15" fill="currentColor" />
    </svg>
  );
}

export function ApprovalsTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="23" height="23" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3.2 5 6.2v5.4c0 4.5 3.05 8.15 7 9.2 3.95-1.05 7-4.7 7-9.2V6.2L12 3.2Z"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? "0.14" : "0"}
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <path
        d="M9 12.1 11.1 14.2 15.4 9.8"
        stroke="currentColor"
        strokeWidth="1.95"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function MeTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="23" height="23" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle
        cx="12"
        cy="8.3"
        r="3.7"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? "0.14" : "0"}
        stroke="currentColor"
        strokeWidth="1.9"
      />
      <path
        d="M5 19.2c.85-3.2 3.65-5 7-5s6.15 1.8 7 5"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function BackChevronIcon() {
  return (
    <svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M15 5.5 8.5 12 15 18.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ChevronRightIcon() {
  return (
    <svg className="m-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M9.5 6.5 15 12l-5.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function PlusIcon() {
  return (
    <svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
    </svg>
  );
}

export function SearchIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="11" cy="11" r="6.8" stroke="currentColor" strokeWidth="2" />
      <path d="m16.2 16.2 4 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      style={spinning ? { animation: "m-spin 700ms linear infinite" } : undefined}
    >
      <path
        d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9M19.5 4.5V9H15"
        stroke="currentColor"
        strokeWidth="1.95"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function MoreIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="5.5" cy="12" r="1.75" fill="currentColor" />
      <circle cx="12" cy="12" r="1.75" fill="currentColor" />
      <circle cx="18.5" cy="12" r="1.75" fill="currentColor" />
    </svg>
  );
}

export function SendArrowIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 19V5.5M6.5 11 12 5.5 17.5 11" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function StopSquareIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="3" />
    </svg>
  );
}

export function PaperclipIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M21 11.4 12.1 20.3a5.25 5.25 0 0 1-7.42-7.42l9.2-9.2a3.5 3.5 0 0 1 4.95 4.95l-9.2 9.2a1.75 1.75 0 1 1-2.47-2.48l8.15-8.15"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CheckIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="m5.5 12.5 4.3 4.3L18.8 7.8" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ComputerIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="11.5" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
      <path d="M2 19h20" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

export function FileIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M7 3.5h6.5L18.5 8.5v12H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
      <path d="M13 3.5V9h5.5" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

export function ChevronDownIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="m6.5 9.5 5.5 5.5 5.5-5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* ============================================================================
   Navigation Bar & Bottom Tab Bar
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
  tasksBadge,
  partnersLive,
  partnersApprovalBadge,
  approvalsBadge,
  meAlertDot,
}: {
  activeTab: MobileRootTab;
  onSelectTab: (tab: MobileRootTab) => void;
  tasksBadge: number;
  partnersLive: boolean;
  partnersApprovalBadge: number;
  approvalsBadge: number;
  meAlertDot: boolean;
}) {
  const { tr } = useI18n();
  const items: Array<{
    id: MobileRootTab;
    label: string;
    icon: (active: boolean) => ReactNode;
    badge?: number;
    badgeTone?: "danger" | "warn";
    dot?: "live" | "warn";
  }> = [
    {
      id: "tasks",
      label: tr("任务", "Tasks"),
      icon: (a) => <TasksTabIcon active={a} />,
      badge: tasksBadge > 0 ? tasksBadge : undefined,
      badgeTone: "warn",
    },
    {
      id: "partners",
      label: tr("伙伴", "Partners"),
      icon: (a) => <PartnersTabIcon active={a} />,
      badge: partnersApprovalBadge > 0 ? partnersApprovalBadge : undefined,
      badgeTone: "warn",
      dot: partnersApprovalBadge === 0 && partnersLive ? "live" : undefined,
    },
    {
      id: "approvals",
      label: tr("审批", "Approvals"),
      icon: (a) => <ApprovalsTabIcon active={a} />,
      badge: approvalsBadge > 0 ? approvalsBadge : undefined,
      badgeTone: "danger",
    },
    {
      id: "me",
      label: tr("我的", "Me"),
      icon: (a) => <MeTabIcon active={a} />,
      dot: meAlertDot ? "warn" : undefined,
    },
  ];

  return (
    <nav className="m-tabbar" aria-label={tr("主导航", "Main Navigation")}>
      {items.map((item) => {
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
                <span className={`m-tab-badge${item.badgeTone === "warn" ? " is-warn" : ""}`}>
                  {item.badge > 99 ? "99+" : item.badge}
                </span>
              )}
              {item.badge === undefined && item.dot && (
                <span className={`m-tab-dot${item.dot === "warn" ? " is-warn" : ""}`} />
              )}
            </span>
            <span className="m-tab-label">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

/* ============================================================================
   Avatar
   ============================================================================ */

export function MobileAvatar({
  name,
  emoji,
  color,
  size = "md",
  statusDot,
}: {
  name: string;
  emoji?: string;
  color?: string;
  size?: "sm" | "md" | "lg";
  statusDot?: "online" | "busy" | "warn" | null;
}) {
  const tint = useMemo(() => pickAvatarTint(name || "K", color), [name, color]);
  const glyph = (emoji || "").trim() || (name || "K").trim().slice(0, 1).toUpperCase();
  return (
    <span
      className={`m-avatar is-${size}`}
      style={{
        background: `linear-gradient(145deg, ${tint}, color-mix(in srgb, ${tint} 76%, #000000))`,
      }}
      aria-hidden="true"
    >
      <span>{glyph}</span>
      {statusDot && (
        <span
          className={`m-avatar-dot${
            statusDot === "busy" ? " is-busy" : statusDot === "warn" ? " is-warn" : ""
          }`}
        />
      )}
    </span>
  );
}

/* ============================================================================
   Connection Banner & Floating Toast
   ============================================================================ */

export function MobileConnectionBanner({
  wsStatus,
  onlineWorkstationCount,
  onReconnect,
}: {
  wsStatus: BridgeWsStatus;
  onlineWorkstationCount: number;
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

  if (wsStatus === "connected" && onlineWorkstationCount === 0) {
    return (
      <div className="m-conn-banner is-info" role="status">
        <div className="m-conn-banner-text">
          <span className="m-live-dot is-off" />
          <span>
            {tr(
              "当前无在线电脑 · 新任务将入队待上线自动执行",
              "No desktop online · New tasks queue until a computer comes online",
            )}
          </span>
        </div>
      </div>
    );
  }

  return null;
}

export function MobileToastHost({
  toast,
  onDismiss,
}: {
  toast: { id: number; text: string; tone: "info" | "ok" | "error" } | null;
  onDismiss: () => void;
}) {
  if (!toast) return null;
  return (
    <div className="m-toast-wrap" role={toast.tone === "error" ? "alert" : "status"}>
      <div
        className={`m-toast${toast.tone === "error" ? " is-error" : toast.tone === "ok" ? " is-ok" : ""}`}
        onClick={onDismiss}
      >
        <span>{toast.text}</span>
      </div>
    </div>
  );
}

/* ============================================================================
   Bottom Sheet (iOS Action Sheet / Modal Sheet with Swipe-Down Gesture)
   ============================================================================ */

export function MobileBottomSheet({
  open,
  title,
  tall,
  onClose,
  footer,
  children,
}: {
  open: boolean;
  title?: string;
  tall?: boolean;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { tr } = useI18n();
  const [dragY, setDragY] = useState(0);
  const startYRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    setDragY(0);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const handleTouchStart = (ev: TouchEvent<HTMLDivElement>) => {
    startYRef.current = ev.touches[0]?.clientY ?? null;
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
        className={`m-sheet${tall ? " is-tall" : ""}`}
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
        {title && (
          <div className="m-sheet-head">
            <h2 className="m-sheet-title">{title}</h2>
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
    </div>,
    document.body,
  );
}

/* ============================================================================
   Lightweight Mobile Markdown Renderer
   ============================================================================ */

const MOBILE_REMARK_PLUGINS: NonNullable<ComponentProps<typeof Markdown>["remarkPlugins"]> = [
  [remarkGfm, { singleTilde: false }],
];

function MobileCodeCard({ language, code }: { language: string; code: string }) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(code).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      }).catch(() => {});
    }
  };

  return (
    <div className="m-md-code-card">
      <div className="m-md-code-head">
        <span>{language || "code"}</span>
        <button type="button" className="m-md-code-copy" onClick={handleCopy}>
          {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

const MOBILE_MD_COMPONENTS: Components = {
  a: ({ href, children, ...rest }) => {
    const safeHref = href ? sanitizeExternalHref(href) : null;
    if (!safeHref) return <span>{children}</span>;
    return (
      <a {...rest} href={safeHref} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  pre: ({ node, children, ...props }) => {
    const codeNode = node?.children.length === 1 ? node.children[0] : undefined;
    if (codeNode?.type === "element" && codeNode.tagName === "code") {
      const cls = codeNode.properties?.className;
      const rawLang = Array.isArray(cls)
        ? String(cls[0] ?? "").replace(/^language-/, "")
        : "";
      const text = codeNode.children
        .map((part) => (part.type === "text" ? part.value : ""))
        .join("")
        .replace(/\n$/, "");
      return <MobileCodeCard language={rawLang} code={text} />;
    }
    return <pre {...props}>{children}</pre>;
  },
  table: ({ children, ...props }) => (
    <div className="m-md-table-wrap">
      <table {...props}>{children}</table>
    </div>
  ),
};

export const MobileMarkdown = memo(function MobileMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const cleaned = useMemo(() => {
    const stripped = stripAgentDirectives(text || "");
    return streaming ? remend(stripped) : stripped;
  }, [text, streaming]);

  if (!cleaned.trim()) return null;

  return (
    <div className="m-md">
      <Markdown remarkPlugins={MOBILE_REMARK_PLUGINS} components={MOBILE_MD_COMPONENTS}>
        {cleaned}
      </Markdown>
    </div>
  );
});

/* ============================================================================
   Mobile Sticky Composer (WeChat / iOS Messages Ergonomics)
   ============================================================================ */

export interface MobileUploadedAttachment {
  cloudAttachmentId: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export function MobileComposer({
  placeholder,
  disabled,
  running,
  hintText,
  onSend,
  onStop,
  onUploadFiles,
}: {
  placeholder: string;
  disabled?: boolean;
  running?: boolean;
  hintText?: string;
  onSend: (text: string, attachments: MobileUploadedAttachment[]) => Promise<void> | void;
  onStop?: () => void;
  onUploadFiles: (files: FileList) => Promise<MobileUploadedAttachment[]>;
}) {
  const { tr } = useI18n();
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<MobileUploadedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(120, Math.max(24, el.scrollHeight))}px`;
  }, []);

  useEffect(() => {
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
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const canSend = !disabled && !uploading && !sending && (text.trim().length > 0 || attachments.length > 0);

  const handleSubmit = async (ev?: FormEvent) => {
    ev?.preventDefault();
    if (!canSend) return;
    const payloadText = text.trim() || tr("[附件]", "[Attachment]");
    const payloadAtts = [...attachments];
    setSending(true);
    try {
      await onSend(payloadText, payloadAtts);
      setText("");
      setAttachments([]);
      if (textareaRef.current) {
        textareaRef.current.style.height = "24px";
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <form className="m-composer-dock" onSubmit={(e) => { void handleSubmit(e); }}>
      {hintText && (
        <div className="m-composer-hint">
          <span>{hintText}</span>
          {running && onStop && (
            <button
              type="button"
              className="m-conn-banner-btn"
              onClick={onStop}
            >
              {tr("停止", "Stop")}
            </button>
          )}
        </div>
      )}

      {attachments.length > 0 && (
        <div className="m-composer-files">
          {attachments.map((att) => (
            <span key={att.cloudAttachmentId} className="m-composer-att-chip">
              <span>📎 {att.name}</span>
              <button
                type="button"
                className="m-composer-att-remove"
                aria-label={tr("移除 {name}", "Remove {name}", { name: att.name })}
                onClick={() => setAttachments((prev) => prev.filter((a) => a.cloudAttachmentId !== att.cloudAttachmentId))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="m-composer-row">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => { void handleFileChange(e); }}
        />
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
            onChange={(e) => setText(e.target.value)}
          />
        </div>

        {running && !text.trim() && attachments.length === 0 && onStop ? (
          <button
            type="button"
            className="m-composer-send-btn is-stop"
            aria-label={tr("停止生成", "Stop")}
            onClick={onStop}
          >
            <StopSquareIcon />
          </button>
        ) : (
          <button
            type="submit"
            className="m-composer-send-btn"
            aria-label={tr("发送", "Send")}
            disabled={!canSend}
          >
            {sending ? <span className="m-spinner is-sm" /> : <SendArrowIcon />}
          </button>
        )}
      </div>
    </form>
  );
}
