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
  sanitizeExternalHref,
  type MobileRootTab,
} from "./mobile-helpers.ts";

/* ============================================================================
   Keyline Desktop-Consistent Geometric Icons (Mirrors NavIcon in workspace)
   ============================================================================ */

export function TasksTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={active ? "1.9" : "1.65"} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.2" y="3.2" width="13.6" height="13.6" rx="3.2" />
      <path d="M6.8 10.1 9 12.3l4.4-4.6" />
    </svg>
  );
}

export function PartnersTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={active ? "1.9" : "1.65"} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="5.2" r="2.3" />
      <circle cx="4.8" cy="14.2" r="2" />
      <circle cx="15.2" cy="14.2" r="2" />
      <path d="M10 7.5v2.6m0 0H4.8v2.1m5.2-2.1h5.2v2.1" />
    </svg>
  );
}

export function ApprovalsTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={active ? "1.9" : "1.65"} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 2.7 4.2 5.2v4.6c0 3.7 2.5 6.8 5.8 7.7 3.3-.9 5.8-4 5.8-7.7V5.2L10 2.7Z" />
      <path d="M7.4 10.1 9.2 11.9 12.8 8.2" />
    </svg>
  );
}

export function MeTabIcon({ active }: { active?: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={active ? "1.9" : "1.65"} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="6.8" r="3.1" />
      <path d="M4.2 16.4c.7-2.7 3-4.2 5.8-4.2s5.1 1.5 5.8 4.2" />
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

export function PlusIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" aria-hidden="true">
      <path d="M10 4.2v11.6M4.2 10h11.6" />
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
    badgeTone?: "danger" | "warn" | "ink";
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
                <span
                  className={`m-tab-badge${
                    item.badgeTone === "warn" ? " is-warn" : item.badgeTone === "danger" ? " is-danger" : ""
                  }`}
                >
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
   Monochrome User Account Monogram (Mirrors Desktop SidebarAccountDock)
   ============================================================================ */

export function MobileUserAvatar({ name }: { name: string }) {
  const glyph = (name || "K").trim().slice(0, 1).toUpperCase();
  return (
    <span className="m-user-avatar" aria-hidden="true">
      {glyph}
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
   Bottom Sheet (Crisp Opaque Paper Sheet with Swipe-Down Dismiss)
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
   Lightweight Desktop-Consistent Markdown Renderer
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
   Desktop-Style Mobile Composer (Keyline Rounded Composer Box)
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
            <button type="button" className="m-conn-banner-btn" onClick={onStop}>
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

      <div className="m-composer-box">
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
