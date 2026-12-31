import { extractTableBytes } from "../shared/tool-table-import.ts";
import { fileDropExtensions, readTextDrop, type TextDropFile } from "../shared/tool-file-batch.ts";
import { invoke } from "@tauri-apps/api/core";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { PauseCircleGlyph } from "../shared/MatterStatusGlyph";
import {
  Button,
  CapsuleSelect,
  Menu,
  Popover,
  SegmentedCapsule,
  Switch,
  TextField,
  Tooltip,
  type MenuGroup,
} from "../../packages/ui/index.js";
import {
  A2UI_DIFF_AUTO_UNIFIED_MAX_WIDTH,
  classifyInlineA2UIAction,
  coerceA2UIBadge,
  coerceA2UIText,
  isSafeA2UIHref,
  normalizeA2UICalloutTone,
  normalizeA2UIKeyValueLayout,
  normalizeA2UITone,
  resolveA2UIChildren,
  resolveA2UIValue,
  resolveActionContext,
  resolveBoundPath,
  resolveDiffViewPresentation,
  resolveEffectiveKeyValueLayout,
  resolveKeyValueListPresentation,
  setDataAtPath,
  type A2UIActionSpec,
  type A2UIComponent,
  type A2UIDiffViewMode,
  type A2UIIconName,
  type A2UIInlineActionKind,
  type A2UIKeyValueItem,
  type A2UIKeyValueListValueStyle,
  type A2UIListItem,
  type A2UIMenuItem,
  type A2UIOption,
  type A2UISurfaceState,
  type A2UITableCellAction,
  type A2UITableColumn,
  type A2UITimelineItem,
  type A2UITone,
  type A2UIToolEmbedSpec,
  type A2UIUserAction,
  type A2UIValue,
} from "../../packages/agent/a2ui.ts";
import {
  detectUnfencedCodeBlock,
  formatCode,
  getCodeLanguageLabel,
  normalizeCodeLanguage,
  shouldAutoFormatCode,
} from "../../packages/agent/code-syntax.ts";
import { computeTextDiff } from "../../packages/agent/text-diff.ts";
import { AgentChartTooltip, type ChartHover } from "../panels/AgentChartTooltip";
import { normalizeChartHeight, visualKind } from "../panels/agent-visual-source";
import { browserLinkHref } from "../panels/browser-links";
import { splitMarkdownDisclosures } from "../panels/markdown-disclosure";
import { renderHighlightedCode } from "../shared/code-highlight";
import { useI18n } from "../shared/i18n";
import "../../packages/ui/checkbox.css";
import "../../packages/ui/menu.css";
import "../../packages/ui/popover.css";
import "../../packages/ui/tooltip.css";
import "../panels/agent-visual.css";
import "./a2ui.css";

export interface A2UIActionTooltipSpec {
  heading: string;
  preview?: string;
  tone?: "prefill" | "send" | "link" | "copy" | "close" | "wait" | "new_task" | "muted";
}

export interface A2UIResolvedActionState {
  disabled?: boolean;
  title?: string;
  tooltip?: A2UIActionTooltipSpec;
  labelOverride?: string;
  actionKind?: A2UIInlineActionKind;
  href?: string;
}

export interface KeylineA2UIRendererProps {
  rememberDrop?: (file: File) => string | undefined;
  pickHistory?: (accept: (files: File[]) => Promise<void>, limit?:number, extensions?:string[], bytes?:number) => void;
  surface: A2UISurfaceState;
  onDataChange: (nextDataModel: Record<string, unknown>) => void;
  onUserAction: (action: A2UIUserAction) => void;
  onOpenLink?: (href: string) => void;
  resolveActionState?: (
    spec: A2UIActionSpec,
    dataModel: Record<string, unknown>,
    scopePath?: string,
  ) => A2UIResolvedActionState | undefined;
  /** Optional host renderer for embedded A2UI Tool mini-windows (provided by chat hosts, omitted inside tool panels to prevent nesting). */
  renderToolEmbed?: (spec: A2UIToolEmbedSpec) => ReactNode;
  busy?: boolean;
  inline?: boolean;
  /** Read-only snapshot mode: keeps pure frontend inspection (table filter/sort/page, charts, collapsibles, JSON tree, diff, copy, external https links) active while disabling backend/mutating controls and keyline:// links. */
  readOnly?: boolean;
  selectChartPoints?: boolean;
}

function resolveA2UIText(
  spec: A2UIValue<unknown> | undefined,
  dataModel: Record<string, unknown>,
  scopePath?: string,
): string | undefined {
  return coerceA2UIText(resolveA2UIValue(spec, dataModel, scopePath));
}

function resolveA2UIActionBrowserHref(
  spec: A2UIActionSpec,
  dataModel: Record<string, unknown>,
  scopePath?: string,
  resolvedHref?: string,
  extraContext?: Record<string, unknown>,
): string | undefined {
  if (resolvedHref) {
    return browserLinkHref(isSafeA2UIHref(resolvedHref));
  }
  if (classifyInlineA2UIAction(spec.name) !== "link") return undefined;
  const ctx = {
    ...resolveActionContext(spec.context, dataModel, scopePath),
    ...(extraContext ?? {}),
  };
  return browserLinkHref(isSafeA2UIHref(ctx.href ?? ctx.url));
}

function resolveA2UIBadge(
  badgeSpec: A2UIValue<unknown> | undefined,
  toneSpec: A2UIValue<unknown> | undefined,
  dataModel: Record<string, unknown>,
  scopePath?: string,
): { label?: string; tone?: A2UITone } {
  return coerceA2UIBadge(
    resolveA2UIValue(badgeSpec, dataModel, scopePath),
    resolveA2UIValue(toneSpec, dataModel, scopePath),
  );
}

function renderActionKindGlyph(kind: A2UIInlineActionKind | "muted", size = 11.5): ReactNode {
  switch (kind) {
    case "link":
    case "overview":
      return (
        <svg className="a2ui-btn-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4.5 11.5 11.5 4.5M6.2 4.5h5.3v5.3" />
        </svg>
      );
    case "close":
      return (
        <svg className="a2ui-btn-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 8.4 6.6 11.5 12.7 4.9" />
        </svg>
      );
    case "wait":
      return <PauseCircleGlyph className="a2ui-btn-glyph" size={size} />;
    case "new_task":
      return (
        <svg className="a2ui-btn-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 2.7h3.8v3.8" />
          <path d="M13.3 2.7 7.8 8.2" />
          <path d="M12.6 9.3v2.5a1.5 1.5 0 0 1-1.5 1.5H4.2a1.5 1.5 0 0 1-1.5-1.5V4.9a1.5 1.5 0 0 1 1.5-1.5h2.5" />
        </svg>
      );
    case "prefill":
      return (
        <svg className="a2ui-btn-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8.8 2.8H4.2A1.7 1.7 0 0 0 2.5 4.5v7.3a1.7 1.7 0 0 0 1.7 1.7h7.3a1.7 1.7 0 0 0 1.7-1.7V7.2" />
          <path d="M11.7 2.4a1.35 1.35 0 0 1 1.9 1.9L8.0 9.9l-2.4.5.5-2.4 5.6-5.6Z" />
        </svg>
      );
    case "send":
      return (
        <svg className="a2ui-btn-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M13.6 2.4 7.2 8.8" />
          <path d="M13.6 2.4 9.5 13.6 7.2 8.8 2.4 6.5 13.6 2.4Z" />
        </svg>
      );
    case "copy":
      return (
        <svg className="a2ui-btn-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="5.5" y="5.5" width="7.8" height="7.8" rx="1.6" />
          <path d="M10.5 5.5V4.3A1.6 1.6 0 0 0 8.9 2.7H4.3A1.6 1.6 0 0 0 2.7 4.3v4.6a1.6 1.6 0 0 0 1.6 1.6h1.2" />
        </svg>
      );
    default:
      return null;
  }
}

function resolveButtonGlyph(kind: A2UIInlineActionKind, label: string, inline: boolean): ReactNode {
  if (kind === "link") {
    return label.includes("↗") ? null : renderActionKindGlyph("link", 11);
  }
  if (kind === "close") {
    return label.includes("✓") ? null : renderActionKindGlyph("close", 11);
  }
  if (kind === "wait") {
    return label.includes("⏸") ? null : renderActionKindGlyph("wait", 11);
  }
  if (kind === "new_task") {
    return label.includes("↗") ? null : renderActionKindGlyph("new_task", 11.5);
  }
  if (!inline) return null;
  if (kind === "prefill") {
    return label.includes("✎") ? null : renderActionKindGlyph("prefill", 11.5);
  }
  if (kind === "send") {
    return label.includes("↑") || label.includes("✈") ? null : renderActionKindGlyph("send", 11.5);
  }
  if (kind === "copy") {
    return renderActionKindGlyph("copy", 11.5);
  }
  return null;
}

function renderActionTooltipContent(spec: A2UIActionTooltipSpec): ReactNode {
  const tone = spec.tone ?? "muted";
  const glyph = renderActionKindGlyph(tone, 11);
  const isMonoPreview = tone === "link" || tone === "copy";
  return (
    <span className="a2ui-action-tooltip" data-tone={tone}>
      <span className="a2ui-action-tooltip-head">
        {glyph && <span className="a2ui-action-tooltip-glyph" aria-hidden="true">{glyph}</span>}
        <span className="a2ui-action-tooltip-heading">{spec.heading}</span>
      </span>
      {spec.preview && (
        <span className="a2ui-action-tooltip-preview" data-mono={isMonoPreview ? "true" : undefined}>
          {spec.preview}
        </span>
      )}
    </span>
  );
}

function renderGlyph(kind?: string, size = 15): ReactNode {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "1.45",
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (kind) {
    case "clipboard":
      return (
        <svg {...common}>
          <rect x="3.2" y="3" width="9.6" height="11" rx="2" />
          <path d="M5.8 3V2.4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1V3" />
          <path d="M5.8 7h4.4M5.8 10h3" />
        </svg>
      );
    case "json":
    case "code":
      return (
        <svg {...common}>
          <path d="M5.5 3.2c-1.2 0-1.6.6-1.6 1.6v1.6c0 .8-.4 1.3-1.1 1.6.7.3 1.1.8 1.1 1.6v1.6c0 1 .4 1.6 1.6 1.6" />
          <path d="M10.5 3.2c1.2 0 1.6.6 1.6 1.6v1.6c0 .8.4 1.3 1.1 1.6-.7.3-1.1.8-1.1 1.6v1.6c0 1-.4 1.6-1.6 1.6" />
        </svg>
      );
    case "qr":
      return (
        <svg {...common}>
          <rect x="2.3" y="2.3" width="4.2" height="4.2" rx="0.8" />
          <rect x="9.5" y="2.3" width="4.2" height="4.2" rx="0.8" />
          <rect x="2.3" y="9.5" width="4.2" height="4.2" rx="0.8" />
          <path d="M9.6 9.6h1.6v1.6H9.6zM12.4 12.4h1.3v1.3h-1.3zM12.4 9.6h1.3M9.6 12.6h1.5" />
        </svg>
      );
    case "diff":
      return (
        <svg {...common}>
          <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" />
          <path d="M8 2.5v11M4.4 6.5h1.8M5.3 5.6v1.8M9.8 9.5h2" />
        </svg>
      );
    case "image":
      return (
        <svg {...common}>
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
          <circle cx="5.8" cy="6.2" r="1.1" />
          <path d="M3.2 11.4 6.4 8.5l2.3 2 1.8-1.6 2.3 2.5" />
        </svg>
      );
    case "search":
      return (
        <svg {...common} width={Math.min(size, 14)} height={Math.min(size, 14)}>
          <circle cx="7.2" cy="7.2" r="4.5" />
          <path d="m10.8 10.8 2.8 2.8" />
        </svg>
      );
    case "file":
      return (
        <svg {...common}>
          <path d="M4 2.3h5.1L12.5 5.7v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.3a1 1 0 0 1 1-1Z" />
          <path d="M9 2.4v3.4h3.4" />
        </svg>
      );
    case "folder":
      return (
        <svg {...common}>
          <path d="M2.2 4.4a1.3 1.3 0 0 1 1.3-1.3h2.8l1.3 1.5h4.9a1.3 1.3 0 0 1 1.3 1.3v5.8a1.3 1.3 0 0 1-1.3 1.3H3.5a1.3 1.3 0 0 1-1.3-1.3V4.4Z" />
        </svg>
      );
    case "note":
      return (
        <svg {...common}>
          <rect x="2.6" y="2.4" width="10.8" height="11.2" rx="1.8" />
          <path d="M5.2 5.8h5.6M5.2 8.4h5.6M5.2 11h3.4" />
        </svg>
      );
    case "link":
      return (
        <svg {...common}>
          <path d="M6.7 9.3 9.3 6.7" />
          <path d="M8.5 10.9 7.2 12.2a2.4 2.4 0 0 1-3.4-3.4l1.3-1.3" />
          <path d="M7.5 5.1 8.8 3.8a2.4 2.4 0 0 1 3.4 3.4l-1.3 1.3" />
        </svg>
      );
    case "spark":
      return (
        <svg {...common}>
          <path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6 8 2.2Z" />
        </svg>
      );
    case "tool":
      return (
        <svg {...common}>
          <path d="M10.4 2.8a3.1 3.1 0 0 0-3.8 4.2L3 10.6a1.4 1.4 0 0 0 2 2l3.6-3.6a3.1 3.1 0 0 0 4.2-3.8l-1.7 1.7-1.6-1.6 1.7-1.7a3.2 3.2 0 0 0-.8-.8Z" />
        </svg>
      );
    case "check":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.7" />
          <path d="M5.4 8.2 7.2 10l3.5-3.8" />
        </svg>
      );
    case "alert":
      return (
        <svg {...common}>
          <path d="M8 2.5 13.8 13H2.2L8 2.5Z" />
          <path d="M8 6.4v3.2M8 11.4h.01" />
        </svg>
      );
    case "info":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.7" />
          <path d="M8 7.2v3.6M8 5.2h.01" />
        </svg>
      );
    case "clock":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.7" />
          <path d="M8 4.8v3.4l2.3 1.4" />
        </svg>
      );
    case "calendar":
      return (
        <svg {...common}>
          <rect x="2.4" y="3.5" width="11.2" height="10" rx="1.6" />
          <path d="M5.4 2.2v2.4M10.6 2.2v2.4M2.5 6.8h11" />
        </svg>
      );
    case "chart":
      return (
        <svg {...common}>
          <path d="M2.6 13.2h10.8" />
          <path d="M4.6 10.8V7.8M8 10.8V4.6M11.4 10.8V6.2" />
        </svg>
      );
    case "filter":
      return (
        <svg {...common}>
          <path d="M2.5 3.4h11l-4.2 5v4.1l-2.6-1.2V8.4l-4.2-5Z" />
        </svg>
      );
    case "settings":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 2.4v1.5M8 12.1v1.5M2.4 8h1.5M12.1 8h1.5M4 4l1.1 1.1M10.9 10.9 12 12M12 4l-1.1 1.1M5.1 10.9 4 12" />
        </svg>
      );
    case "plus":
      return (
        <svg {...common}>
          <path d="M8 3.2v9.6M3.2 8h9.6" />
        </svg>
      );
    case "trash":
      return (
        <svg {...common}>
          <path d="M3 4.4h10M6 4.4V3.1a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.3M4.4 4.4l.6 8.3a1.2 1.2 0 0 0 1.2 1.1h3.6a1.2 1.2 0 0 0 1.2-1.1l.6-8.3" />
        </svg>
      );
    case "refresh":
      return (
        <svg {...common}>
          <path d="M13 8a5 5 0 1 1-1.3-3.4L13 6" />
          <path d="M13 2.8V6h-3.2" />
        </svg>
      );
    case "download":
      return (
        <svg {...common}>
          <path d="M8 2.6v7.6M5.2 7.6 8 10.4l2.8-2.8M3 13h10" />
        </svg>
      );
    case "upload":
      return (
        <svg {...common}>
          <path d="M8 10.4V2.8M5.2 5.4 8 2.6l2.8 2.8M3 13h10" />
        </svg>
      );
    case "star":
      return (
        <svg {...common}>
          <path d="m8 2.3 1.7 3.5 3.9.6-2.8 2.7.7 3.9L8 11.2 4.5 13l.7-3.9-2.8-2.7 3.9-.6L8 2.3Z" />
        </svg>
      );
    case "user":
      return (
        <svg {...common}>
          <circle cx="8" cy="5.4" r="2.5" />
          <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
        </svg>
      );
    case "globe":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="5.7" />
          <path d="M2.5 8h11M8 2.3a8.3 8.3 0 0 1 0 11.4M8 2.3a8.3 8.3 0 0 0 0 11.4" />
        </svg>
      );
    case "lock":
      return (
        <svg {...common}>
          <rect x="3.4" y="7.2" width="9.2" height="6.2" rx="1.5" />
          <path d="M5.4 7.2V5.3a2.6 2.6 0 0 1 5.2 0v1.9" />
        </svg>
      );
    case "text":
    default:
      return (
        <svg {...common}>
          <path d="M3 4.2h10M3 8h7.6M3 11.8h5.5" />
        </svg>
      );
  }
}

function A2UICodeBlockView({
  code,
  language,
  title,
  meta,
  copyable,
  maxHeight,
  grow,
  emptyText,
  autoFormat = false,
  showHeaderBar = false,
}: {
  code: string;
  language?: string;
  title?: string;
  meta?: string;
  copyable?: boolean;
  maxHeight?: number;
  grow?: boolean;
  emptyText?: string;
  autoFormat?: boolean;
  showHeaderBar?: boolean;
}) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  const normalizedLang = normalizeCodeLanguage(language);
  const langLabel = getCodeLanguageLabel(language);

  const formattedCode = useMemo(
    () => (autoFormat || showHeaderBar ? formatCode(code, language) : null),
    [autoFormat, showHeaderBar, code, language],
  );
  const defaultFormatted = useMemo(
    () => Boolean(autoFormat && formattedCode && shouldAutoFormatCode(code, language)),
    [autoFormat, formattedCode, code, language],
  );
  const [formattedMode, setFormattedMode] = useState(defaultFormatted);

  useEffect(() => {
    setFormattedMode(defaultFormatted);
  }, [defaultFormatted, code, language]);

  const displayCode = formattedMode && formattedCode ? formattedCode : code;
  const highlighted = useMemo(
    () => renderHighlightedCode(displayCode, normalizedLang),
    [displayCode, normalizedLang],
  );

  const handleCopy = async () => {
    if (!displayCode) return;
    try {
      await invoke("copy_text", { text: displayCode });
    } catch {
      try { await navigator.clipboard.writeText(displayCode); } catch { /* ignore */ }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const canToggleFormat = Boolean(formattedCode && (autoFormat || showHeaderBar));
  const showLangPill = Boolean(
    langLabel && (showHeaderBar || Boolean(title) || Boolean(meta))
    && (!title || title.trim().toUpperCase() !== langLabel.toUpperCase()),
  );
  const showHead = Boolean(
    title || meta || (showHeaderBar && (langLabel || canToggleFormat || (copyable && displayCode.trim().length > 0))),
  );
  const showFloatingCopy = Boolean(!showHead && copyable && displayCode.trim().length > 0);

  return (
    <div
      className="a2ui-codeblock"
      data-grow={grow ? "true" : undefined}
      data-language={normalizedLang !== "plain" ? normalizedLang : undefined}
    >
      {showHead && (
        <div className="a2ui-codeblock-head">
          <div className="a2ui-codeblock-head-left">
            {showLangPill && <span className="a2ui-codeblock-lang">{langLabel}</span>}
            {title && <span className="a2ui-codeblock-title">{title}</span>}
            {meta && <span className="a2ui-field-meta">{meta}</span>}
          </div>
          <div className="a2ui-codeblock-head-actions">
            {canToggleFormat && (
              <Button
                variant="text"
                size="small"
                onClick={() => setFormattedMode((prev) => !prev)}
              >
                {formattedMode ? tr("原文", "Raw") : tr("格式化", "Format")}
              </Button>
            )}
            {copyable && displayCode.trim().length > 0 && (
              <Button variant="text" size="small" onClick={() => { void handleCopy(); }}>
                {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
              </Button>
            )}
          </div>
        </div>
      )}
      {showFloatingCopy && (
        <div className="a2ui-codeblock-floating-copy">
          <Button variant="glass" size="small" onClick={() => { void handleCopy(); }}>
            {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
          </Button>
        </div>
      )}
      {displayCode ? (
        <pre
          className="a2ui-codeblock-pre"
          data-has-floating-copy={showFloatingCopy ? "true" : undefined}
          style={maxHeight ? { maxHeight } : undefined}
        >
          <code>{highlighted}</code>
        </pre>
      ) : (
        <div className="a2ui-empty" style={{ padding: "24px 16px" }}>
          <span className="a2ui-empty-desc">{emptyText || tr("暂无内容", "No content")}</span>
        </div>
      )}
    </div>
  );
}

function JsonTreeNode({
  name,
  value,
  path,
  depth,
}: {
  name: string;
  value: unknown;
  path: string;
  depth: number;
}) {
  const { tr } = useI18n();
  const isArr = Array.isArray(value);
  const isObj = value !== null && typeof value === "object";
  const entries = useMemo(() => {
    if (!isObj) return [];
    if (isArr) return (value as unknown[]).map((v, i) => [String(i), v] as const);
    return Object.entries(value as Record<string, unknown>);
  }, [isArr, isObj, value]);
  const [expanded, setExpanded] = useState(depth < 2 && entries.length <= 40);
  const [copiedPath, setCopiedPath] = useState(false);

  const copyPath = async () => {
    try {
      await invoke("copy_text", { text: path });
    } catch {
      try { await navigator.clipboard.writeText(path); } catch { /* ignore */ }
    }
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1200);
  };

  const renderPrimitive = (v: unknown) => {
    if (v === null) return <span className="a2ui-tok-null">null</span>;
    if (typeof v === "boolean") return <span className="a2ui-tok-bool">{String(v)}</span>;
    if (typeof v === "number") return <span className="a2ui-tok-num">{String(v)}</span>;
    if (typeof v === "string") {
      const display = v.length > 160 ? `${v.slice(0, 160)}…` : v;
      return <span className="a2ui-tok-str">{JSON.stringify(display)}</span>;
    }
    return <span>{String(v)}</span>;
  };

  if (!isObj) {
    return (
      <div className="a2ui-json-node-row" style={{ paddingLeft: depth * 16 + 4 }}>
        <span style={{ width: 16, flexShrink: 0 }} />
        <span className="a2ui-tok-key">{name}</span>
        <span style={{ opacity: 0.55 }}>:</span>
        {renderPrimitive(value)}
        <button type="button" className="a2ui-json-path-copy" onClick={() => { void copyPath(); }}>
          {copiedPath ? tr("已复制路径", "Path copied") : tr("复制路径", "Copy path")}
        </button>
      </div>
    );
  }

  const summary = isArr ? `Array(${entries.length})` : `Object(${entries.length})`;
  return (
    <div>
      <div className="a2ui-json-node-row" style={{ paddingLeft: depth * 16 + 4 }}>
        <Tooltip content={expanded ? tr("收起节点", "Collapse node") : tr("展开节点", "Expand node")} placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className="a2ui-json-toggle"
            aria-label={expanded ? tr("收起节点", "Collapse node") : tr("展开节点", "Expand node")}
            aria-expanded={expanded}
            onClick={() => setExpanded((e) => !e)}
          >
            <span className="keyline-disclosure-chevron" aria-hidden="true" />
          </button>
        )} />
        <span className="a2ui-tok-key">{name}</span>
        <span style={{ opacity: 0.55 }}>:</span>
        <span style={{ color: "var(--keyline-text-secondary)" }}>{summary}</span>
        <button type="button" className="a2ui-json-path-copy" onClick={() => { void copyPath(); }}>
          {copiedPath ? tr("已复制路径", "Path copied") : tr("复制路径", "Copy path")}
        </button>
      </div>
      {expanded && entries.slice(0, 200).map(([k, v]) => (
        <JsonTreeNode
          key={k}
          name={k}
          value={v}
          path={isArr ? `${path}[${k}]` : `${path}.${k}`}
          depth={depth + 1}
        />
      ))}
      {expanded && entries.length > 200 && (
        <div style={{ paddingLeft: (depth + 1) * 16 + 24, color: "var(--keyline-text-secondary)", fontSize: 11 }}>
          {tr("… 其余 {count} 项已折叠", "… {count} more items collapsed", { count: entries.length - 200 })}
        </div>
      )}
    </div>
  );
}

export function A2UIDiffView({
  before,
  after,
  initialMode,
  showHeaderBar,
  allowModeSwitch,
  ignoreWhitespace,
  changesOnly,
  beforeLabel,
  afterLabel,
}: {
  before: string;
  after: string;
  initialMode: A2UIDiffViewMode | "auto";
  showHeaderBar: boolean;
  allowModeSwitch: boolean;
  ignoreWhitespace: boolean;
  changesOnly: boolean;
  beforeLabel?: string;
  afterLabel?: string;
}) {
  const { tr } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const [autoMode, setAutoMode] = useState<A2UIDiffViewMode>("side-by-side");
  const [userMode, setUserMode] = useState<A2UIDiffViewMode | null>(null);
  const [showAllRows, setShowAllRows] = useState(false);

  const diff = useMemo(
    () => computeTextDiff(before, after, { ignoreWhitespace, beforeLabel, afterLabel }),
    [before, after, ignoreWhitespace, beforeLabel, afterLabel],
  );
  const hasDiffContent = Boolean((before || after) && !diff.stats.identical);

  useEffect(() => {
    setUserMode(null);
  }, [initialMode, allowModeSwitch]);

  useEffect(() => {
    setShowAllRows(false);
  }, [before, after, changesOnly]);

  useEffect(() => {
    if (initialMode !== "auto" || !hasDiffContent) return;
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const width = el.clientWidth;
      if (width <= 0) return;
      const next: A2UIDiffViewMode = width < A2UI_DIFF_AUTO_UNIFIED_MAX_WIDTH ? "unified" : "side-by-side";
      setAutoMode((prev) => (prev === next ? prev : next));
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [initialMode, hasDiffContent]);

  if (!before && !after) {
    return (
      <div ref={containerRef} className="a2ui-diff">
        <div className="a2ui-empty">
          <div className="a2ui-empty-icon">{renderGlyph("diff")}</div>
          <div className="a2ui-empty-title">{tr("输入两段文本即可实时对比", "Enter two texts to compare in real time")}</div>
          <div className="a2ui-empty-desc">
            {tr(
              "支持并排差异、统一补丁与忽略空白，全程本地 0 Token 计算。",
              "Supports side-by-side diff, unified patch, and ignore whitespace—100% local with zero tokens.",
            )}
          </div>
        </div>
      </div>
    );
  }

  if (diff.stats.identical) {
    return (
      <div ref={containerRef} className="a2ui-diff">
        <div className="a2ui-empty">
          <div className="a2ui-empty-title">{tr("两段文本完全一致", "Both texts are identical")}</div>
          <div className="a2ui-empty-desc">
            {tr(
              "共 {count} 行，未检测到差异。",
              diff.stats.totalBeforeLines === 1
                ? "{count} line total, no differences found."
                : "{count} lines total, no differences found.",
              { count: diff.stats.totalBeforeLines },
            )}
          </div>
        </div>
      </div>
    );
  }

  const effectiveMode: A2UIDiffViewMode = allowModeSwitch && userMode
    ? userMode
    : (initialMode === "auto" ? autoMode : initialMode);

  const handleSelectMode = (nextMode: A2UIDiffViewMode) => {
    if (!allowModeSwitch || nextMode === effectiveMode) return;
    setUserMode(nextMode);
  };

  const addedCount = diff.stats.added + diff.stats.modified;
  const removedCount = diff.stats.removed + diff.stats.modified;
  const trimmedBefore = beforeLabel?.trim() || "";
  const trimmedAfter = afterLabel?.trim() || "";
  const labelPairText = trimmedBefore || trimmedAfter
    ? `${trimmedBefore || tr("原文本", "Original")} → ${trimmedAfter || tr("新文本", "Modified")}`
    : undefined;

  const headerBar = showHeaderBar ? (
    <div className="a2ui-diff-head">
      <div className="a2ui-diff-head-meta">
        {labelPairText ? (
          <span className="a2ui-diff-head-labels" title={labelPairText}>{labelPairText}</span>
        ) : (
          <span className="a2ui-diff-head-tag">DIFF</span>
        )}
        {(addedCount > 0 || removedCount > 0) && (
          <span className="a2ui-diff-stats" aria-label={tr("变更行数统计", "Diff line stats")}>
            {addedCount > 0 && <span className="a2ui-diff-stat" data-kind="add">+{addedCount}</span>}
            {removedCount > 0 && <span className="a2ui-diff-stat" data-kind="del">-{removedCount}</span>}
          </span>
        )}
      </div>
      {allowModeSwitch && (
        <div
          className="a2ui-diff-mode-switch"
          role="group"
          aria-label={tr("切换对比视图", "Switch diff view mode")}
        >
          <button
            type="button"
            className="a2ui-diff-mode-btn"
            data-mode="side-by-side"
            aria-pressed={effectiveMode === "side-by-side"}
            title={tr("左右分屏对比", "Side-by-side diff")}
            onClick={() => handleSelectMode("side-by-side")}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="2.6" width="12" height="10.8" rx="1.8" />
              <path d="M8 2.6v10.8" />
            </svg>
            <span>{tr("分屏", "Split")}</span>
          </button>
          <button
            type="button"
            className="a2ui-diff-mode-btn"
            data-mode="unified"
            aria-pressed={effectiveMode === "unified"}
            title={tr("单屏补丁视图", "Unified patch diff")}
            onClick={() => handleSelectMode("unified")}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="2.6" width="12" height="10.8" rx="1.8" />
              <path d="M4.8 6.2h6.4M4.8 9.8h6.4" />
            </svg>
            <span>{tr("单屏", "Unified")}</span>
          </button>
        </div>
      )}
    </div>
  ) : null;

  if (effectiveMode === "unified") {
    const lines = diff.unified.split("\n");
    return (
      <div
        ref={containerRef}
        className="a2ui-diff"
        data-mode="unified"
        data-has-header={showHeaderBar ? "true" : undefined}
        data-switchable={allowModeSwitch ? "true" : undefined}
      >
        {headerBar}
        <div className="a2ui-diff-scroll">
          {lines.map((line, idx) => {
            let kind: "add" | "del" | "hunk" | "meta" | "ctx" = "ctx";
            if (line.startsWith("+++") || line.startsWith("---")) kind = "meta";
            else if (line.startsWith("@@")) kind = "hunk";
            else if (line.startsWith("+")) kind = "add";
            else if (line.startsWith("-")) kind = "del";
            return (
              <div key={idx} className="a2ui-diff-uni-line" data-kind={kind}>
                {line || " "}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const visibleRows = changesOnly ? diff.rows.filter((r) => r.kind !== "equal") : diff.rows;
  const SIDE_ROW_LIMIT = 1500;
  const rowsTruncated = !showAllRows && visibleRows.length > SIDE_ROW_LIMIT;
  const renderedRows = rowsTruncated ? visibleRows.slice(0, SIDE_ROW_LIMIT) : visibleRows;

  return (
    <div
      ref={containerRef}
      className="a2ui-diff"
      data-mode="side-by-side"
      data-has-header={showHeaderBar ? "true" : undefined}
      data-switchable={allowModeSwitch ? "true" : undefined}
    >
      {headerBar}
      <div className="a2ui-diff-scroll">
        <table className="a2ui-diff-side-table">
          <thead>
            <tr>
              <th style={{ width: 42 }}>#</th>
              <th>{beforeLabel || tr("原文本", "Original")}</th>
              <th style={{ width: 42 }}>#</th>
              <th>{afterLabel || tr("新文本", "Modified")}</th>
            </tr>
          </thead>
          <tbody>
            {renderedRows.map((row, idx) => {
              const leftKind = row.kind === "del" || row.kind === "mod"
                ? "del"
                : row.leftLine === undefined ? "empty" : "equal";
              const rightKind = row.kind === "add" || row.kind === "mod"
                ? "add"
                : row.rightLine === undefined ? "empty" : "equal";
              return (
                <tr key={idx}>
                  <td className="a2ui-diff-ln">{row.leftLine ?? ""}</td>
                  <td className="a2ui-diff-cell a2ui-diff-mid" data-kind={leftKind}>
                    {row.leftText ?? ""}
                  </td>
                  <td className="a2ui-diff-ln">{row.rightLine ?? ""}</td>
                  <td className="a2ui-diff-cell" data-kind={rightKind}>
                    {row.rightText ?? ""}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rowsTruncated && (
          <div className="a2ui-diff-truncated-bar" role="status">
            <span>
              {tr(
                "已显示前 {shown} 行（共 {total} 行）",
                "Showing first {shown} of {total} rows",
                { shown: SIDE_ROW_LIMIT, total: visibleRows.length },
              )}
            </span>
            <button
              type="button"
              className="a2ui-diff-mode-btn"
              onClick={() => setShowAllRows(true)}
            >
              {tr("展开全部", "Show all")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function inferFileMime(file: File, accept?: "image" | "text" | "any"): string {
  if (file.type) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "webp": return "image/webp";
    case "gif": return "image/gif";
    case "bmp": return "image/bmp";
    case "tif":
    case "tiff": return "image/tiff";
    case "heic":
    case "heif": return "image/heic";
    case "svg": return "image/svg+xml";
    case "json": return "application/json";
    case "txt":
    case "md":
    case "csv":
    case "log": return "text/plain";
    default: return accept === "text" ? "text/plain" : "image/png";
  }
}

function A2UIFileDropView({
  accept,
  multiple,
  maxFiles,
  maxBytes,
  extractTables,
  extensions,
  label,
  hint,
  previewSrc,
  pickNativeImage,
  clearLabel,
  onClear,
  footer,
  onFileData,
  rememberDrop,
  pickHistory,
}: {
  rememberDrop?: KeylineA2UIRendererProps["rememberDrop"];
  pickHistory?: KeylineA2UIRendererProps["pickHistory"];
  accept?: "image" | "text" | "any";
  label?: string;
  hint?: string;
  previewSrc?: string;
  pickNativeImage?: boolean;
  clearLabel?: string;
  onClear?: () => void;
  footer?: ReactNode;
  multiple?: boolean;
  maxFiles?: number;
  maxBytes?: number;
  extractTables?: boolean;
  extensions?: string[];
  onFileData: (payload: { name: string; mime: string; base64?: string; text?: string } | { files: TextDropFile[] }) => void;
}) {
  const { tr } = useI18n();
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const batch = accept === "text" && multiple === true;
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState("");
  const readId = useRef(0);
  useEffect(() => () => { readId.current++; }, []);
  const fileTypes = batch ? fileDropExtensions(extensions).map(ext => "." + ext).join(",") : "";

  const readBrowserFile = useCallback((file: File) => {
    const reader = new FileReader();
    const mime = inferFileMime(file, accept);
    if (accept === "text") {
      reader.onload = () => {
        onFileData({ name: file.name, mime, text: String(reader.result ?? "") });
      };
      reader.readAsText(file);
    } else {
      reader.onload = () => {
        const result = String(reader.result ?? "");
        const base64 = result.includes(",") ? result.split(",")[1] ?? "" : result;
        onFileData({ name: file.name, mime, base64 });
      };
      reader.readAsDataURL(file);
    }
  }, [accept, onFileData]);

  // Listen for Cmd+V / Ctrl+V clipboard image paste anywhere inside this window when image drop zone is active
  useEffect(() => {
    if (accept !== "image") return;
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            readBrowserFile(file);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [accept, readBrowserFile]);

  const readFiles = async (files: File[]) => {
    if (!files.length || reading) return;
    setFileError("");
    if (!batch) {
      if (files.length > 1) {
        setFileError(tr("该工具每次只接收一份文件，请重新选择。", "Select a single file for this tool."));
      } else {
        readBrowserFile(files[0]);
      }
      return;
    }
    const id = ++readId.current;
    setReading(true);
    try {
      const contents = await readTextDrop(files, {
        maxFiles, maxBytes, extensions, extract: extractTables ? extractTableBytes : undefined,
      });
      if (id === readId.current) {
        if (rememberDrop) contents.forEach((entry, index) => {
          if (!entry.error) entry.dropId = rememberDrop(files[index]);
        });
        onFileData({ files: contents });
      }
    } catch (error) {
      if (id === readId.current) setFileError(error instanceof Error ? error.message : String(error));
    } finally {
      if (id === readId.current) setReading(false);
    }
  };

  const handleClick = async () => {
    if (reading) return;
    if (pickNativeImage) {
      try {
        const picked = await invoke<{ name: string; mime: string; base64: string } | null>("tool_pick_image");
        if (picked) {
          onFileData(picked);
          return;
        }
        return;
      } catch {
        // Fallback to standard file input when running outside Tauri
      }
    }
    inputRef.current?.click();
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    setDragging(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    setDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (!files.length) {
      for (const item of Array.from(e.dataTransfer.items ?? [])) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    void readFiles(files);
  };

  // WebKit flattens nested buttons. Let the two choices be siblings in the accessibility tree.
  const separateActions = Boolean(batch && pickHistory);
  const titleClass = previewSrc ? "a2ui-empty-desc" : "a2ui-empty-title";
  const fileLabel = label || tr("拖入或点击选择文件", "Drop a file here or click to choose");
  return (
    <div
      role={separateActions ? "group" : "button"}
      tabIndex={separateActions ? undefined : 0}
      className="a2ui-filedrop"
      aria-busy={reading}
      data-dragging={dragging ? "true" : undefined}
      data-has-preview={previewSrc ? "true" : undefined}
      data-has-footer={footer ? "true" : undefined}
      onClick={e => { if (e.target !== inputRef.current) void handleClick(); }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          void handleClick();
        } else if ((e.key === "Backspace" || e.key === "Delete") && previewSrc && onClear) {
          e.preventDefault();
          onClear();
        }
      }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={inputRef}
        type="file"
        multiple={batch}
        disabled={reading}
        accept={fileTypes || (accept === "image" ? "image/*" : accept === "text" ? ".txt,.json,.md,.csv,.tsv,.log,.xml,.yaml,.yml" : undefined)}
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void readFiles(files);
        }}
      />
      {previewSrc && onClear && (
        <div
          className="a2ui-filedrop-clear"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <Button
            variant="glass"
            size="small"
            aria-label={clearLabel || tr("移除图片", "Remove image")}
            onClick={() => onClear()}
          >
            {clearLabel || tr("移除", "Remove")}
          </Button>
        </div>
      )}
      {previewSrc ? (
        <img className="a2ui-filedrop-preview" src={previewSrc} alt={tr("已选择图片", "Selected image")} />
      ) : (
        <div className="a2ui-empty-icon">{renderGlyph(accept === "image" ? "image" : "text")}</div>
      )}
      {separateActions
        ? <button className={titleClass + " work-local-button"} type="button" disabled={reading}>{fileLabel}</button>
        : <div className={titleClass}>{fileLabel}</div>}
      {batch && pickHistory && !reading && (
        <button className="work-pick-button" type="button" aria-haspopup="dialog"
          onClick={event => {
            event.stopPropagation();
            event.currentTarget.focus({ preventScroll: true });
            pickHistory(readFiles, maxFiles, extensions, maxBytes);
          }}>
          {tr("引用历史材料","Use previous files")}
        </button>
      )}
      {reading ? <div role="status">{tr("正在读取文件…", "Reading files…")}</div>
        : fileError ? <div role="alert" className="a2ui-secret-error">{fileError}</div>
        : hint && <div className="a2ui-empty-desc">{hint}</div>}
      {footer && (
        <div
          className="a2ui-stage-footer"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {footer}
        </div>
      )}
    </div>
  );
}

const A2UI_REMARK_PLUGINS: NonNullable<ComponentProps<typeof ReactMarkdown>["remarkPlugins"]> = [
  [remarkGfm, { singleTilde: false }],
];

const a2uiMarkdownUrlTransform = (url: string, key: string): string => {
  if (key === "href") {
    return isSafeA2UIHref(url) ?? "";
  }
  const trimmed = url.trim();
  if (/^(?:https?:\/\/|data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,)/i.test(trimmed)) {
    return trimmed;
  }
  return "";
};

const A2UIMarkdownContext = createContext<{
  onOpenLink?: (href: string) => void;
}>({});

const A2UIMarkdownAnchor: Components["a"] = ({ node: _, href, children, ...rest }) => {
  const { onOpenLink } = useContext(A2UIMarkdownContext);
  const safeHref = isSafeA2UIHref(href);
  if (!safeHref) return <span>{children}</span>;
  return (
    <a
      {...rest}
      href={safeHref}
      data-browser-link-href={onOpenLink ? browserLinkHref(safeHref) : undefined}
      onClick={(e) => {
        if (!onOpenLink) return;
        e.preventDefault();
        onOpenLink(safeHref);
      }}
      onAuxClick={(e) => {
        if (!onOpenLink) return;
        e.preventDefault();
      }}
    >
      {children}
    </a>
  );
};

const A2UIMarkdownPre: Components["pre"] = ({ node, children, ...props }) => {
  const codeNode = node?.children.length === 1 ? node.children[0] : undefined;
  if (codeNode?.type !== "element" || codeNode.tagName !== "code") {
    return <pre {...props}>{children}</pre>;
  }
  const classes = codeNode.properties?.className;
  const languages = Array.isArray(classes)
    ? classes.map((name) => String(name).replace(/^language-/, ""))
    : [];
  const primaryLang = languages.find((lang) => lang.trim().length > 0);
  const source = codeNode.children
    .map((part) => (part.type === "text" ? part.value : ""))
    .join("")
    .trimEnd();

  const chartKind = languages.map((lang) => visualKind(lang)).find(Boolean);
  if (chartKind) {
    return <A2UIChartView kind={chartKind} spec={source} />;
  }

  const effectiveLang = primaryLang && normalizeCodeLanguage(primaryLang) !== "plain"
    ? primaryLang
    : (detectUnfencedCodeBlock(source)?.language ?? "plain");

  return (
    <A2UICodeBlockView
      code={source}
      language={effectiveLang}
      copyable
      autoFormat
      showHeaderBar
    />
  );
};

const A2UIMarkdownTable: Components["table"] = ({ children }) => {
  const { tr } = useI18n();
  return (
    <div className="a2ui-markdown-table" role="region" aria-label={tr("表格", "Table")} tabIndex={0}>
      <table>{children}</table>
    </div>
  );
};

const A2UI_MARKDOWN_COMPONENTS: Components = {
  a: A2UIMarkdownAnchor,
  pre: A2UIMarkdownPre,
  table: A2UIMarkdownTable,
};

function A2UIMarkdownView({
  content,
  compact = false,
  maxHeight,
  onOpenLink,
}: {
  content: string;
  compact?: boolean;
  maxHeight?: number;
  onOpenLink?: (href: string) => void;
}) {
  const ctxValue = useMemo(() => ({ onOpenLink }), [onOpenLink]);
  const disclosureSegments = useMemo(() => splitMarkdownDisclosures(content), [content]);

  return (
    <A2UIMarkdownContext.Provider value={ctxValue}>
      <div
        className={`a2ui-markdown${compact ? " a2ui-markdown-compact" : ""}`}
        style={maxHeight ? { maxHeight, overflowY: "auto" } : undefined}
      >
        {disclosureSegments ? (
          disclosureSegments.map((seg, idx) => (
            seg.kind === "disclosure" ? (
              <A2UICollapsibleView
                key={`md-disc-${idx}-${seg.summary}`}
                title={seg.summary}
                defaultOpen={seg.defaultOpen}
                content={seg.body}
                onOpenLink={onOpenLink}
              />
            ) : (
              <ReactMarkdown
                key={`md-seg-${idx}`}
                skipHtml
                urlTransform={a2uiMarkdownUrlTransform}
                remarkPlugins={A2UI_REMARK_PLUGINS}
                components={A2UI_MARKDOWN_COMPONENTS}
              >
                {seg.text}
              </ReactMarkdown>
            )
          ))
        ) : (
          <ReactMarkdown
            skipHtml
            urlTransform={a2uiMarkdownUrlTransform}
            remarkPlugins={A2UI_REMARK_PLUGINS}
            components={A2UI_MARKDOWN_COMPONENTS}
          >
            {content}
          </ReactMarkdown>
        )}
      </div>
    </A2UIMarkdownContext.Provider>
  );
}

const HAS_MARKDOWN_FENCE_RE = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})/;

function A2UICollapsibleView({
  title,
  subtitle,
  badge,
  badgeTone,
  defaultOpen = false,
  content,
  code,
  language,
  copyable,
  onOpenLink,
  children,
}: {
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: A2UITone;
  defaultOpen?: boolean;
  content?: string;
  code?: string;
  language?: string;
  copyable?: boolean;
  onOpenLink?: (href: string) => void;
  children?: ReactNode;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const hasExplicitCode = Boolean(code && code.trim().length > 0);
  const hasContent = Boolean(content && content.trim().length > 0);
  const explicitLang = language && normalizeCodeLanguage(language) !== "plain" ? language : undefined;

  const detectedContentCode = useMemo(() => {
    if (hasExplicitCode || !hasContent) return null;
    if (explicitLang && !HAS_MARKDOWN_FENCE_RE.test(content!)) {
      return { code: content!, language: explicitLang };
    }
    return detectUnfencedCodeBlock(content!, title);
  }, [hasExplicitCode, hasContent, explicitLang, content, title]);

  return (
    <div className="a2ui-collapsible" data-open={open ? "true" : undefined}>
      <button
        type="button"
        className="a2ui-collapsible-trigger"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <svg
          className="a2ui-collapsible-chevron"
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 3.5 10.5 8 6 12.5" />
        </svg>
        <span className="a2ui-collapsible-copy">
          <span className="a2ui-collapsible-title">{title || tr("查看详情", "View details")}</span>
          {subtitle && <span className="a2ui-collapsible-sub">{subtitle}</span>}
        </span>
        {badge && (
          <span className="a2ui-badge" data-tone={badgeTone ?? "neutral"}>
            {badge}
          </span>
        )}
      </button>
      {open && (
        <div className="a2ui-collapsible-body">
          {hasContent && !detectedContentCode && (
            <A2UIMarkdownView
              content={content!}
              compact
              onOpenLink={onOpenLink}
            />
          )}
          {hasExplicitCode ? (
            <A2UICodeBlockView
              code={code!}
              language={language || "plain"}
              copyable={copyable ?? true}
              autoFormat
              showHeaderBar
            />
          ) : detectedContentCode ? (
            <A2UICodeBlockView
              code={detectedContentCode.code}
              language={detectedContentCode.language}
              copyable={copyable ?? true}
              autoFormat
              showHeaderBar
            />
          ) : null}
          {children}
        </div>
      )}
    </div>
  );
}

function A2UISplitPaneView({
  left,
  right,
  ratio,
  direction = "horizontal",
  minLeftPx,
  minRightPx,
  resizable = false,
}: {
  left: ReactNode;
  right: ReactNode;
  ratio?: number;
  direction?: "horizontal" | "vertical";
  minLeftPx?: number;
  minRightPx?: number;
  resizable?: boolean;
}) {
  const { tr } = useI18n();
  const baseRatio = Math.max(0.2, Math.min(0.8, typeof ratio === "number" && Number.isFinite(ratio) ? ratio : 0.5));
  const [currentRatio, setCurrentRatio] = useState(baseRatio);
  const [dragging, setDragging] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCurrentRatio(baseRatio);
  }, [baseRatio]);

  const cleanMinLeft = typeof minLeftPx === "number" && Number.isFinite(minLeftPx) && minLeftPx > 0
    ? Math.round(minLeftPx)
    : undefined;
  const cleanMinRight = typeof minRightPx === "number" && Number.isFinite(minRightPx) && minRightPx > 0
    ? Math.round(minRightPx)
    : undefined;

  const clampRatio = useCallback((next: number, containerSize?: number) => {
    let minR = 0.15;
    let maxR = 0.85;
    if (containerSize && containerSize > 0) {
      if (cleanMinLeft) minR = Math.max(minR, Math.min(0.8, cleanMinLeft / containerSize));
      if (cleanMinRight) maxR = Math.min(maxR, Math.max(0.2, 1 - cleanMinRight / containerSize));
      if (minR > maxR) {
        const mid = (minR + maxR) / 2;
        minR = mid;
        maxR = mid;
      }
    }
    return Math.max(minR, Math.min(maxR, next));
  }, [cleanMinLeft, cleanMinRight]);

  const updateFromPointer = useCallback((clientX: number, clientY: number) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const size = direction === "vertical" ? rect.height : rect.width;
    if (size <= 0) return;
    const offset = direction === "vertical" ? (clientY - rect.top) : (clientX - rect.left);
    setCurrentRatio(clampRatio(offset / size, size));
  }, [clampRatio, direction]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizable) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDragging(true);
    updateFromPointer(e.clientX, e.clientY);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    updateFromPointer(e.clientX, e.clientY);
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    setDragging(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!resizable) return;
    const decKey = direction === "vertical" ? "ArrowUp" : "ArrowLeft";
    const incKey = direction === "vertical" ? "ArrowDown" : "ArrowRight";
    const el = containerRef.current;
    const rect = el?.getBoundingClientRect();
    const size = rect ? (direction === "vertical" ? rect.height : rect.width) : undefined;
    if (e.key === decKey) {
      e.preventDefault();
      setCurrentRatio((prev) => clampRatio(prev - 0.05, size));
    } else if (e.key === incKey) {
      e.preventDefault();
      setCurrentRatio((prev) => clampRatio(prev + 0.05, size));
    } else if (e.key === "Home") {
      e.preventDefault();
      setCurrentRatio(clampRatio(0.15, size));
    } else if (e.key === "End") {
      e.preventDefault();
      setCurrentRatio(clampRatio(0.85, size));
    }
  };

  const activeRatio = resizable ? currentRatio : baseRatio;
  const style = {
    "--a2ui-split-left": `${activeRatio}fr`,
    "--a2ui-split-right": `${1 - activeRatio}fr`,
    ...(cleanMinLeft !== undefined ? { "--a2ui-split-min-left": `${cleanMinLeft}px` } : {}),
    ...(cleanMinRight !== undefined ? { "--a2ui-split-min-right": `${cleanMinRight}px` } : {}),
  } as CSSProperties;

  return (
    <div
      ref={containerRef}
      className="a2ui-split"
      data-dir={direction}
      data-resizable={resizable ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      style={style}
    >
      <div className="a2ui-split-pane">{left}</div>
      {resizable && (
        <div
          role="separator"
          tabIndex={0}
          className="a2ui-split-handle"
          aria-label={tr("拖动调整分栏比例", "Drag to resize split panes")}
          aria-orientation={direction === "vertical" ? "horizontal" : "vertical"}
          aria-valuemin={15}
          aria-valuemax={85}
          aria-valuenow={Math.round(activeRatio * 100)}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={() => setCurrentRatio(baseRatio)}
          onKeyDown={handleKeyDown}
        />
      )}
      <div className="a2ui-split-pane">{right}</div>
    </div>
  );
}

function A2UIDrawerView({
  open,
  title,
  subtitle,
  side = "right",
  width,
  onClose,
  footer,
  children,
}: {
  open: boolean;
  title?: string;
  subtitle?: string;
  side?: "right" | "bottom" | "center";
  width?: number;
  onClose: () => void;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const { tr } = useI18n();
  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  const effectiveSide = side === "bottom" ? "bottom" : side === "center" ? "center" : "right";
  const clampedWidth = typeof width === "number" && Number.isFinite(width) && width > 0
    ? Math.max(240, Math.min(720, Math.round(width)))
    : undefined;
  const panelStyle = (effectiveSide === "right" || effectiveSide === "center") && clampedWidth
    ? ({ "--a2ui-drawer-width": `${clampedWidth}px` } as CSSProperties)
    : undefined;

  return (
    <div
      className="a2ui-drawer-backdrop"
      data-side={effectiveSide}
      role="dialog"
      aria-modal="true"
      aria-label={title || tr("详情面板", "Details drawer")}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="a2ui-drawer-panel" data-side={effectiveSide} style={panelStyle}>
        <header className="a2ui-drawer-head">
          <div className="a2ui-drawer-head-copy">
            {title && <div className="a2ui-drawer-title">{title}</div>}
            {subtitle && <div className="a2ui-drawer-sub">{subtitle}</div>}
          </div>
          <Button
            variant="text"
            size="small"
            aria-label={effectiveSide === "center" ? tr("关闭弹窗", "Close dialog") : tr("关闭抽屉", "Close drawer")}
            onClick={onClose}
          >
            ×
          </Button>
        </header>
        <div className="a2ui-drawer-body">{children}</div>
        {footer && <footer className="a2ui-drawer-footer">{footer}</footer>}
      </aside>
    </div>
  );
}

function buildMenuGroups(
  items: readonly A2UIMenuItem[],
  onSelect: (item: A2UIMenuItem) => void,
): MenuGroup[] {
  const groupOrder: string[] = [];
  const groupMap = new Map<string, A2UIMenuItem[]>();
  for (const item of items) {
    if (!item || typeof item !== "object" || !item.action || typeof item.action.name !== "string") continue;
    const key = item.group?.trim() || "";
    if (!groupMap.has(key)) {
      groupOrder.push(key);
      groupMap.set(key, []);
    }
    groupMap.get(key)!.push(item);
  }
  return groupOrder.map((key) => ({
    ...(key ? { label: key } : {}),
    actions: groupMap.get(key)!.map((item) => ({
      title: coerceA2UIText(item.label) ?? item.action.name,
      disabled: Boolean(item.disabled),
      destructive: item.tone === "danger",
      icon: item.icon ? renderGlyph(item.icon, 13) : undefined,
      shortcut: item.shortcut ? <span className="a2ui-field-meta">{item.shortcut}</span> : undefined,
      onSelect: () => onSelect(item),
    })),
  }));
}

function A2UIMenuButtonView({
  label,
  ariaLabel,
  variant = "glass",
  size = "small",
  tone = "default",
  icon,
  disabled = false,
  align = "start",
  className,
  showChevron = true,
  tooltip,
  items,
  onSelect,
}: {
  label: string;
  ariaLabel?: string;
  variant?: "filled" | "capsule" | "glass" | "text";
  size?: "small" | "regular";
  tone?: "default" | "danger";
  icon?: string;
  disabled?: boolean;
  align?: "start" | "end";
  className?: string;
  showChevron?: boolean;
  tooltip?: string;
  items: readonly A2UIMenuItem[];
  onSelect: (item: A2UIMenuItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const groups = useMemo(() => buildMenuGroups(items, onSelect), [items, onSelect]);
  const triggerGlyph = icon ? renderGlyph(icon, 13) : null;

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      label={ariaLabel || label}
      groups={groups}
      align={align}
      disabled={disabled || groups.length === 0}
      renderAnchor={(anchorProps) => {
        const btn = (
          <Button
            {...anchorProps}
            variant={variant}
            size={size}
            aria-label={ariaLabel}
            className={[tone === "danger" ? "a2ui-btn-danger" : "", className ?? ""].filter(Boolean).join(" ") || undefined}
          >
            {triggerGlyph}
            <span>{label}</span>
            {showChevron && (
              <svg className="a2ui-menu-chevron" width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 4.5 6 7.5 9 4.5" />
              </svg>
            )}
          </Button>
        );
        if (tooltip && !open) {
          return (
            <Tooltip
              className="a2ui-action-tooltip-anchor"
              content={tooltip}
              placement="up"
              delay={240}
              renderAnchor={(tipProps) => (
                <span {...tipProps} className="a2ui-tooltip-target-inline">{btn}</span>
              )}
            />
          );
        }
        return btn;
      }}
    />
  );
}

function A2UISelectPopoverView({
  options,
  multiple = false,
  searchable = false,
  clearable = false,
  value = "",
  values = [],
  placeholder,
  searchPlaceholder,
  ariaLabel,
  disabled = false,
  invalid = false,
  onSelectSingle,
  onToggleMulti,
  onClear,
}: {
  options: readonly A2UIOption[];
  multiple?: boolean;
  searchable?: boolean;
  clearable?: boolean;
  value?: string;
  values?: readonly string[];
  placeholder?: string;
  searchPlaceholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  invalid?: boolean;
  onSelectSingle?: (nextValue: string) => void;
  onToggleMulti?: (nextValues: string[], toggled: string, checked: boolean) => void;
  onClear?: () => void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open && query) setQuery("");
  }, [open, query]);

  const normalizedOptions = useMemo(
    () => options.map((opt, idx) => ({
      value: coerceA2UIText(opt?.value) ?? String(idx),
      label: coerceA2UIText(opt?.label) ?? (coerceA2UIText(opt?.value) ?? String(idx)),
      count: typeof opt?.count === "number" ? opt.count : undefined,
    })),
    [options],
  );

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return normalizedOptions;
    return normalizedOptions.filter(
      (opt) => opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q),
    );
  }, [normalizedOptions, query]);

  const labelMap = useMemo(
    () => new Map(normalizedOptions.map((o) => [o.value, o.label])),
    [normalizedOptions],
  );

  const selectedSet = useMemo(() => new Set(values), [values]);
  const showSearch = searchable || (multiple && normalizedOptions.length > 6);
  const hasSelection = multiple ? values.length > 0 : Boolean(value);

  const trigger = (
    <button
      type="button"
      className="a2ui-select-trigger"
      disabled={disabled}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-invalid={invalid || undefined}
      aria-label={ariaLabel}
      data-multiple={multiple ? "true" : undefined}
      data-searchable={searchable ? "true" : undefined}
      onClick={() => {
        if (!disabled) setOpen((prev) => !prev);
      }}
    >
      <span className="a2ui-select-trigger-copy">
        {multiple ? (
          values.length > 0 ? (
            <>
              {values.slice(0, 3).map((v) => (
                <span key={v} className="a2ui-select-chip">{labelMap.get(v) ?? v}</span>
              ))}
              {values.length > 3 && (
                <span className="a2ui-select-chip-more">+{values.length - 3}</span>
              )}
            </>
          ) : (
            <span className="a2ui-select-placeholder">{placeholder || tr("选择多项…", "Select options…")}</span>
          )
        ) : value ? (
          <span>{labelMap.get(value) ?? value}</span>
        ) : (
          <span className="a2ui-select-placeholder">{placeholder || tr("请选择…", "Select…")}</span>
        )}
      </span>
      <span className="a2ui-select-trigger-icons">
        {(clearable || multiple) && hasSelection && !disabled && onClear && (
          <span
            role="button"
            tabIndex={0}
            className="a2ui-select-clear"
            aria-label={tr("清空已选", "Clear selection")}
            onClick={(e) => {
              e.stopPropagation();
              onClear();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                onClear();
              }
            }}
          >
            ×
          </span>
        )}
        <svg className="a2ui-menu-chevron" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 4.5 6 7.5 9 4.5" />
        </svg>
      </span>
    </button>
  );

  return (
    <Popover
      open={open}
      anchor={trigger}
      onDismiss={() => setOpen(false)}
      placement="down"
      align="start"
      className="a2ui-select-popover-anchor"
      contentClassName="a2ui-select-popover"
    >
      {showSearch && (
        <div className="a2ui-select-search">
          <TextField
            type="text"
            value={query}
            placeholder={searchPlaceholder || tr("搜索选项…", "Filter options…")}
            aria-label={searchPlaceholder || tr("搜索选项", "Filter options")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      <div className="a2ui-select-list" role="listbox" aria-multiselectable={multiple || undefined}>
        {filteredOptions.length === 0 ? (
          <div className="a2ui-select-empty">{tr("无匹配选项", "No matching options")}</div>
        ) : (
          filteredOptions.map((opt) => {
            const isSelected = multiple ? selectedSet.has(opt.value) : value === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className="a2ui-select-option"
                data-selected={isSelected ? "true" : undefined}
                onClick={() => {
                  if (multiple) {
                    const nextChecked = !isSelected;
                    const nextValues = nextChecked
                      ? [...values, opt.value]
                      : values.filter((v) => v !== opt.value);
                    onToggleMulti?.(nextValues, opt.value, nextChecked);
                  } else {
                    onSelectSingle?.(opt.value);
                    setOpen(false);
                  }
                }}
              >
                {multiple ? (
                  <input
                    type="checkbox"
                    className="keyline-checkbox"
                    checked={isSelected}
                    readOnly
                    tabIndex={-1}
                    aria-hidden="true"
                  />
                ) : (
                  <span className="a2ui-select-option-check" aria-hidden="true">
                    {isSelected ? "✓" : ""}
                  </span>
                )}
                <span className="a2ui-select-option-label">{opt.label}</span>
                {opt.count !== undefined && <span className="a2ui-tab-count">{opt.count}</span>}
              </button>
            );
          })
        )}
      </div>
      {multiple && values.length > 0 && onClear && (
        <div className="a2ui-select-footer">
          <span>{tr("已选 {count} 项", "{count} selected", { count: values.length })}</span>
          <Button variant="text" size="small" onClick={() => onClear()}>
            {tr("清空", "Clear")}
          </Button>
        </div>
      )}
    </Popover>
  );
}

function inferTrendTone(trend: string, explicitTone?: A2UITone): A2UITone {
  if (explicitTone) return explicitTone;
  const trimmed = trend.trim();
  if (trimmed.startsWith("+") || trimmed.startsWith("↑") || trimmed.startsWith("▲")) return "ok";
  if (trimmed.startsWith("-") || trimmed.startsWith("↓") || trimmed.startsWith("▼")) return "danger";
  return "neutral";
}

export function KeylineA2UIRenderer({
  rememberDrop,
  pickHistory,
  surface,
  onDataChange,
  onUserAction,
  onOpenLink,
  resolveActionState,
  renderToolEmbed,
  busy = false,
  inline = false,
  readOnly = false,
  selectChartPoints = false,
}: KeylineA2UIRendererProps) {
  const { tr } = useI18n();
  const readOnlyActionHint = tr("只读快照暂不支持触发后台操作", "Read-only snapshot: backend actions are disabled");
  const isSafeReadOnlyAction = useCallback((
    spec: A2UIActionSpec,
    dataModel: Record<string, unknown>,
    scopePath?: string,
  ): boolean => {
    const kind = classifyInlineA2UIAction(spec.name);
    if (kind === "copy") return true;
    if (kind === "link") {
      const ctx = resolveActionContext(spec.context, dataModel, scopePath);
      return Boolean(browserLinkHref(isSafeA2UIHref(ctx.href ?? ctx.url)));
    }
    return false;
  }, []);
  const debounceTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const latestDataRef = useRef(surface.dataModel);
  latestDataRef.current = surface.dataModel;

  useEffect(() => {
    const timers = debounceTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const triggerAction = useCallback((
    sourceComponentId: string,
    spec: A2UIActionSpec,
    nextDataModel?: Record<string, unknown>,
    extraContext?: Record<string, unknown>,
    scopePath?: string,
  ) => {
    const dm = nextDataModel ?? latestDataRef.current;
    if (readOnly && !isSafeReadOnlyAction(spec, dm, scopePath)) {
      return;
    }
    const context = {
      ...resolveActionContext(spec.context, dm, scopePath),
      ...(extraContext ?? {}),
    };
    onUserAction({
      surfaceId: surface.surfaceId,
      actionName: spec.name,
      sourceComponentId,
      context,
      dataModel: dm,
    });
  }, [isSafeReadOnlyAction, onUserAction, readOnly, surface.surfaceId]);

  const scheduleAction = useCallback((
    sourceComponentId: string,
    spec: A2UIActionSpec,
    nextDataModel: Record<string, unknown>,
    debounceMs?: number,
    extraContext?: Record<string, unknown>,
    scopePath?: string,
  ) => {
    const timerKey = scopePath ? `${sourceComponentId}@${scopePath}` : sourceComponentId;
    const prev = debounceTimers.current.get(timerKey);
    if (prev) clearTimeout(prev);
    if (!debounceMs || debounceMs <= 0) {
      triggerAction(sourceComponentId, spec, nextDataModel, extraContext, scopePath);
      return;
    }
    const timer = setTimeout(() => {
      debounceTimers.current.delete(timerKey);
      triggerAction(sourceComponentId, spec, latestDataRef.current, extraContext, scopePath);
    }, debounceMs);
    debounceTimers.current.set(timerKey, timer);
  }, [triggerAction]);

  const dm = surface.dataModel;

  const renderNode = (
    nodeId: string,
    visited: Set<string>,
    scopePath?: string,
    instanceKey?: string,
  ): ReactNode => {
    const visitKey = `${nodeId}@${scopePath ?? ""}`;
    if (visited.has(visitKey) || visited.size > 40) return null;
    const comp: A2UIComponent | undefined = surface.components[nodeId];
    if (!comp) return null;
    if (comp.visible !== undefined) {
      const vis = resolveA2UIValue<boolean>(comp.visible, dm, scopePath);
      if (!vis) return null;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(visitKey);

    const nodeKey = instanceKey ?? (scopePath ? `${scopePath}::${comp.id}` : comp.id);
    const val = <T,>(spec: A2UIValue<T> | undefined): T | undefined => resolveA2UIValue<T>(spec, dm, scopePath);
    const txt = (spec: A2UIValue<unknown> | undefined): string | undefined => resolveA2UIText(spec, dm, scopePath);
    const badgeVal = (b: A2UIValue<unknown> | undefined, t: A2UIValue<unknown> | undefined) => resolveA2UIBadge(b, t, dm, scopePath);
    const bound = (spec: unknown): string | undefined => resolveBoundPath(spec, scopePath);
    const fire = (spec: A2UIActionSpec, nextDm?: Record<string, unknown>, extra?: Record<string, unknown>) =>
      triggerAction(comp.id, spec, nextDm, extra, scopePath);
    const fireDebounced = (spec: A2UIActionSpec, nextDm: Record<string, unknown>, debounceMs?: number, extra?: Record<string, unknown>) =>
      scheduleAction(comp.id, spec, nextDm, debounceMs, extra, scopePath);

    const compTooltip = txt(comp.tooltip)?.trim() || undefined;
    const renderBody = (): ReactNode => {
    switch (comp.type) {
      case "Column": {
        const cls = [
          "a2ui-col",
          `a2ui-gap-${comp.gap ?? "sm"}`,
          `a2ui-pad-${comp.padding ?? "none"}`,
          comp.align ? `a2ui-align-${comp.align}` : "",
          comp.justify ? `a2ui-justify-${comp.justify}` : "",
          comp.grow ? "a2ui-grow" : "",
          comp.scroll ? "a2ui-scroll" : "",
        ].filter(Boolean).join(" ");
        const children = resolveA2UIChildren(comp.children, dm, scopePath);
        const actionGroup = children.length > 0 && children.every((c) => surface.components[c.componentId]?.type === "Button");
        return (
          <div key={nodeKey} className={cls} data-action-group={actionGroup || undefined}>
            {children.map((c) => renderNode(c.componentId, nextVisited, c.scopePath, c.instanceKey))}
          </div>
        );
      }

      case "Row": {
        const cls = [
          "a2ui-row",
          `a2ui-gap-${comp.gap ?? "sm"}`,
          `a2ui-pad-${comp.padding ?? "none"}`,
          comp.align ? `a2ui-align-${comp.align}` : "",
          comp.justify ? `a2ui-justify-${comp.justify}` : "",
          comp.grow ? "a2ui-grow" : "",
        ].filter(Boolean).join(" ");
        const children = resolveA2UIChildren(comp.children, dm, scopePath);
        const actionGroup = children.length > 0 && children.every((c) => surface.components[c.componentId]?.type === "Button");
        return (
          <div key={nodeKey} className={cls} data-wrap={comp.wrap ? "true" : undefined} data-action-group={actionGroup || undefined}>
            {children.map((c) => renderNode(c.componentId, nextVisited, c.scopePath, c.instanceKey))}
          </div>
        );
      }

      case "Grid": {
        const cols = typeof comp.columns === "number" && Number.isFinite(comp.columns)
          ? Math.max(1, Math.min(6, Math.floor(comp.columns)))
          : "auto";
        const minW = typeof comp.minItemWidth === "number" && Number.isFinite(comp.minItemWidth) && comp.minItemWidth > 0
          ? Math.max(80, Math.min(600, Math.round(comp.minItemWidth)))
          : undefined;
        const cls = [
          "a2ui-grid",
          `a2ui-gap-${comp.gap ?? "sm"}`,
          `a2ui-pad-${comp.padding ?? "none"}`,
          comp.align ? `a2ui-align-${comp.align}` : "",
          comp.grow ? "a2ui-grow" : "",
        ].filter(Boolean).join(" ");
        const style = {
          ...(typeof cols === "number" ? { "--a2ui-grid-cols": String(cols) } : {}),
          ...(minW !== undefined ? { "--a2ui-grid-min": `${minW}px` } : {}),
        } as CSSProperties;
        const children = resolveA2UIChildren(comp.children, dm, scopePath);
        return (
          <div
            key={nodeKey}
            className={cls}
            data-cols={typeof cols === "number" ? String(cols) : "auto"}
            data-has-min={minW !== undefined ? "true" : undefined}
            style={style}
          >
            {children.map((c) => renderNode(c.componentId, nextVisited, c.scopePath, c.instanceKey))}
          </div>
        );
      }

      case "SplitPane": {
        return (
          <A2UISplitPaneView
            key={nodeKey}
            left={renderNode(comp.leftId, nextVisited, scopePath)}
            right={renderNode(comp.rightId, nextVisited, scopePath)}
            ratio={comp.ratio}
            direction={comp.direction ?? "horizontal"}
            minLeftPx={comp.minLeftPx}
            minRightPx={comp.minRightPx}
            resizable={comp.resizable === true}
          />
        );
      }

      case "Drawer": {
        const isOpen = Boolean(val<boolean>(comp.open));
        const boundOpen = bound(comp.open);
        const title = txt(comp.title);
        const subtitle = txt(comp.subtitle);
        const handleClose = () => {
          const nextDm = boundOpen ? setDataAtPath(latestDataRef.current, boundOpen, false) : latestDataRef.current;
          if (boundOpen) {
            latestDataRef.current = nextDm;
            onDataChange(nextDm);
          }
          if (comp.closeAction) {
            fire(comp.closeAction, nextDm, { open: false });
          }
        };
        const childNodes = isOpen
          ? resolveA2UIChildren(comp.children, dm, scopePath).map((c) => renderNode(c.componentId, nextVisited, c.scopePath, c.instanceKey))
          : null;
        const footerNodes = isOpen
          ? (Array.isArray(comp.footerIds) ? comp.footerIds : [])
              .map((cid) => renderNode(cid, nextVisited, scopePath))
              .filter((node): node is Exclude<ReactNode, null | undefined | boolean> => Boolean(node))
          : [];
        return (
          <A2UIDrawerView
            key={nodeKey}
            open={isOpen}
            title={title}
            subtitle={subtitle}
            side={comp.side}
            width={comp.width}
            onClose={handleClose}
            footer={footerNodes.length > 0 ? footerNodes : undefined}
          >
            {childNodes}
          </A2UIDrawerView>
        );
      }

      case "Card": {
        const title = txt(comp.title);
        const subtitle = txt(comp.subtitle);
        const resolvedBadge = badgeVal(comp.badge, comp.badgeTone);
        const badge = resolvedBadge.label;
        const badgeTone = resolvedBadge.tone ?? "neutral";
        const children = resolveA2UIChildren(comp.children, dm, scopePath);
        const hasChildren = children.length > 0;
        return (
          <section
            key={nodeKey}
            className={`a2ui-card${comp.grow ? " a2ui-grow" : ""}`}
            data-layer={comp.layer ?? "base"}
          >
            {(title || subtitle || badge) && (
              <header className="a2ui-card-head" data-bodyless={!hasChildren ? "true" : undefined}>
                <div className="a2ui-card-head-row">
                  <div className="a2ui-card-head-copy">
                    {title && <div className="a2ui-card-title">{title}</div>}
                    {subtitle && <div className="a2ui-card-sub">{subtitle}</div>}
                  </div>
                  {badge && (
                    <span className="a2ui-badge" data-tone={badgeTone}>
                      {badge}
                    </span>
                  )}
                </div>
              </header>
            )}
            {hasChildren && (
              <div
                className={`a2ui-card-body${comp.scroll ? " a2ui-scroll" : ""}`}
                data-pad={comp.padding ?? "md"}
              >
                {children.map((c) => renderNode(c.componentId, nextVisited, c.scopePath, c.instanceKey))}
              </div>
            )}
          </section>
        );
      }

      case "Collapsible": {
        const title = txt(comp.title) ?? tr("查看详情", "View details");
        const subtitle = txt(comp.subtitle);
        const resolvedBadge = badgeVal(comp.badge, comp.badgeTone);
        const badge = resolvedBadge.label;
        const badgeTone = resolvedBadge.tone ?? "neutral";
        const content = txt(comp.content);
        const rawCode = comp.code !== undefined ? val<unknown>(comp.code) : undefined;
        const code = rawCode === undefined || rawCode === null
          ? undefined
          : typeof rawCode === "string"
            ? rawCode
            : typeof rawCode === "object"
              ? JSON.stringify(rawCode, null, 2)
              : String(rawCode);
        const childNodes = resolveA2UIChildren(comp.children, dm, scopePath)
          .map((c) => renderNode(c.componentId, nextVisited, c.scopePath, c.instanceKey));
        return (
          <A2UICollapsibleView
            key={nodeKey}
            title={title}
            subtitle={subtitle}
            badge={badge}
            badgeTone={badgeTone}
            defaultOpen={comp.defaultOpen === true}
            content={content}
            code={code}
            language={comp.language}
            copyable={comp.copyable}
            onOpenLink={onOpenLink}
          >
            {childNodes.length > 0 ? childNodes : null}
          </A2UICollapsibleView>
        );
      }

      case "Toolbar": {
        const leftIds = Array.isArray(comp.leftIds) ? comp.leftIds : [];
        const centerIds = Array.isArray(comp.centerIds) ? comp.centerIds : [];
        const rightIds = Array.isArray(comp.rightIds) ? comp.rightIds : [];
        return (
          <div key={nodeKey} className="a2ui-toolbar" data-border={comp.border ?? "bottom"}>
            {leftIds.length > 0 && (
              <div className="a2ui-toolbar-slot" data-slot="left">
                {leftIds.map((cid) => renderNode(cid, nextVisited, scopePath))}
              </div>
            )}
            {centerIds.length > 0 && (
              <div className="a2ui-toolbar-slot" data-slot="center">
                {centerIds.map((cid) => renderNode(cid, nextVisited, scopePath))}
              </div>
            )}
            {rightIds.length > 0 && (
              <div className="a2ui-toolbar-slot" data-slot="right">
                {rightIds.map((cid) => renderNode(cid, nextVisited, scopePath))}
              </div>
            )}
          </div>
        );
      }

      case "Tabs": {
        const activeVal = txt(comp.value) ?? "";
        const boundPath = bound(comp.value);
        const rawOptions = val<A2UIOption[]>(comp.options);
        const options = Array.isArray(rawOptions) ? rawOptions : [];
        const tabsLockedByReadOnly = readOnly && Boolean(comp.action);
        return (
          <div key={nodeKey} className="a2ui-tabs-wrap">
            <SegmentedCapsule>
              {options.map((opt, idx) => {
                const optValue = coerceA2UIText(opt?.value) ?? String(idx);
                const optLabel = coerceA2UIText(opt?.label) ?? optValue;
                return (
                  <Button
                    key={optValue}
                    variant="capsule"
                    size="small"
                    disabled={tabsLockedByReadOnly && activeVal !== optValue}
                    title={tabsLockedByReadOnly && activeVal !== optValue ? readOnlyActionHint : undefined}
                    aria-pressed={activeVal === optValue}
                    onClick={() => {
                      if (tabsLockedByReadOnly) return;
                      const nextDm = boundPath ? setDataAtPath(dm, boundPath, optValue) : dm;
                      if (boundPath) {
                        latestDataRef.current = nextDm;
                        onDataChange(nextDm);
                      }
                      if (comp.action) {
                        fire(comp.action, nextDm, { value: optValue });
                      }
                    }}
                  >
                    {optLabel}
                    {typeof opt?.count === "number" && (
                      <span className="a2ui-tab-count">{opt.count}</span>
                    )}
                  </Button>
                );
              })}
            </SegmentedCapsule>
          </div>
        );
      }

      case "Divider":
        return (
          <div
            key={nodeKey}
            className={comp.orientation === "vertical" ? "a2ui-divider-v" : "a2ui-divider-h"}
            aria-hidden="true"
          />
        );

      case "Text": {
        const text = txt(comp.text) ?? "";
        const style = comp.clamp
          ? {
              display: "-webkit-box",
              WebkitLineClamp: comp.clamp,
              WebkitBoxOrient: "vertical" as const,
              overflow: "hidden",
            }
          : undefined;
        return (
          <p
            key={nodeKey}
            className="a2ui-text"
            data-variant={comp.variant ?? "body"}
            data-selectable={comp.selectable ? "true" : undefined}
            style={style}
          >
            {text}
          </p>
        );
      }

      case "Badge": {
        const resolvedBadge = badgeVal(comp.label, comp.tone);
        const label = resolvedBadge.label ?? "";
        const tone = resolvedBadge.tone ?? "neutral";
        if (!label) return null;
        return (
          <span key={nodeKey} className="a2ui-badge" data-tone={tone}>
            {label}
          </span>
        );
      }

      case "KeyValue": {
        const rawItems = val<A2UIKeyValueItem[]>(comp.items);
        const items = Array.isArray(rawItems)
          ? rawItems.filter((it): it is A2UIKeyValueItem => Boolean(it && typeof it === "object"))
          : [];
        if (items.length === 0) return null;
        const title = txt(comp.title);
        const subtitle = txt(comp.subtitle);
        const effectiveLayout = resolveEffectiveKeyValueLayout(
          normalizeA2UIKeyValueLayout(comp.layout),
          items,
          { inline },
        );
        const emphasis = comp.emphasis === "metric" ? "metric" : undefined;

        const parsedItems = items.map((item) => {
          const label = coerceA2UIText(item.label) ?? "";
          const rawVal = item.value as unknown;
          const valObj = rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)
            ? (rawVal as Record<string, unknown>)
            : null;
          const value = coerceA2UIText(rawVal) ?? "";
          const tone = normalizeA2UITone(item.tone ?? valObj?.tone ?? valObj?.status);
          const note = coerceA2UIText(item.note)?.trim() || undefined;
          const trend = coerceA2UIText(item.trend)?.trim() || undefined;
          const trendTone = trend ? inferTrendTone(trend, normalizeA2UITone(item.trendTone)) : undefined;
          const icon = typeof item.icon === "string" && item.icon.trim()
            ? (item.icon.trim() as A2UIIconName)
            : undefined;
          return { label, value, tone, note, trend, trendTone, icon, mono: item.mono === true };
        });

        if (effectiveLayout === "list") {
          const hasAnyTone = parsedItems.some((it) => Boolean(it.tone && it.tone !== "neutral"));
          const listPresentation = resolveKeyValueListPresentation(parsedItems);
          return (
            <div
              key={nodeKey}
              className="a2ui-kv"
              data-layout="list"
              data-emphasis={emphasis}
              data-density={listPresentation.density}
              data-has-tones={hasAnyTone ? "true" : undefined}
            >
              {(title || subtitle) && (
                <div className="a2ui-kv-head">
                  {title && <span className="a2ui-kv-head-title">{title}</span>}
                  {subtitle && <span className="a2ui-kv-head-sub">{subtitle}</span>}
                </div>
              )}
              <div className="a2ui-kv-list-rows" role="list">
                {parsedItems.map((item, idx) => {
                  const hasTonedValue = Boolean(item.tone && item.tone !== "neutral" && item.value.length > 0);
                  const itemValueStyle: A2UIKeyValueListValueStyle = hasTonedValue
                    ? listPresentation.valueStyle
                    : "plain";
                  const usePill = itemValueStyle === "pill";
                  const mobileStatus = hasTonedValue && resolveKeyValueListPresentation([item]).valueStyle === "pill";
                  const groups = mobileStatus ? [item.value] : item.value.split(/(\s+[|｜]\s+)/);
                  const labelNode = item.label ? (
                    <span className={item.icon ? "a2ui-kv-label a2ui-kv-label-with-icon" : "a2ui-kv-label"}>
                      {item.icon && <span className="a2ui-kv-icon">{renderGlyph(item.icon, 13)}</span>}
                      <span>{item.label}</span>
                    </span>
                  ) : null;
                  const valueNode = (item.value || item.trend) ? (
                    <span className="a2ui-kv-value-row">
                      {item.value && (
                        <span
                          className="a2ui-kv-value"
                          data-mono={item.mono ? "true" : undefined}
                          data-tone={item.tone}
                          data-pill={usePill ? "true" : undefined}
                          data-value-style={itemValueStyle}
                          data-mobile-status={mobileStatus ? "short" : hasTonedValue ? "detail" : undefined}
                        >
                          {groups.length === 1 ? item.value : groups.map((part, i) => (
                            <span key={i} className={i % 2 ? "a2ui-kv-value-separator" : "a2ui-kv-value-group"}>{part}</span>
                          ))}
                        </span>
                      )}
                      {item.trend && (
                        <span className="a2ui-kv-trend" data-tone={item.trendTone ?? "neutral"}>
                          {item.trend}
                        </span>
                      )}
                    </span>
                  ) : null;
                  return (
                    <div
                      key={`${item.label}-${idx}`}
                      className="a2ui-kv-item"
                      role="listitem"
                      data-tone={item.tone}
                      data-has-note={item.note ? "true" : undefined}
                    >
                      {hasAnyTone && (
                        <span className="a2ui-kv-dot" data-tone={item.tone ?? "neutral"} aria-hidden="true" />
                      )}
                      {listPresentation.density === "compact" ? (
                        <div className="a2ui-kv-row-main">
                          {labelNode}
                          {item.note && <span className="a2ui-kv-note">{item.note}</span>}
                          {valueNode}
                        </div>
                      ) : (
                        <div className="a2ui-kv-row-main">
                          <div className="a2ui-kv-row-head">
                            {labelNode}
                            {valueNode}
                          </div>
                          {item.note && <div className="a2ui-kv-note">{item.note}</div>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }

        const kvBody = (
          <div
            key={title || subtitle ? undefined : nodeKey}
            className="a2ui-kv"
            data-layout={effectiveLayout}
            data-emphasis={emphasis}
          >
            {parsedItems.map((item, idx) => (
              <div key={`${item.label}-${idx}`} className="a2ui-kv-item" data-tone={item.tone}>
                <span className={item.icon ? "a2ui-kv-label a2ui-kv-label-with-icon" : "a2ui-kv-label"}>
                  {item.icon && <span className="a2ui-kv-icon">{renderGlyph(item.icon, 13)}</span>}
                  <span>{item.label}</span>
                </span>
                <span className="a2ui-kv-value-row">
                  <span
                    className="a2ui-kv-value"
                    data-mono={item.mono ? "true" : undefined}
                    data-tone={item.tone}
                  >
                    {item.value}
                  </span>
                  {item.trend && (
                    <span className="a2ui-kv-trend" data-tone={item.trendTone ?? "neutral"}>
                      {item.trend}
                    </span>
                  )}
                </span>
                {item.note && <span className="a2ui-kv-note">{item.note}</span>}
              </div>
            ))}
          </div>
        );

        if (title || subtitle) {
          return (
            <div key={nodeKey} className="a2ui-kv-section">
              <div className="a2ui-kv-caption-head">
                {title && <span className="a2ui-kv-head-title">{title}</span>}
                {subtitle && <span className="a2ui-kv-head-sub">{subtitle}</span>}
              </div>
              {kvBody}
            </div>
          );
        }

        return kvBody;
      }

      case "CodeBlock": {
        const rawCode = val<unknown>(comp.code);
        const code = typeof rawCode === "string"
          ? rawCode
          : rawCode && typeof rawCode === "object"
            ? JSON.stringify(rawCode, null, 2)
            : String(rawCode ?? "");
        const title = txt(comp.title);
        const meta = txt(comp.meta);
        return (
          <A2UICodeBlockView
            key={nodeKey}
            code={code}
            language={comp.language}
            title={title}
            meta={meta}
            copyable={comp.copyable ?? inline}
            maxHeight={comp.maxHeight}
            grow={comp.grow}
            emptyText={coerceA2UIText(comp.emptyText)}
            autoFormat={comp.autoFormat ?? inline}
            showHeaderBar={comp.showHeaderBar ?? inline}
          />
        );
      }

      case "JsonTree": {
        const data = val<unknown>(comp.data);
        if (data === undefined) {
          return (
            <div key={nodeKey} className="a2ui-json-tree">
              <div className="a2ui-empty">
                <span className="a2ui-empty-desc">
                  {coerceA2UIText(comp.emptyText) || tr("输入合法 JSON 后在此展开树形结构", "Enter valid JSON to inspect its tree structure here")}
                </span>
              </div>
            </div>
          );
        }
        return (
          <div key={nodeKey} className="a2ui-json-tree">
            <JsonTreeNode name={coerceA2UIText(comp.rootLabel) || "$"} value={data} path="$" depth={0} />
          </div>
        );
      }

      case "DiffView": {
        const before = txt(comp.before) ?? "";
        const after = txt(comp.after) ?? "";
        const resolvedMode = val(comp.mode);
        const presentation = resolveDiffViewPresentation({
          rawModeSpec: comp.mode,
          resolvedMode,
          defaultMode: comp.defaultMode,
          allowModeSwitch: comp.allowModeSwitch,
          showHeaderBar: comp.showHeaderBar,
          inline,
          scopePath,
        });
        const ignoreWhitespace = Boolean(val<boolean>(comp.ignoreWhitespace));
        const changesOnly = Boolean(val<boolean>(comp.changesOnly));
        return (
          <A2UIDiffView
            key={nodeKey}
            before={before}
            after={after}
            initialMode={presentation.initialMode}
            showHeaderBar={presentation.showHeaderBar}
            allowModeSwitch={presentation.allowModeSwitch}
            ignoreWhitespace={ignoreWhitespace}
            changesOnly={changesOnly}
            beforeLabel={coerceA2UIText(comp.beforeLabel)}
            afterLabel={coerceA2UIText(comp.afterLabel)}
          />
        );
      }

      case "ImageView": {
        const src = txt(comp.src) ?? "";
        const caption = txt(comp.caption);
        const frame = comp.frame ?? "default";
        const footerNodes = (Array.isArray(comp.footerIds) ? comp.footerIds : [])
          .map((cid) => renderNode(cid, nextVisited, scopePath))
          .filter((node): node is Exclude<ReactNode, null | undefined | boolean> => Boolean(node));
        return (
          <div
            key={nodeKey}
            className="a2ui-image-stage"
            data-frame={frame}
            data-has-footer={footerNodes.length > 0 ? "true" : undefined}
          >
            {src ? (
              frame === "qr" ? (
                <div className="a2ui-image-qr-card">
                  <img
                    className="a2ui-image-img"
                    src={src}
                    alt={coerceA2UIText(comp.alt) || tr("二维码", "QR Code")}
                    style={{ width: 224, height: 224 }}
                  />
                </div>
              ) : (
                <img
                  className="a2ui-image-img"
                  src={src}
                  alt={coerceA2UIText(comp.alt) || tr("预览图片", "Preview image")}
                  data-fit={comp.fit ?? "contain"}
                  style={{
                    ...(comp.maxHeight ? { maxHeight: comp.maxHeight } : {}),
                    ...(comp.fit ? { objectFit: comp.fit } : {}),
                  }}
                />
              )
            ) : (
              <div className="a2ui-empty">
                <div className="a2ui-empty-icon">{renderGlyph(frame === "qr" ? "qr" : "image")}</div>
                <div className="a2ui-empty-desc">{coerceA2UIText(comp.emptyText) || tr("暂无预览图片", "No preview image")}</div>
              </div>
            )}
            {caption && <div className="a2ui-image-caption">{caption}</div>}
            {footerNodes.length > 0 && (
              <div className="a2ui-stage-footer">{footerNodes}</div>
            )}
          </div>
        );
      }

      case "List": {
        const rawItems = val<A2UIListItem[]>(comp.items);
        const items = Array.isArray(rawItems)
          ? rawItems.filter((it): it is A2UIListItem => Boolean(it && typeof it === "object"))
          : [];
        const selectedId = txt(comp.selectedId) ?? "";
        const boundSelected = bound(comp.selectedId);

        const selectItem = (item: A2UIListItem) => {
          if (readOnly) return;
          const nextDm = boundSelected ? setDataAtPath(dm, boundSelected, item.id) : dm;
          if (boundSelected) {
            latestDataRef.current = nextDm;
            onDataChange(nextDm);
          }
          if (comp.selectAction) {
            fire(comp.selectAction, nextDm, { id: item.id, item });
          }
        };

        const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
          if (readOnly || !comp.keyboardNav || items.length === 0) return;
          const curIdx = Math.max(0, items.findIndex((it) => it.id === selectedId));
          if (e.key === "ArrowDown") {
            e.preventDefault();
            const next = items[(curIdx + 1) % items.length];
            if (next) selectItem(next);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            const prev = items[(curIdx - 1 + items.length) % items.length];
            if (prev) selectItem(prev);
          } else if (e.key === "Enter" && comp.activateAction) {
            e.preventDefault();
            const current = items[curIdx];
            if (current) {
              fire(comp.activateAction, dm, { id: current.id, item: current });
            }
          }
        };

        if (items.length === 0) {
          const emptyDesc = coerceA2UIText(comp.emptyDescription);
          return (
            <div key={nodeKey} className="a2ui-empty">
              <div className="a2ui-empty-icon">{renderGlyph("clipboard")}</div>
              <div className="a2ui-empty-title">{coerceA2UIText(comp.emptyTitle) || tr("暂无记录", "No items")}</div>
              {emptyDesc && <div className="a2ui-empty-desc">{emptyDesc}</div>}
            </div>
          );
        }

        return (
          <div
            key={nodeKey}
            className="a2ui-list"
            role="listbox"
            tabIndex={comp.keyboardNav ? 0 : undefined}
            onKeyDown={handleKeyDown}
          >
            {items.map((item, idx) => {
              const itemId = coerceA2UIText(item.id) ?? `${comp.id}-item-${idx}`;
              const selected = itemId === selectedId || Boolean(item.active);
              const itemTitle = coerceA2UIText(item.title) ?? "";
              const itemSubtitle = coerceA2UIText(item.subtitle);
              const itemMeta = coerceA2UIText(item.meta);
              const itemBadge = coerceA2UIBadge(item.badge, item.badgeTone);
              const thumbnailSrc = typeof item.thumbnailSrc === "string" ? item.thumbnailSrc : undefined;
              return (
                <button
                  key={itemId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="a2ui-list-row"
                  data-selected={selected ? "true" : undefined}
                  onClick={() => selectItem(item)}
                  onDoubleClick={() => {
                    if (!readOnly && comp.activateAction) {
                      fire(comp.activateAction, dm, { id: itemId, item });
                    }
                  }}
                >
                  <span className="a2ui-list-icon" aria-hidden="true">
                    {thumbnailSrc ? (
                      <img src={thumbnailSrc} alt="" />
                    ) : (
                      renderGlyph(item.icon)
                    )}
                  </span>
                  <span className="a2ui-list-copy">
                    <span className="a2ui-list-title">{itemTitle}</span>
                    <span className="a2ui-list-sub">
                      {itemSubtitle && <span>{itemSubtitle}</span>}
                      {itemMeta && <span style={{ marginLeft: "auto", fontVariantNumeric: "tabular-nums" }}>{itemMeta}</span>}
                    </span>
                  </span>
                  {itemBadge.label && (
                    <span className="a2ui-badge" data-tone={itemBadge.tone ?? "neutral"}>
                      {itemBadge.label}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        );
      }

      case "Callout": {
        const tone = normalizeA2UICalloutTone(val(comp.tone));
        const title = txt(comp.title);
        const message = txt(comp.message) ?? "";
        const actionLabel = txt(comp.actionLabel);
        return (
          <div key={nodeKey} className="a2ui-callout" data-tone={tone} role={tone === "danger" ? "alert" : "status"}>
            <div className="a2ui-callout-copy">
              {title && <div className="a2ui-callout-title">{title}</div>}
              <div>{message}</div>
            </div>
            {actionLabel && comp.action && (() => {
              const resolvedState = resolveActionState?.(comp.action, dm, scopePath);
              const blockedByReadOnly = readOnly && !isSafeReadOnlyAction(comp.action, dm, scopePath);
              const disabled = busy || blockedByReadOnly || Boolean(resolvedState?.disabled);
              const label = resolvedState?.labelOverride ?? actionLabel;
              const effectiveKind = resolvedState?.actionKind ?? classifyInlineA2UIAction(comp.action.name);
              const linkHref = !disabled
                ? resolveA2UIActionBrowserHref(comp.action, dm, scopePath, resolvedState?.href)
                : undefined;
              const glyph = resolveButtonGlyph(effectiveKind, label, inline);
              const disabledTitle = blockedByReadOnly ? readOnlyActionHint : resolvedState?.title;
              const tooltipContent = !disabled && resolvedState?.tooltip
                ? renderActionTooltipContent(resolvedState.tooltip)
                : (disabled && disabledTitle ? disabledTitle : null);
              const renderBtn = (anchorProps?: Record<string, unknown>) => (
                <Button
                  {...anchorProps}
                  variant="capsule"
                  size="small"
                  disabled={disabled}
                  title={tooltipContent ? undefined : disabledTitle}
                  data-action-kind={effectiveKind !== "other" ? effectiveKind : undefined}
                  data-browser-link-href={linkHref}
                  onClick={() => fire(comp.action!)}
                >
                  {glyph}
                  <span>{label}</span>
                </Button>
              );
              return tooltipContent ? (
                <Tooltip
                  className="a2ui-action-tooltip-anchor"
                  content={tooltipContent}
                  placement="up"
                  delay={240}
                  renderAnchor={(props) => renderBtn(props as Record<string, unknown>)}
                />
              ) : renderBtn();
            })()}
          </div>
        );
      }

      case "EmptyState": {
        const title = txt(comp.title) ?? "";
        const desc = txt(comp.description);
        const actionLabel = txt(comp.actionLabel);
        return (
          <div key={nodeKey} className="a2ui-empty" data-standalone="true">
            <div className="a2ui-empty-icon">{renderGlyph(comp.icon)}</div>
            <div className="a2ui-empty-title">{title}</div>
            {desc && <div className="a2ui-empty-desc">{desc}</div>}
            {actionLabel && comp.action && (() => {
              const resolvedState = resolveActionState?.(comp.action, dm, scopePath);
              const blockedByReadOnly = readOnly && !isSafeReadOnlyAction(comp.action, dm, scopePath);
              const disabled = busy || blockedByReadOnly || Boolean(resolvedState?.disabled);
              const label = resolvedState?.labelOverride ?? actionLabel;
              const effectiveKind = resolvedState?.actionKind ?? classifyInlineA2UIAction(comp.action.name);
              const linkHref = !disabled
                ? resolveA2UIActionBrowserHref(comp.action, dm, scopePath, resolvedState?.href)
                : undefined;
              const glyph = resolveButtonGlyph(effectiveKind, label, inline);
              const disabledTitle = blockedByReadOnly ? readOnlyActionHint : resolvedState?.title;
              const tooltipContent = !disabled && resolvedState?.tooltip
                ? renderActionTooltipContent(resolvedState.tooltip)
                : (disabled && disabledTitle ? disabledTitle : null);
              const renderBtn = (anchorProps?: Record<string, unknown>) => (
                <Button
                  {...anchorProps}
                  variant="capsule"
                  size="small"
                  disabled={disabled}
                  title={tooltipContent ? undefined : disabledTitle}
                  data-action-kind={effectiveKind !== "other" ? effectiveKind : undefined}
                  data-browser-link-href={linkHref}
                  onClick={() => fire(comp.action!)}
                >
                  {glyph}
                  <span>{label}</span>
                </Button>
              );
              return tooltipContent ? (
                <Tooltip
                  className="a2ui-action-tooltip-anchor"
                  content={tooltipContent}
                  placement="up"
                  delay={240}
                  renderAnchor={(props) => renderBtn(props as Record<string, unknown>)}
                />
              ) : renderBtn();
            })()}
          </div>
        );
      }

      case "TextField": {
        const textVal = txt(comp.value) ?? "";
        const fieldLabel = txt(comp.label);
        const placeholder = coerceA2UIText(comp.placeholder);
        const disabled = Boolean(val<boolean>(comp.disabled));
        const errorMsg = txt(comp.error);
        const boundPath = bound(comp.value);
        const isSearch = comp.inputType === "search";
        const isPassword = comp.inputType === "password";

        const updateVal = (nextVal: string) => {
          if (readOnly) return;
          const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextVal) : dm;
          if (boundPath) {
            latestDataRef.current = nextDm;
            onDataChange(nextDm);
          }
          if (comp.changeAction) {
            fireDebounced(comp.changeAction, nextDm, comp.debounceMs ?? 80, { value: nextVal });
          }
        };

        const inputNode = (
          <TextField
            type={isSearch ? "text" : (comp.inputType ?? "text")}
            value={textVal}
            disabled={disabled}
            readOnly={readOnly}
            aria-invalid={errorMsg ? true : undefined}
            autoFocus={!readOnly && comp.autoFocus}
            autoComplete={isPassword ? "new-password" : undefined}
            placeholder={placeholder}
            spellCheck={false}
            style={comp.mono ? { fontFamily: "var(--keyline-font-mono)" } : undefined}
            onChange={(e) => updateVal(e.target.value)}
            onKeyDown={(e) => {
              if (!readOnly && e.key === "Enter" && comp.submitAction && !disabled) {
                e.preventDefault();
                fire(comp.submitAction, latestDataRef.current, { value: textVal });
              }
            }}
          />
        );

        if (isSearch) {
          const searchBox = (
            <div key={fieldLabel || errorMsg || comp.grow ? undefined : nodeKey} className="a2ui-search-box" data-invalid={errorMsg ? "true" : undefined}>
              <span className="a2ui-search-icon" aria-hidden="true">{renderGlyph("search")}</span>
              {inputNode}
              {comp.clearable && textVal && !disabled && !readOnly && (
                <Tooltip className="a2ui-search-clear-anchor" content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="a2ui-search-clear"
                    aria-label={tr("清空搜索", "Clear search")}
                    onClick={() => updateVal("")}
                  >
                    ×
                  </button>
                )} />
              )}
            </div>
          );
          if (!fieldLabel && !errorMsg && !comp.grow) {
            return searchBox;
          }
          return (
            <div key={nodeKey} className={`a2ui-field-wrap${comp.grow ? " a2ui-grow" : ""}`} data-invalid={errorMsg ? "true" : undefined}>
              {fieldLabel && <label className="a2ui-field-label">{fieldLabel}</label>}
              {searchBox}
              {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
            </div>
          );
        }

        const fieldInput = comp.clearable && textVal && !disabled && !readOnly ? (
          <div className="a2ui-input-clearable-wrap">
            {inputNode}
            <Tooltip className="a2ui-search-clear-anchor" content={tr("清空输入", "Clear input")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="a2ui-search-clear"
                aria-label={tr("清空输入", "Clear input")}
                onClick={() => updateVal("")}
              >
                ×
              </button>
            )} />
          </div>
        ) : inputNode;

        return (
          <div key={nodeKey} className={`a2ui-field-wrap${comp.grow ? " a2ui-grow" : ""}`} data-invalid={errorMsg ? "true" : undefined}>
            {fieldLabel && <label className="a2ui-field-label">{fieldLabel}</label>}
            {fieldInput}
            {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
          </div>
        );
      }

      case "TextArea": {
        const textVal = txt(comp.value) ?? "";
        const label = txt(comp.label);
        const meta = txt(comp.meta);
        const placeholder = coerceA2UIText(comp.placeholder);
        const disabled = Boolean(val<boolean>(comp.disabled));
        const errorMsg = txt(comp.error);
        const boundPath = bound(comp.value);

        return (
          <div key={nodeKey} className={`a2ui-field-wrap${comp.grow ? " a2ui-grow" : ""}`} data-invalid={errorMsg ? "true" : undefined}>
            {(label || meta) && (
              <div className="a2ui-field-header">
                {label && <label className="a2ui-field-label">{label}</label>}
                {meta && <span className="a2ui-field-meta">{meta}</span>}
              </div>
            )}
            <textarea
              className="a2ui-textarea"
              rows={comp.rows ?? 5}
              readOnly={comp.readOnly || readOnly}
              disabled={disabled}
              aria-invalid={errorMsg ? true : undefined}
              spellCheck={false}
              data-mono={comp.mono ? "true" : undefined}
              data-grow={comp.grow ? "true" : undefined}
              value={textVal}
              placeholder={placeholder}
              onChange={(e) => {
                if (readOnly) return;
                const nextVal = e.target.value;
                const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextVal) : dm;
                if (boundPath) {
                  latestDataRef.current = nextDm;
                  onDataChange(nextDm);
                }
                if (comp.changeAction) {
                  fireDebounced(comp.changeAction, nextDm, comp.debounceMs ?? 90, { value: nextVal });
                }
              }}
            />
            {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
          </div>
        );
      }

      case "Select": {
        const isMulti = comp.multiple === true;
        const isEnhanced = isMulti || comp.searchable === true;
        const fieldLabel = txt(comp.label);
        const disabled = Boolean(val<boolean>(comp.disabled)) || readOnly;
        const errorMsg = txt(comp.error);
        const rawOptions = val<A2UIOption[]>(comp.options);
        const options = Array.isArray(rawOptions) ? rawOptions : [];
        const wrapField = Boolean(comp.showLabel || errorMsg || comp.grow);

        if (isEnhanced) {
          const multiSource = comp.values !== undefined ? comp.values : comp.value;
          const rawMulti = isMulti ? val<unknown>(multiSource) : undefined;
          const selectedValues = Array.isArray(rawMulti) ? rawMulti.map((v) => String(v)) : [];
          const singleVal = !isMulti ? (txt(comp.value) ?? "") : "";
          const boundPath = isMulti ? bound(multiSource) : bound(comp.value);

          const enhancedNode = (
            <A2UISelectPopoverView
              key={wrapField ? undefined : nodeKey}
              options={options}
              multiple={isMulti}
              searchable={comp.searchable === true}
              clearable={comp.clearable === true}
              value={singleVal}
              values={selectedValues}
              placeholder={coerceA2UIText(comp.placeholder)}
              searchPlaceholder={coerceA2UIText(comp.searchPlaceholder)}
              ariaLabel={fieldLabel || tr("选择", "Select")}
              disabled={disabled}
              invalid={Boolean(errorMsg)}
              onSelectSingle={(nextVal) => {
                const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextVal) : dm;
                if (boundPath) {
                  latestDataRef.current = nextDm;
                  onDataChange(nextDm);
                }
                if (comp.changeAction) {
                  fire(comp.changeAction, nextDm, { value: nextVal });
                }
              }}
              onToggleMulti={(nextValues, toggled, checked) => {
                const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextValues) : dm;
                if (boundPath) {
                  latestDataRef.current = nextDm;
                  onDataChange(nextDm);
                }
                if (comp.changeAction) {
                  fire(comp.changeAction, nextDm, { values: nextValues, toggled, checked });
                }
              }}
              onClear={() => {
                const emptyVal = isMulti ? [] : "";
                const nextDm = boundPath ? setDataAtPath(dm, boundPath, emptyVal) : dm;
                if (boundPath) {
                  latestDataRef.current = nextDm;
                  onDataChange(nextDm);
                }
                if (comp.changeAction) {
                  fire(comp.changeAction, nextDm, isMulti ? { values: [] } : { value: "" });
                }
              }}
            />
          );
          if (!wrapField) return enhancedNode;
          return (
            <div key={nodeKey} className={`a2ui-field-wrap${comp.grow ? " a2ui-grow" : ""}`} data-invalid={errorMsg ? "true" : undefined}>
              {comp.showLabel && fieldLabel && <label className="a2ui-field-label">{fieldLabel}</label>}
              {enhancedNode}
              {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
            </div>
          );
        }

        const singleVal = txt(comp.value) ?? "";
        const boundPath = bound(comp.value);
        const selectedLabel = coerceA2UIText(options.find((o) => o?.value === singleVal)?.label) ?? singleVal;
        const selectNode = (
          <CapsuleSelect
            key={wrapField ? undefined : nodeKey}
            variant="compact"
            value={singleVal}
            disabled={disabled}
            aria-invalid={errorMsg ? true : undefined}
            selectedLabel={selectedLabel}
            aria-label={fieldLabel || tr("选择", "Select")}
            onChange={(e) => {
              const nextVal = e.target.value;
              const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextVal) : dm;
              if (boundPath) {
                latestDataRef.current = nextDm;
                onDataChange(nextDm);
              }
              if (comp.changeAction) {
                fire(comp.changeAction, nextDm, { value: nextVal });
              }
            }}
          >
            {options.map((opt, idx) => {
              const optValue = coerceA2UIText(opt?.value) ?? String(idx);
              const optLabel = coerceA2UIText(opt?.label) ?? optValue;
              return <option key={optValue} value={optValue}>{optLabel}</option>;
            })}
          </CapsuleSelect>
        );
        if (!wrapField) return selectNode;
        return (
          <div key={nodeKey} className={`a2ui-field-wrap${comp.grow ? " a2ui-grow" : ""}`} data-invalid={errorMsg ? "true" : undefined}>
            {comp.showLabel && fieldLabel && <label className="a2ui-field-label">{fieldLabel}</label>}
            {selectNode}
            {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
          </div>
        );
      }

      case "Switch": {
        const checked = Boolean(val<boolean>(comp.checked));
        const label = txt(comp.label);
        const disabled = Boolean(val<boolean>(comp.disabled)) || readOnly;
        const errorMsg = txt(comp.error);
        const boundPath = bound(comp.checked);
        const switchNode = (
          <label key={errorMsg ? undefined : nodeKey} className="a2ui-switch-label" data-disabled={disabled ? "true" : undefined}>
            <Switch
              checked={checked}
              disabled={disabled}
              aria-invalid={errorMsg ? true : undefined}
              aria-label={label || tr("开关", "Toggle")}
              onChange={(e) => {
                const nextVal = e.target.checked;
                const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextVal) : dm;
                if (boundPath) {
                  latestDataRef.current = nextDm;
                  onDataChange(nextDm);
                }
                if (comp.changeAction) {
                  fire(comp.changeAction, nextDm, { checked: nextVal });
                }
              }}
            />
            {label && <span>{label}</span>}
          </label>
        );
        if (!errorMsg) return switchNode;
        return (
          <div key={nodeKey} className="a2ui-field-wrap" data-invalid="true">
            {switchNode}
            <div className="a2ui-field-error" role="alert">{errorMsg}</div>
          </div>
        );
      }

      case "CheckboxGroup": {
        const rawVals = val<string[]>(comp.values);
        const selected = Array.isArray(rawVals) ? rawVals.map((v) => String(v)) : [];
        const selectedSet = new Set(selected);
        const rawOptions = val<A2UIOption[]>(comp.options);
        const options = Array.isArray(rawOptions) ? rawOptions : [];
        const label = txt(comp.label);
        const disabled = Boolean(val<boolean>(comp.disabled)) || readOnly;
        const errorMsg = txt(comp.error);
        const boundPath = bound(comp.values);

        return (
          <div
            key={nodeKey}
            className="a2ui-field-wrap"
            role="group"
            aria-label={label || undefined}
            data-invalid={errorMsg ? "true" : undefined}
          >
            {label && <span className="a2ui-field-label">{label}</span>}
            <div className="a2ui-choice-group" data-dir={comp.direction ?? "vertical"}>
              {options.map((opt, idx) => {
                const optValue = coerceA2UIText(opt?.value) ?? String(idx);
                const optLabel = coerceA2UIText(opt?.label) ?? optValue;
                const isChecked = selectedSet.has(optValue);
                return (
                  <label key={optValue} className="a2ui-choice-item" data-disabled={disabled ? "true" : undefined}>
                    <input
                      type="checkbox"
                      className="keyline-checkbox"
                      checked={isChecked}
                      disabled={disabled}
                      onChange={(e) => {
                        const nowChecked = e.target.checked;
                        const nextValues = nowChecked
                          ? (selectedSet.has(optValue) ? selected : [...selected, optValue])
                          : selected.filter((v) => v !== optValue);
                        const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextValues) : dm;
                        if (boundPath) {
                          latestDataRef.current = nextDm;
                          onDataChange(nextDm);
                        }
                        if (comp.changeAction) {
                          fire(comp.changeAction, nextDm, {
                            values: nextValues,
                            toggled: optValue,
                            checked: nowChecked,
                          });
                        }
                      }}
                    />
                    <span className="a2ui-choice-label">{optLabel}</span>
                    {typeof opt?.count === "number" && (
                      <span className="a2ui-tab-count">{opt.count}</span>
                    )}
                  </label>
                );
              })}
            </div>
            {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
          </div>
        );
      }

      case "RadioGroup": {
        const currentVal = txt(comp.value) ?? "";
        const rawOptions = val<A2UIOption[]>(comp.options);
        const options = Array.isArray(rawOptions) ? rawOptions : [];
        const label = txt(comp.label);
        const disabled = Boolean(val<boolean>(comp.disabled)) || readOnly;
        const errorMsg = txt(comp.error);
        const boundPath = bound(comp.value);
        const radioName = `${surface.surfaceId}-${nodeKey}`;

        return (
          <div
            key={nodeKey}
            className="a2ui-field-wrap"
            role="radiogroup"
            aria-label={label || undefined}
            data-invalid={errorMsg ? "true" : undefined}
          >
            {label && <span className="a2ui-field-label">{label}</span>}
            <div className="a2ui-choice-group" data-dir={comp.direction ?? "vertical"}>
              {options.map((opt, idx) => {
                const optValue = coerceA2UIText(opt?.value) ?? String(idx);
                const optLabel = coerceA2UIText(opt?.label) ?? optValue;
                return (
                  <label key={optValue} className="a2ui-choice-item" data-disabled={disabled ? "true" : undefined}>
                    <input
                      type="radio"
                      className="a2ui-radio"
                      name={radioName}
                      value={optValue}
                      checked={currentVal === optValue}
                      disabled={disabled}
                      onChange={() => {
                        const nextDm = boundPath ? setDataAtPath(dm, boundPath, optValue) : dm;
                        if (boundPath) {
                          latestDataRef.current = nextDm;
                          onDataChange(nextDm);
                        }
                        if (comp.changeAction) {
                          fire(comp.changeAction, nextDm, { value: optValue });
                        }
                      }}
                    />
                    <span className="a2ui-choice-label">{optLabel}</span>
                    {typeof opt?.count === "number" && (
                      <span className="a2ui-tab-count">{opt.count}</span>
                    )}
                  </label>
                );
              })}
            </div>
            {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
          </div>
        );
      }

      case "Slider": {
        const min = typeof comp.min === "number" && Number.isFinite(comp.min) ? comp.min : 0;
        const rawMax = typeof comp.max === "number" && Number.isFinite(comp.max) ? comp.max : 100;
        const max = rawMax > min ? rawMax : min + 100;
        const step = typeof comp.step === "number" && Number.isFinite(comp.step) && comp.step > 0 ? comp.step : 1;
        const rawVal = Number(val<number>(comp.value));
        const sliderVal = Number.isFinite(rawVal) ? Math.max(min, Math.min(max, rawVal)) : min;
        const label = txt(comp.label);
        const unit = coerceA2UIText(comp.unit) ?? "";
        const disabled = Boolean(val<boolean>(comp.disabled)) || readOnly;
        const errorMsg = txt(comp.error);
        const showValue = comp.showValue !== false;
        const boundPath = bound(comp.value);

        return (
          <div key={nodeKey} className="a2ui-field-wrap" data-invalid={errorMsg ? "true" : undefined}>
            {(label || showValue) && (
              <div className="a2ui-field-header">
                {label ? <label className="a2ui-field-label">{label}</label> : <span />}
                {showValue && <span className="a2ui-field-meta">{sliderVal}{unit}</span>}
              </div>
            )}
            <input
              type="range"
              className="a2ui-slider-input"
              min={min}
              max={max}
              step={step}
              value={sliderVal}
              disabled={disabled}
              aria-label={label || tr("滑动调节", "Slider")}
              aria-invalid={errorMsg ? true : undefined}
              onChange={(e) => {
                const nextNum = Number(e.target.value);
                if (!Number.isFinite(nextNum)) return;
                const nextDm = boundPath ? setDataAtPath(dm, boundPath, nextNum) : dm;
                if (boundPath) {
                  latestDataRef.current = nextDm;
                  onDataChange(nextDm);
                }
                if (comp.changeAction) {
                  fireDebounced(comp.changeAction, nextDm, comp.debounceMs ?? 60, { value: nextNum });
                }
              }}
            />
            {errorMsg && <div className="a2ui-field-error" role="alert">{errorMsg}</div>}
          </div>
        );
      }

      case "Button": {
        const rawLabel = txt(comp.label) ?? "";
        const rawMenu = comp.menu !== undefined ? val<A2UIMenuItem[]>(comp.menu) : undefined;
        const menuItems = Array.isArray(rawMenu)
          ? rawMenu.filter((it): it is A2UIMenuItem => Boolean(it && typeof it === "object" && it.action && typeof it.action.name === "string"))
          : [];
        const disabledBase = Boolean(val<boolean>(comp.disabled)) || busy;

        if (menuItems.length > 0) {
          return (
            <A2UIMenuButtonView
              key={nodeKey}
              label={rawLabel}
              variant={comp.variant ?? "glass"}
              size={comp.size ?? "small"}
              tone={comp.tone ?? "default"}
              icon={comp.icon}
              disabled={disabledBase || readOnly}
              tooltip={readOnly ? readOnlyActionHint : compTooltip}
              items={menuItems}
              onSelect={(item) => fire(item.action)}
            />
          );
        }

        if (!comp.action || typeof comp.action.name !== "string") return null;
        const resolvedState = resolveActionState?.(comp.action, dm, scopePath);
        const blockedByReadOnly = readOnly && !isSafeReadOnlyAction(comp.action, dm, scopePath);
        const label = resolvedState?.labelOverride ?? rawLabel;
        const disabled = disabledBase || blockedByReadOnly || Boolean(resolvedState?.disabled);
        const effectiveKind = resolvedState?.actionKind ?? classifyInlineA2UIAction(comp.action.name);
        const linkHref = !disabled
          ? resolveA2UIActionBrowserHref(comp.action, dm, scopePath, resolvedState?.href)
          : undefined;
        const glyph = comp.icon ? renderGlyph(comp.icon, 13) : resolveButtonGlyph(effectiveKind, label, inline);
        const disabledTitle = blockedByReadOnly ? readOnlyActionHint : resolvedState?.title;
        const tooltipContent = !disabled && resolvedState?.tooltip
          ? renderActionTooltipContent(resolvedState.tooltip)
          : (disabled && disabledTitle ? disabledTitle : (compTooltip ?? null));
        const renderBtn = (anchorProps?: Record<string, unknown>) => (
          <Button
            {...anchorProps}
            key={tooltipContent ? undefined : nodeKey}
            variant={comp.variant ?? "capsule"}
            size={comp.size ?? "small"}
            disabled={disabled}
            title={tooltipContent ? undefined : disabledTitle}
            data-action-kind={effectiveKind !== "other" ? effectiveKind : undefined}
            data-browser-link-href={linkHref}
            className={comp.tone === "danger" ? "a2ui-btn-danger" : undefined}
            onClick={() => fire(comp.action!)}
          >
            {glyph}
            <span>{label}</span>
          </Button>
        );
        if (tooltipContent) {
          return (
            <Tooltip
              key={nodeKey}
              className="a2ui-action-tooltip-anchor"
              content={tooltipContent}
              placement="up"
              delay={240}
              renderAnchor={(props) => renderBtn(props as Record<string, unknown>)}
            />
          );
        }
        return renderBtn();
      }

      case "FileDrop": {
        const label = txt(comp.label);
        const hint = txt(comp.hint);
        const previewSrc = txt(comp.previewSrc);
        const footerNodes = (Array.isArray(comp.footerIds) ? comp.footerIds : [])
          .map((cid) => renderNode(cid, nextVisited, scopePath))
          .filter((node): node is Exclude<ReactNode, null | undefined | boolean> => Boolean(node));
        if (readOnly) {
          return (
            <div key={nodeKey} className="a2ui-image-stage" data-readonly="true">
              {previewSrc ? (
                <img className="a2ui-image-img" src={previewSrc} alt={label || tr("预览图片", "Preview image")} />
              ) : (
                <div className="a2ui-empty" style={{ padding: "18px 12px" }}>
                  <div className="a2ui-empty-title">{label || tr("文件区域", "File area")}</div>
                  <div className="a2ui-empty-desc">{tr("只读快照暂不支持上传文件", "File uploads are disabled in read-only snapshots")}</div>
                </div>
              )}
              {footerNodes.length > 0 && <div className="a2ui-stage-footer">{footerNodes}</div>}
            </div>
          );
        }
        return (
          <A2UIFileDropView
            key={nodeKey}
            rememberDrop={rememberDrop}
            pickHistory={pickHistory}
            accept={comp.accept}
            label={label}
            hint={hint}
            previewSrc={previewSrc}
            pickNativeImage={comp.pickNativeImage}
            multiple={comp.multiple}
            maxFiles={comp.maxFiles}
            maxBytes={comp.maxBytes}
            extractTables={comp.extractTables}
            extensions={comp.extensions}
            clearLabel={coerceA2UIText(comp.clearLabel)}
            onClear={comp.clearAction ? () => fire(comp.clearAction!, dm) : undefined}
            footer={footerNodes.length > 0 ? footerNodes : undefined}
            onFileData={(payload) => fire(comp.action, dm, payload)}
          />
        );
      }

      case "Table": {
        const rawColumns = val<A2UITableColumn[]>(comp.columns);
        const columns = Array.isArray(rawColumns)
          ? rawColumns.filter((c): c is A2UITableColumn => Boolean(c && typeof c === "object" && typeof c.key === "string"))
          : [];
        const rawRows = val<Record<string, unknown>[]>(comp.rows);
        const rows = Array.isArray(rawRows)
          ? rawRows.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && !Array.isArray(r)))
          : [];
        const boundSelectedId = bound(comp.selectedId);
        const selectable = comp.selectable === true || comp.selectedIds !== undefined;
        const rawSelectedIds = val<string[]>(comp.selectedIds);
        const selectedIds = Array.isArray(rawSelectedIds) ? rawSelectedIds.map((v) => String(v)) : [];
        const boundSelectedIds = bound(comp.selectedIds);
        const pageSize = typeof comp.pageSize === "number" && Number.isFinite(comp.pageSize) && comp.pageSize >= 1
          ? Math.floor(comp.pageSize)
          : undefined;

        return (
          <A2UITableView
            key={nodeKey}
            columns={columns}
            rows={rows}
            selectedId={txt(comp.selectedId)}
            selectable={!readOnly && selectable}
            selectedIds={selectedIds}
            pageSize={pageSize}
            rowHeight={typeof comp.rowHeight === "number" && Number.isFinite(comp.rowHeight) && comp.rowHeight >= 1
              ? comp.rowHeight
              : undefined}
            searchable={comp.searchable}
            sortable={comp.sortable}
            searchPlaceholder={coerceA2UIText(comp.searchPlaceholder)}
            emptyText={coerceA2UIText(comp.emptyText)}
            maxHeight={comp.maxHeight}
            grow={comp.grow}
            busy={busy}
            onOpenLink={onOpenLink}
            onRowClick={!readOnly && comp.rowAction ? (row, index) => {
              const rowId = typeof row.id === "string" || typeof row.id === "number" ? String(row.id) : undefined;
              const nextDm = boundSelectedId && rowId !== undefined ? setDataAtPath(dm, boundSelectedId, rowId) : dm;
              if (boundSelectedId && rowId !== undefined) {
                latestDataRef.current = nextDm;
                onDataChange(nextDm);
              }
              fire(comp.rowAction!, nextDm, { row, index });
            } : undefined}
            onSelectionChange={!readOnly && selectable ? (nextIds, selectedRows) => {
              const nextDm = boundSelectedIds ? setDataAtPath(dm, boundSelectedIds, nextIds) : dm;
              if (boundSelectedIds) {
                latestDataRef.current = nextDm;
                onDataChange(nextDm);
              }
              if (comp.selectAction) {
                fire(comp.selectAction, nextDm, { selectedIds: nextIds, selectedRows });
              }
            } : undefined}
            onCellAction={readOnly ? undefined : (spec, row, index, column) => {
              fire(spec, dm, { row, index, column });
            }}
            resolveCellActionHref={(spec, row) => resolveA2UIActionBrowserHref(
              spec,
              dm,
              scopePath,
              resolveActionState?.(spec, dm, scopePath)?.href,
              { row },
            )}
          />
        );
      }

      case "Chart": {
        const spec = val<string | Record<string, unknown>>(comp.spec);
        const title = txt(comp.title);
        return (
          <A2UIChartView
            key={nodeKey}
            kind={comp.kind}
            spec={spec}
            title={title}
            height={comp.height}
            selectPoints={selectChartPoints}
          />
        );
      }

      case "Markdown": {
        const content = txt(comp.content) ?? "";
        return (
          <A2UIMarkdownView
            key={nodeKey}
            content={content}
            compact={comp.compact}
            maxHeight={comp.maxHeight}
            onOpenLink={onOpenLink}
          />
        );
      }

      case "Progress": {
        const rawVal = Number(val<number>(comp.value) ?? 0);
        const max = typeof comp.max === "number" && comp.max > 0 ? comp.max : 100;
        const pct = Math.max(0, Math.min(100, Number.isFinite(rawVal) ? (rawVal / max) * 100 : 0));
        const label = txt(comp.label);
        const detail = txt(comp.detail);
        const tone = normalizeA2UITone(val(comp.tone)) ?? "accent";
        return (
          <div key={nodeKey} className="a2ui-progress">
            {(label || detail) && (
              <div className="a2ui-progress-head">
                <span className="a2ui-progress-label">{label ?? ""}</span>
                <span className="a2ui-progress-detail">{detail ?? `${Math.round(pct)}%`}</span>
              </div>
            )}
            <div className="a2ui-progress-track" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
              <div className="a2ui-progress-fill" data-tone={tone} style={{ width: `${pct}%` }} />
            </div>
          </div>
        );
      }

      case "Timeline": {
        const rawItems = val<A2UITimelineItem[]>(comp.items);
        const items = Array.isArray(rawItems)
          ? rawItems.filter((it): it is A2UITimelineItem => Boolean(it && typeof it === "object"))
          : [];
        if (items.length === 0) {
          return (
            <div key={nodeKey} className="a2ui-empty" style={{ padding: "16px 12px" }}>
              <span className="a2ui-empty-desc">{coerceA2UIText(comp.emptyText) || tr("暂无时间线记录", "No timeline events")}</span>
            </div>
          );
        }
        return (
          <ol key={nodeKey} className="a2ui-timeline">
            {items.map((item, idx) => {
              const itemId = coerceA2UIText(item.id) ?? `${comp.id}-tl-${idx}`;
              const itemTitle = coerceA2UIText(item.title) ?? "";
              const itemTime = coerceA2UIText(item.time);
              const itemDetail = coerceA2UIText(item.detail);
              return (
                <li key={itemId} className="a2ui-timeline-item" data-status={item.status ?? "ok"}>
                  <span className="a2ui-timeline-dot" aria-hidden="true" />
                  <div className="a2ui-timeline-body">
                    <div className="a2ui-timeline-head">
                      <span className="a2ui-timeline-title">{itemTitle}</span>
                      {itemTime && <time className="a2ui-timeline-time">{itemTime}</time>}
                    </div>
                    {itemDetail && <div className="a2ui-timeline-detail">{itemDetail}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
        );
      }
      case "ToolEmbed": {
        const resolvedTitle = txt(comp.title);
        const resolvedSubtitle = txt(comp.subtitle);
        const embedSpec: A2UIToolEmbedSpec = {
          toolId: comp.toolId,
          ...(comp.embedId ? { embedId: comp.embedId } : {}),
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          ...(resolvedSubtitle ? { subtitle: resolvedSubtitle } : {}),
          ...(comp.projectId ? { projectId: comp.projectId } : {}),
          ...(comp.input ? { input: comp.input } : {}),
          ...(comp.summary ? { summary: comp.summary } : {}),
          ...(comp.height !== undefined ? { height: comp.height } : {}),
        };
        if (renderToolEmbed) {
          return <div key={nodeKey} className="a2ui-tool-embed-slot">{renderToolEmbed(embedSpec)}</div>;
        }
        return (
          <div key={nodeKey} className="a2ui-callout" data-tone="info">
            <div className="a2ui-callout-copy">
              <div className="a2ui-callout-title">{resolvedTitle || comp.toolId}</div>
              {resolvedSubtitle && <div className="a2ui-callout-msg">{resolvedSubtitle}</div>}
            </div>
          </div>
        );
      }
    }
    };

    const rendered = renderBody();
    if (!compTooltip || !rendered || comp.type === "Button") {
      return rendered;
    }
    const isInlineTooltipTarget = comp.type === "Badge" || comp.type === "Switch" || comp.type === "Tabs";
    return (
      <Tooltip
        key={nodeKey}
        className={isInlineTooltipTarget ? "a2ui-action-tooltip-anchor" : "a2ui-tooltip-block"}
        content={compTooltip}
        placement="up"
        delay={240}
        renderAnchor={(anchorProps) => (
          <span
            {...anchorProps}
            className={isInlineTooltipTarget ? "a2ui-tooltip-target-inline" : "a2ui-tooltip-target-block"}
          >
            {rendered}
          </span>
        )}
      />
    );
  };

  return (
    <div className="a2ui-surface" data-surface-id={surface.surfaceId} data-readonly={readOnly ? "true" : undefined}>
      {renderNode(surface.rootId, new Set())}
    </div>
  );
}

interface ParsedTableCellActions {
  inlineActions: A2UITableCellAction[];
  menuItems: A2UIMenuItem[];
  menuLabel?: string;
}

function parseSingleCellAction(rec: Record<string, unknown>): A2UITableCellAction | null {
  const act = rec.action as A2UIActionSpec | undefined;
  if (!act || typeof act !== "object" || typeof act.name !== "string" || !act.name.trim()) return null;
  return {
    label: coerceA2UIText(rec.label ?? rec.text ?? rec.title) ?? act.name,
    action: act,
    variant: rec.variant === "filled" || rec.variant === "capsule" || rec.variant === "glass" || rec.variant === "text"
      ? rec.variant
      : "text",
    tone: rec.tone === "danger" ? "danger" : "default",
    disabled: Boolean(rec.disabled),
    icon: typeof rec.icon === "string" && rec.icon.trim() ? (rec.icon.trim() as A2UITableCellAction["icon"]) : undefined,
    tooltip: coerceA2UIText(rec.tooltip)?.trim() || undefined,
  };
}

function parseTableCellActions(cellObj: Record<string, unknown> | null): ParsedTableCellActions {
  if (!cellObj) return { inlineActions: [], menuItems: [] };
  if (Array.isArray(cellObj.menu)) {
    const menuItems: A2UIMenuItem[] = [];
    for (const item of cellObj.menu) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const parsed = parseSingleCellAction(item as Record<string, unknown>);
      if (!parsed) continue;
      const rec = item as Record<string, unknown>;
      menuItems.push({
        label: parsed.label,
        action: parsed.action,
        tone: parsed.tone,
        disabled: parsed.disabled,
        icon: parsed.icon,
        shortcut: coerceA2UIText(rec.shortcut)?.trim() || undefined,
        group: coerceA2UIText(rec.group)?.trim() || undefined,
      });
    }
    return {
      inlineActions: [],
      menuItems,
      menuLabel: coerceA2UIText(cellObj.label)?.trim() || undefined,
    };
  }
  if (Array.isArray(cellObj.actions)) {
    const all: A2UITableCellAction[] = [];
    for (const item of cellObj.actions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const parsed = parseSingleCellAction(item as Record<string, unknown>);
      if (parsed) all.push(parsed);
    }
    const maxVisible = typeof cellObj.maxVisibleActions === "number" && Number.isFinite(cellObj.maxVisibleActions) && cellObj.maxVisibleActions >= 0
      ? Math.floor(cellObj.maxVisibleActions)
      : 2;
    if (all.length <= maxVisible) {
      return { inlineActions: all, menuItems: [] };
    }
    return {
      inlineActions: all.slice(0, maxVisible),
      menuItems: all.slice(maxVisible).map((a) => ({
        label: a.label,
        action: a.action,
        tone: a.tone,
        disabled: a.disabled,
        icon: a.icon,
      })),
    };
  }
  const single = parseSingleCellAction(cellObj);
  if (single) return { inlineActions: [single], menuItems: [] };
  return { inlineActions: [], menuItems: [] };
}

function extractA2UITableCellText(raw: unknown): string {
  const direct = coerceA2UIText(raw);
  if (direct !== undefined) return direct;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const parsed = parseTableCellActions(raw as Record<string, unknown>);
    const labels = [...parsed.inlineActions.map((a) => a.label), ...parsed.menuItems.map((m) => m.label)];
    if (labels.length > 0) return labels.join(" ");
  }
  return "";
}

function getTableRowId(row: Record<string, unknown>, idx: number): string {
  return typeof row.id === "string" || typeof row.id === "number" ? String(row.id) : String(idx);
}

function A2UITableView({
  columns,
  rows,
  selectedId,
  selectable = false,
  selectedIds = [],
  pageSize,
  rowHeight,
  searchable,
  sortable,
  searchPlaceholder,
  emptyText,
  maxHeight,
  grow,
  busy = false,
  onOpenLink,
  onRowClick,
  onSelectionChange,
  onCellAction,
  resolveCellActionHref,
}: {
  columns: A2UITableColumn[];
  rows: Record<string, unknown>[];
  selectedId?: string;
  selectable?: boolean;
  selectedIds?: string[];
  pageSize?: number;
  rowHeight?: number;
  searchable?: boolean;
  sortable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  maxHeight?: number;
  grow?: boolean;
  busy?: boolean;
  onOpenLink?: (href: string) => void;
  onRowClick?: (row: Record<string, unknown>, index: number) => void;
  onSelectionChange?: (nextSelectedIds: string[], selectedRows: Record<string, unknown>[]) => void;
  onCellAction?: (spec: A2UIActionSpec, row: Record<string, unknown>, index: number, column: string) => void;
  resolveCellActionHref?: (spec: A2UIActionSpec, row: Record<string, unknown>) => string | undefined;
}) {
  const { tr } = useI18n();
  const [filter, setFilter] = useState("");
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [page, setPage] = useState(0);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const fixedRows = rowHeight !== undefined;

  const visibleRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    let list = rows.map((row, idx) => ({ row, idx, rowId: getTableRowId(row, idx) }));
    if (q) {
      list = list.filter(({ row }) =>
        columns.some((col) => extractA2UITableCellText(row[col.key]).toLowerCase().includes(q)),
      );
    }
    if (sortKey) {
      list = [...list].sort((a, b) => {
        const av = extractA2UITableCellText(a.row[sortKey]);
        const bv = extractA2UITableCellText(b.row[sortKey]);
        const an = Number(av);
        const bn = Number(bv);
        let cmp = 0;
        if (av !== "" && bv !== "" && Number.isFinite(an) && Number.isFinite(bn)) {
          cmp = an - bn;
        } else {
          cmp = av.localeCompare(bv, undefined, { numeric: true });
        }
        return sortAsc ? cmp : -cmp;
      });
    }
    return list;
  }, [rows, columns, filter, sortKey, sortAsc]);

  const totalPages = pageSize ? Math.max(1, Math.ceil(visibleRows.length / pageSize)) : 1;
  const clampedPage = Math.min(page, totalPages - 1);
  useEffect(() => {
    if (page !== clampedPage) setPage(clampedPage);
  }, [page, clampedPage]);

  const displayedRows = useMemo(() => {
    if (!pageSize) return visibleRows;
    const start = clampedPage * pageSize;
    return visibleRows.slice(start, start + pageSize);
  }, [visibleRows, pageSize, clampedPage]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleRowIds = useMemo(() => visibleRows.map((entry) => entry.rowId), [visibleRows]);
  const selectedVisibleCount = useMemo(
    () => visibleRowIds.filter((id) => selectedSet.has(id)).length,
    [visibleRowIds, selectedSet],
  );
  const allVisibleSelected = visibleRowIds.length > 0 && selectedVisibleCount === visibleRowIds.length;
  const someVisibleSelected = selectedVisibleCount > 0 && !allVisibleSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  const emitSelection = (nextIds: string[]) => {
    if (!onSelectionChange) return;
    const nextSet = new Set(nextIds);
    const nextRows = rows.filter((row, idx) => nextSet.has(getTableRowId(row, idx)));
    onSelectionChange(nextIds, nextRows);
  };

  const toggleAllVisible = () => {
    if (allVisibleSelected) {
      const visibleSet = new Set(visibleRowIds);
      emitSelection(selectedIds.filter((id) => !visibleSet.has(id)));
    } else {
      const merged = new Set(selectedIds);
      for (const id of visibleRowIds) merged.add(id);
      emitSelection([...merged]);
    }
  };

  const toggleRowSelection = (rowId: string) => {
    const nextIds = selectedSet.has(rowId)
      ? selectedIds.filter((id) => id !== rowId)
      : [...selectedIds, rowId];
    emitSelection(nextIds);
  };

  const toggleSort = (key: string) => {
    if (sortKey === key) {
      setSortAsc((prev) => !prev);
    } else {
      setSortKey(key);
      setSortAsc(true);
    }
  };

  return (
    <div className="a2ui-table-wrap" data-grow={grow ? "true" : undefined}>
      {searchable && (
        <div className="a2ui-table-search">
          <TextField
            type="text"
            data-tool-context-filter
            value={filter}
            placeholder={
              searchPlaceholder || tr(
                "筛选 {count} 行数据…",
                rows.length === 1 ? "Filter {count} row…" : "Filter {count} rows…",
                { count: rows.length },
              )
            }
            onChange={(e) => {
              setFilter(e.target.value);
              setPage(0);
            }}
          />
        </div>
      )}
      <div className="a2ui-table-scroll" style={maxHeight ? { maxHeight } : undefined}>
        {displayedRows.length === 0 ? (
          <div className="a2ui-empty" style={{ padding: "24px 12px" }}>
            <span className="a2ui-empty-desc">{emptyText || tr("暂无数据", "No data")}</span>
          </div>
        ) : (
          <table
            className="a2ui-table"
            data-fixed-rows={fixedRows ? "true" : undefined}
            data-selectable={selectable ? "true" : undefined}
            style={fixedRows ? { "--a2ui-table-row-height": `${rowHeight}px` } as CSSProperties : undefined}
          >
            <thead>
              <tr>
                {selectable && (
                  <th className="a2ui-table-check-col">
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      className="keyline-checkbox"
                      checked={allVisibleSelected}
                      aria-label={tr("全选当前结果", "Select all visible rows")}
                      onChange={toggleAllVisible}
                    />
                  </th>
                )}
                {columns.map((col) => {
                  const canSort = col.sortable ?? sortable;
                  return (
                    <th
                      key={col.key}
                      style={{ width: col.width, textAlign: col.align ?? "left" }}
                      data-sortable={canSort ? "true" : undefined}
                      onClick={canSort ? () => toggleSort(col.key) : undefined}
                    >
                      <span>{coerceA2UIText(col.label) ?? col.key}</span>
                      {canSort && sortKey === col.key && (
                        <span className="a2ui-table-sort">{sortAsc ? " ↑" : " ↓"}</span>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {displayedRows.map(({ row, idx, rowId }) => {
                const isChecked = selectable && selectedSet.has(rowId);
                return (
                <tr
                  key={rowId}
                  data-clickable={onRowClick ? "true" : undefined}
                  data-selected={(typeof row.id === "string" || typeof row.id === "number") && String(row.id) === selectedId
                    ? "true"
                    : undefined}
                  data-checked={isChecked ? "true" : undefined}
                  onClick={onRowClick ? () => onRowClick(row, idx) : undefined}
                >
                  {selectable && (
                    <td className="a2ui-table-check-col" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        className="keyline-checkbox"
                        checked={isChecked}
                        aria-label={tr("选择第 {n} 行", "Select row {n}", { n: idx + 1 })}
                        onChange={() => toggleRowSelection(rowId)}
                      />
                    </td>
                  )}
                  {columns.map((col) => {
                    const cellRaw = row[col.key];
                    const cellObj = cellRaw && typeof cellRaw === "object" && !Array.isArray(cellRaw)
                      ? (cellRaw as Record<string, unknown>)
                      : null;
                    const parsedActions = parseTableCellActions(cellObj);
                    const hasCellActions = parsedActions.inlineActions.length > 0 || parsedActions.menuItems.length > 0;
                    const cellText = extractA2UITableCellText(cellRaw);
                    const cellHref = cellObj ? isSafeA2UIHref(cellObj.href ?? cellObj.url) : undefined;
                    const rawTone = cellObj && typeof (cellObj.tone ?? cellObj.status) === "string"
                      ? String(cellObj.tone ?? cellObj.status).trim().toLowerCase()
                      : "";
                    const cellTone: A2UITone | undefined = rawTone === "ok" || rawTone === "success" || rawTone === "ready"
                      ? "ok"
                      : rawTone === "warn" || rawTone === "warning"
                        ? "warn"
                        : rawTone === "danger" || rawTone === "error"
                          ? "danger"
                          : rawTone === "accent" || rawTone === "info"
                            ? "accent"
                            : rawTone === "neutral" || rawTone === "muted"
                              ? "neutral"
                              : undefined;
                    const content = hasCellActions && onCellAction ? (
                      <span className="a2ui-table-cell-actions" onClick={(e) => e.stopPropagation()}>
                        {parsedActions.inlineActions.map((act, aIdx) => {
                          const cellActionDisabled = busy || Boolean(act.disabled);
                          const cellActionHref = !cellActionDisabled
                            ? resolveCellActionHref?.(act.action, row)
                            : undefined;
                          const btnNode = (
                            <Button
                              key={`${act.action.name}-${aIdx}`}
                              variant={act.variant ?? "text"}
                              size="small"
                              disabled={cellActionDisabled}
                              data-browser-link-href={cellActionHref}
                              className={act.tone === "danger" ? "a2ui-btn-danger" : undefined}
                              onClick={(e) => {
                                e.stopPropagation();
                                onCellAction(act.action, row, idx, col.key);
                              }}
                            >
                              {act.icon && renderGlyph(act.icon, 12)}
                              <span>{act.label}</span>
                            </Button>
                          );
                          return act.tooltip ? (
                            <Tooltip
                              key={`${act.action.name}-${aIdx}`}
                              className="a2ui-action-tooltip-anchor"
                              content={act.tooltip}
                              placement="up"
                              delay={240}
                              renderAnchor={(props) => (
                                <span {...props} className="a2ui-tooltip-target-inline">{btnNode}</span>
                              )}
                            />
                          ) : btnNode;
                        })}
                        {parsedActions.menuItems.length > 0 && (
                          <A2UIMenuButtonView
                            label={parsedActions.menuLabel || "···"}
                            ariaLabel={parsedActions.menuLabel || tr("更多操作", "More actions")}
                            variant="text"
                            size="small"
                            align="end"
                            disabled={busy}
                            showChevron={Boolean(parsedActions.menuLabel)}
                            className={parsedActions.menuLabel ? undefined : "a2ui-table-more-btn"}
                            items={parsedActions.menuItems}
                            onSelect={(item) => onCellAction(item.action, row, idx, col.key)}
                          />
                        )}
                      </span>
                    ) : cellHref && onOpenLink ? (
                      <a
                        href={cellHref}
                        className="a2ui-table-link"
                        data-browser-link-href={browserLinkHref(cellHref)}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onOpenLink(cellHref);
                        }}
                        onAuxClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                      >
                        {cellText || cellHref}
                      </a>
                    ) : cellTone ? (
                      <span className="a2ui-badge" data-tone={cellTone}>
                        {cellText}
                      </span>
                    ) : cellText;
                    return (
                      <td
                        key={col.key}
                        style={{ textAlign: col.align ?? "left" }}
                        data-mono={col.mono ? "true" : undefined}
                        title={fixedRows ? cellText || cellHref : undefined}
                      >
                        {fixedRows ? <div className="a2ui-table-cell-content">{content}</div> : content}
                      </td>
                    );
                  })}
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {pageSize && totalPages > 1 && (
        <div className="a2ui-table-pager">
          <span className="a2ui-table-pager-info">
            {tr("共 {total} 条 · 第 {page}/{pages} 页", "{total} rows · Page {page}/{pages}", {
              total: visibleRows.length,
              page: clampedPage + 1,
              pages: totalPages,
            })}
            {selectable && selectedIds.length > 0
              ? tr(" · 已选 {n} 项", " · {n} selected", { n: selectedIds.length })
              : ""}
          </span>
          <div className="a2ui-table-pager-actions">
            <Button
              variant="text"
              size="small"
              disabled={clampedPage <= 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              {tr("上一页", "Previous")}
            </Button>
            <Button
              variant="text"
              size="small"
              disabled={clampedPage >= totalPages - 1}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            >
              {tr("下一页", "Next")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function readA2UIVisualPalette(element?: HTMLElement | null) {
  const style = getComputedStyle(element ?? document.documentElement);
  return {
    ink: style.getPropertyValue("--keyline-text-primary").trim() || "#1f2937",
    muted: style.getPropertyValue("--keyline-text-secondary").trim() || "#6b7280",
    accent: style.getPropertyValue("--keyline-accent").trim() || "#2563eb",
    canvas: style.getPropertyValue("--a2ui-surface-input").trim()
      || style.getPropertyValue("--keyline-surface-elevated").trim()
      || "#ffffff",
    font: style.getPropertyValue("--keyline-font-sans").trim() || style.fontFamily || "system-ui, sans-serif",
  };
}

function A2UIChartView({
  kind,
  spec,
  title,
  height,
  selectPoints = false,
}: {
  kind: "vega-lite" | "mermaid";
  spec: string | Record<string, unknown> | undefined;
  title?: string;
  height?: number;
  selectPoints?: boolean;
}) {
  const { tr } = useI18n();
  const viewportRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const lastPaletteSigRef = useRef("");
  const [svgHtml, setSvgHtml] = useState<string | null>(null);
  const [hover, setHover] = useState<ChartHover>();
  const [selectedPoint, setSelectedPoint] = useState<ChartHover>();
  const [width, setWidth] = useState(0);
  const [theme, setTheme] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const normalizedHeight = normalizeChartHeight(height);
  const serialized = useMemo(() => {
    if (typeof spec === "string") return spec;
    if (spec && typeof spec === "object") {
      try { return JSON.stringify(spec); } catch { return ""; }
    }
    return "";
  }, [spec]);

  useEffect(() => {
    const target = viewportRef.current;
    if (!target) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      const next = Math.floor(target.clientWidth);
      setWidth(next > 0 ? (kind === "mermaid" ? 1 : next) : 0);
    };
    const readPaletteSig = () => {
      const palette = readA2UIVisualPalette(target);
      return `${palette.ink}|${palette.muted}|${palette.accent}|${palette.canvas}|${palette.font}`;
    };
    lastPaletteSigRef.current = readPaletteSig();
    measure();
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(measure, 100);
    });
    observer.observe(target);
    const mode = matchMedia("(prefers-color-scheme: dark)");
    const refresh = () => {
      const nextSig = readPaletteSig();
      if (nextSig === lastPaletteSigRef.current) return;
      lastPaletteSigRef.current = nextSig;
      setTheme((n) => n + 1);
    };
    mode.addEventListener("change", refresh);
    const appearance = new MutationObserver(refresh);
    appearance.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-keyline-appearance", "style"],
    });
    return () => {
      observer.disconnect();
      appearance.disconnect();
      clearTimeout(timer);
      mode.removeEventListener("change", refresh);
    };
  }, [kind]);

  useEffect(() => {
    if (!serialized.trim()) {
      setSvgHtml(null);
      setHover(undefined);
      setError(null);
      return;
    }
    if (kind === "vega-lite" && width === 0) return;

    let cancelled = false;
    let dispose: (() => void) | undefined;
    let stage: HTMLDivElement | undefined;
    setHover(undefined);

    void (async () => {
      try {
        setError(null);
        const palette = readA2UIVisualPalette(viewportRef.current);
        if (kind === "mermaid") {
          const mod = await import("../panels/agent-diagram-renderer");
          const rendered = await mod.renderDiagram(serialized, palette);
          if (!cancelled) setSvgHtml(rendered.svg);
        } else if (chartRef.current) {
          const mod = await import("../panels/agent-chart-renderer");
          if (cancelled || !chartRef.current) return;
          stage = document.createElement("div");
          chartRef.current.append(stage);
          const rendered = await mod.renderChart(
            serialized,
            Math.max(120, width),
            palette,
            stage,
            (event, value) => {
              if (!cancelled) {
                setHover(event && value != null ? { x: event.clientX, y: event.clientY, value } : undefined);
              }
            },
            normalizedHeight,
          );
          if (cancelled) {
            rendered.dispose();
            stage.remove();
            return;
          }
          dispose = rendered.dispose;
        }
      } catch (err) {
        stage?.remove();
        if (!cancelled) {
          setHover(undefined);
          setError(err instanceof Error && err.message ? err.message : "");
        }
      }
    })();

    return () => {
      cancelled = true;
      dispose?.();
      stage?.remove();
    };
  }, [kind, serialized, width, normalizedHeight, theme]);

  useEffect(() => setSelectedPoint(undefined), [serialized]);

  const hovering = hover !== undefined;
  const selecting = selectedPoint !== undefined;
  useEffect(() => {
    if (!hovering && !selecting) return;
    const hide = () => setHover(undefined);
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        hide();
      }
    };
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    window.addEventListener("keydown", dismiss, true);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
      window.removeEventListener("keydown", dismiss, true);
    };
  }, [hovering, selecting]);

  const errorText = error === null
    ? ""
    : (error || tr("这段图表暂时无法显示。", "This chart could not be displayed right now."));

  return (
    <div className="a2ui-chart-card">
      {title && <div className="a2ui-chart-title">{title}</div>}
      <div
        ref={viewportRef}
        className="a2ui-chart-viewport"
        data-kind={kind}
        data-hovering={hovering || undefined}
        onClick={selectPoints && hovering ? () => setSelectedPoint(hover) : undefined}
        onPointerLeave={hovering ? () => setHover(undefined) : undefined}
      >
        {kind === "vega-lite" && (
          <div
            ref={chartRef}
            className="a2ui-chart-vega"
            hidden={Boolean(errorText)}
            style={normalizedHeight ? { minHeight: normalizedHeight } : undefined}
          />
        )}
        {errorText ? (
          <div className="a2ui-empty" style={{ padding: "18px 12px" }}>
            <span className="a2ui-empty-desc">{errorText}</span>
          </div>
        ) : kind === "mermaid" ? (
          <div
            className="a2ui-chart-mermaid"
            style={height ? { maxHeight: height } : undefined}
            // Mermaid runs with securityLevel: "strict" and htmlLabels: false
            dangerouslySetInnerHTML={svgHtml ? { __html: svgHtml } : undefined}
          />
        ) : null}
        {kind === "vega-lite" && !errorText && (selectedPoint
          ? <AgentChartTooltip hover={selectedPoint} selectionLabel={title || tr("选中的图表数据点", "Selected chart point")} />
          : hover && <AgentChartTooltip hover={hover} />)}
      </div>
      {selectedPoint && (
        <div data-tool-context-ignore>
          <Button variant="text" size="small" onClick={() => setSelectedPoint(undefined)}>
            {tr("取消数据点选择", "Clear selected data point")}
          </Button>
        </div>
      )}
    </div>
  );
}
