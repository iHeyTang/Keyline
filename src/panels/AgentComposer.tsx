import { WorkHistoryIcon } from "./WorkHistoryIcon";
import "./work-history-actions.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { createBrowserReference } from "../shared/browser-reference";
import { isBrowserReference } from "../../packages/agent/browser/references";
import type { BrowserQuote } from "../shared/browser-collaboration";
import { DesktopReferences } from "./DesktopReferences";
import { ComposerMaterialTools } from "./ComposerMaterialTools";
import { AgentBrainGlyph, AgentTopicGlyph } from "./AgentGlyph";
import { artifactStreamUrl, draftAttachmentStreamUrl } from "./agent-image";
import { DraftAttachmentPreviewModal, FileTypeIcon } from "./AgentArtifactPreview";
import { ReviewQueueDock } from "./ReviewQueueDock";
import {
  computeQuotePreviewPopoverPosition,
  formatQuotePreviewText,
  type QuotePreviewPopoverPosition,
} from "../shared/conversation-selection-quote";
import { detectArtifactPreviewKind } from "./artifact-preview-model";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { BrowserTabSnapshot, BrowserWorkspaceSnapshot, QuickAction, TaskProject, WorkspaceFileEntry } from "../../packages/agent/protocol.ts";
import { selectPlaybooksForComposer } from "../shared/capability-scope";
import {
  agentMonogram,
  matchAgentMentionQuery,
  type MentionableAgent,
} from "../../packages/agent/agent-mention.ts";
import {
  BUILTIN_SLASH_COMMANDS,
  composerSkillDisplay,
  extractPlaybookVariables,
  findActiveComposerTrigger,
  matchDocumentQuery,
  matchPlaybookQuery,
  searchComposerSkills,
  matchSlashCommand,
  playbookSlashLabel,
  type ComposerDocumentItem,
  type ComposerSkillItem,
  type ComposerSlashCommand,
} from "../../packages/agent/composer-commands.ts";
import { PartnerAvatar } from "./PartnerAvatar";
import type { PartnerIdentityLike } from "./mofli-partner";
import {
  addBrowserReference,
  addAgentDraftInput,
  emptyAgentDraft,
  type AgentDraft,
  type AgentDraftAttachment,
  type AgentDraftQuote,
} from "./agent-draft";
import { composerDraftCache, isAgentDraftEmpty } from "./draft-cache";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { DesktopVoiceBar, useDesktopMicButtonProps } from "../shared/DesktopVoiceBar";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { isAlternateSubmitKeyEvent } from "../shared/running-send-mode";
import { detectSystemPermissionFromMessage } from "../shared/system-permissions";
import { browserReferenceName, tokenizeComposerSyntax } from "../shared/composer-syntax";
import {
  getClipboardFiles,
  insertPlainTextIntoEditable,
  resolvePastedContent,
  type ClipboardFilesResult,
} from "../shared/clipboard-files";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { tr, useI18n } from "../shared/i18n";

export type DraftUpdate = Dispatch<SetStateAction<AgentDraft>>;
const MAX_ATTACHMENTS = 6;

function ComposerChipCloseIcon() {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
    </svg>
  );
}

function DraftQuotePreviewPopover({
  quote,
  anchorEl,
  pending,
  onClose,
  onRemove,
}: {
  quote: AgentDraftQuote | null;
  anchorEl: HTMLElement | null;
  pending: boolean;
  onClose(): void;
  onRemove(id: string): void;
}) {
  const { tr } = useI18n();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<QuotePreviewPopoverPosition | null>(null);
  const [copied, setCopied] = useState(false);

  const reposition = useCallback(() => {
    if (!quote || !anchorEl || typeof window === "undefined") {
      setPosition(null);
      return;
    }
    const chipEl = anchorEl.closest(".agent-draft-quote") ?? anchorEl;
    const anchorRect = chipEl.getBoundingClientRect();
    if (anchorRect.width <= 0 && anchorRect.height <= 0) {
      onClose();
      return;
    }
    const tray = anchorEl.closest(".agent-composer-context-tray");
    if (tray) {
      const trayRect = tray.getBoundingClientRect();
      if (anchorRect.bottom < trayRect.top + 4 || anchorRect.top > trayRect.bottom - 4) {
        onClose();
        return;
      }
    }
    const popEl = popoverRef.current;
    const popoverWidth = popEl?.offsetWidth || Math.min(420, Math.max(240, window.innerWidth - 24));
    const popoverHeight = popEl?.offsetHeight || 160;
    const next = computeQuotePreviewPopoverPosition({
      anchorRect: {
        left: anchorRect.left,
        top: anchorRect.top,
        right: anchorRect.right,
        bottom: anchorRect.bottom,
        width: anchorRect.width,
        height: anchorRect.height,
      },
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      popoverWidth,
      popoverHeight,
    });
    setPosition((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.placement === next.placement
        ? prev
        : next,
    );
  }, [anchorEl, onClose, quote]);

  useEffect(() => {
    setCopied(false);
  }, [quote?.id]);

  useLayoutEffect(() => {
    reposition();
  }, [reposition]);

  useEffect(() => {
    if (!quote || !anchorEl || typeof window === "undefined") return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorEl.contains(target)) return;
      const targetEl = target instanceof Element ? target : target.parentElement;
      const tray = anchorEl.closest(".agent-composer-context-tray");
      if (tray && targetEl && tray.contains(targetEl) && targetEl.closest(".agent-draft-quote-toggle")) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onClose();
      anchorEl.focus({ preventScroll: true });
    };
    const onViewportChange = (event?: Event) => {
      if (event?.type === "scroll" && event.target instanceof Node && popoverRef.current?.contains(event.target)) {
        return;
      }
      reposition();
    };

    const composerBox = anchorEl.closest(".agent-composer-box");
    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => reposition())
      : null;
    if (resizeObserver) {
      if (composerBox) resizeObserver.observe(composerBox);
      if (popoverRef.current) resizeObserver.observe(popoverRef.current);
    }

    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange, { passive: true });
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      resizeObserver?.disconnect();
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [anchorEl, onClose, quote, reposition]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!quote || !anchorEl) return null;

  const content = (
    <div
      ref={popoverRef}
      className="agent-draft-quote-popover"
      role="dialog"
      aria-label={tr("引用片段全文", "Quoted excerpt preview")}
      data-placement={position?.placement ?? "above"}
      data-ready={position ? "true" : undefined}
      style={
        position
          ? { left: `${position.left}px`, top: `${position.top}px` }
          : { left: "-9999px", top: "-9999px", visibility: "hidden" }
      }
    >
      <div className="agent-draft-quote-popover-head">
        <div className="agent-draft-quote-popover-meta">
          {quote.sourceLabel ? (
            <span className="agent-draft-quote-popover-source" title={quote.sourceLabel}>
              {quote.sourceLabel}
            </span>
          ) : (
            <span className="agent-draft-quote-popover-title">{tr("引用片段", "Quoted excerpt")}</span>
          )}
        </div>
        <div className="agent-draft-quote-popover-actions">
          <button
            type="button"
            className="agent-draft-quote-popover-action"
            onClick={() => {
              void copyTextToClipboard(quote.text).then(() => setCopied(true)).catch(() => {});
            }}
          >
            {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
          </button>
          <button
            type="button"
            className="agent-draft-quote-popover-action"
            data-tone="danger"
            disabled={pending}
            onClick={() => {
              onRemove(quote.id);
              onClose();
            }}
          >
            {tr("移除", "Remove")}
          </button>
          <button
            type="button"
            className="agent-draft-quote-popover-close"
            aria-label={tr("关闭预览", "Close preview")}
            onClick={() => {
              onClose();
              anchorEl.focus({ preventScroll: true });
            }}
          >
            <ComposerChipCloseIcon />
          </button>
        </div>
      </div>
      <div className="agent-draft-quote-popover-body">
        <span className="agent-draft-quote-popover-rail" aria-hidden="true" />
        <div className="agent-draft-quote-popover-text">{quote.text}</div>
      </div>
    </div>
  );

  const portalRoot = typeof document !== "undefined"
    ? anchorEl.closest("dialog") ?? document.body
    : null;
  return portalRoot ? createPortal(content, portalRoot) : content;
}

function ComposerAttachmentChip({
  attachment,
  pending,
  onPreview,
  onRemove,
}: {
  attachment: AgentDraftAttachment;
  pending: boolean;
  onPreview(): void;
  onRemove(): void;
}) {
  const { tr } = useI18n();
  const kind = detectArtifactPreviewKind({
    name: attachment.name,
    mimeType: attachment.type || attachment.file?.type || "",
  });
  const isImage = kind === "image";
  const [fileThumbUrl, setFileThumbUrl] = useState<string | null>(null);
  const [thumbFailed, setThumbFailed] = useState(false);

  useEffect(() => {
    setThumbFailed(false);
    if (!isImage || !attachment.file) {
      setFileThumbUrl(null);
      return;
    }
    const created = URL.createObjectURL(attachment.file);
    setFileThumbUrl(created);
    return () => {
      URL.revokeObjectURL(created);
    };
  }, [attachment.file, attachment.contextId, attachment.id, isImage]);

  const contextThumbUrl = useMemo(() => {
    if (!isImage || attachment.file || !isTauri()) return null;
    if (attachment.artifactId) {
      return artifactStreamUrl({
        id: attachment.artifactId,
        name: attachment.name,
      });
    }
    if (!attachment.contextId) return null;
    return draftAttachmentStreamUrl({
      contextId: attachment.contextId,
      id: attachment.id,
      name: attachment.name,
    });
  }, [attachment.artifactId, attachment.contextId, attachment.file, attachment.id, attachment.name, isImage]);

  const thumbUrl = !thumbFailed ? (fileThumbUrl ?? contextThumbUrl) : null;

  return (
    <span data-has-thumb={Boolean(thumbUrl) || undefined}>
      <button
        type="button"
        className="agent-attachment-preview-trigger"
        title={attachment.browserSource ?? tr("点击预览 {name}", "Click to preview {name}", { name: attachment.name })}
        aria-label={tr("预览 {name}", "Preview {name}", { name: attachment.name })}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onPreview}
      >
        {thumbUrl ? (
          <img
            className="agent-attachment-thumb"
            src={thumbUrl}
            alt={attachment.name}
            onError={() => setThumbFailed(true)}
          />
        ) : (
          <span className="agent-attachment-icon" aria-hidden="true">
            <FileTypeIcon kind={kind} />
          </span>
        )}
        <b>{attachment.name}</b>
      </button>
      <Tooltip content={tr("移除附件", "Remove attachment")} placement="up" renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="agent-composer-chip-remove"
          disabled={pending}
          aria-label={tr("移除 {name}", "Remove {name}", { name: attachment.name })}
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
        >
          <ComposerChipCloseIcon />
        </button>
      )} />
    </span>
  );
}

type ResourceCategoryTab = "all" | "file" | "agent" | "skill" | "doc" | "clipboard" | "browser" | "command";

interface QuickClipboardItem {
  id: string;
  kind: "text" | "image" | "files";
  text?: string;
  width?: number;
  height?: number;
  imageBase64?: string;
  files?: { name: string; mime: string; size: number }[];
}

type PaletteItem =
  | { kind: "upload"; key: string; group: string; disabled: boolean }
  | { kind: "command"; key: string; group: string; command: ComposerSlashCommand }
  | { kind: "playbook"; key: string; group: string; playbook: QuickAction }
  | { kind: "skill"; key: string; group: string; skill: ComposerSkillItem }
  | { kind: "agent"; key: string; group: string; agent: MentionableAgent }
  | { kind: "file"; key: string; group: string; entry: WorkspaceFileEntry }
  | { kind: "doc"; key: string; group: string; doc: ComposerDocumentItem }
  | { kind: "clipboard"; key: string; group: string; clip: QuickClipboardItem }
  | { kind: "browser_tab"; key: string; group: string; tab: BrowserTabSnapshot };

const UPLOAD_KEYWORDS = ["附件", "上传", "本地", "文件", "图片", "照片", "视频", "upload", "attach", "file", "image", "video"];

function matchesUploadQuery(rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  return UPLOAD_KEYWORDS.some((kw) => kw.includes(q) || q.includes(kw));
}

function SlashCommandIcon({ id }: { id: ComposerSlashCommand["id"] }) {
  switch (id) {
    case "plan":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 4.2h1.5M7 4.2h6M3 8h1.5M7 8h6M3 11.8h1.5M7 11.8h4.5" />
        </svg>
      );
    case "summarize":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 4h10M3 8h7.5M3 12h5.5" />
        </svg>
      );
    case "new":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.8 8a5.2 5.2 0 1 0 1.4-3.55L2.8 5.8" />
          <path d="M2.8 2.8v3h3" />
        </svg>
      );
    case "task":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2.4" />
          <path d="M5.5 8.1 7.2 9.8 10.6 6.2" />
        </svg>
      );
    case "schedule":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="5.4" />
          <path d="M8 5.2V8l2 1.3" />
        </svg>
      );
    case "files":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.4 4.6a1.4 1.4 0 0 1 1.4-1.4h2.5l1.3 1.5h4.6a1.4 1.4 0 0 1 1.4 1.4v5.5a1.4 1.4 0 0 1-1.4 1.4H3.8a1.4 1.4 0 0 1-1.4-1.4V4.6Z" />
        </svg>
      );
    case "config":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <line x1="2.5" y1="4.5" x2="13.5" y2="4.5" />
          <circle cx="6" cy="4.5" r="1.4" fill="currentColor" stroke="none" />
          <line x1="2.5" y1="8" x2="13.5" y2="8" />
          <circle cx="10.5" cy="8" r="1.4" fill="currentColor" stroke="none" />
          <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
          <circle cx="5" cy="11.5" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

function UploadGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12.4 7.8 7.5 12.7a3.1 3.1 0 0 1-4.4-4.4l5.4-5.4a2 2 0 0 1 2.9 2.9l-5.3 5.3a1 1 0 0 1-1.4-1.4l4.6-4.6" />
    </svg>
  );
}

function FileGlyph({ isDir }: { isDir: boolean }) {
  if (isDir) {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.2 4.6a1.4 1.4 0 0 1 1.4-1.4h2.6l1.3 1.5h4.9a1.4 1.4 0 0 1 1.4 1.4v5.4a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.6Z" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2.4h5.3L12.6 5.7v7.9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.4a1 1 0 0 1 1-1Z" />
      <path d="M9.1 2.5v3.4h3.4" />
    </svg>
  );
}

function DocGlyph({ isPlan }: { isPlan: boolean }) {
  if (isPlan) {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="2.4" width="10" height="11.2" rx="1.6" />
        <path d="M5.5 6h5M5.5 8.6h5M5.5 11.2h3" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 2.4h6.3l2.7 2.7v8.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3.4a1 1 0 0 1 1-1Z" />
      <path d="M5.5 8h5M5.5 10.7h3.5" />
    </svg>
  );
}

function WikiBookGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.2 2.8h7.4A1.6 1.6 0 0 1 12.2 4.4v8.8H4.6a1.4 1.4 0 0 1-1.4-1.4V2.8Z" />
      <path d="M12.2 13.2H4.6a1.4 1.4 0 0 1 0-2.8h7.6" />
    </svg>
  );
}

function WorkbenchContextGlyph({ kind }: { kind: string }) {
  switch (kind) {
    case "tools": return <WorkHistoryIcon kind="tool" />;
    case "files": return <FileGlyph isDir={false} />;
    case "wiki": return <WikiBookGlyph />;
    case "browser": return <span>@</span>;
    case "overview": return <DocGlyph isPlan />;
    case "tasks": return <SlashCommandIcon id="task" />;
    case "memory": return <AgentBrainGlyph />;
    case "partners": return <WorkHistoryIcon kind="partner" />;
    default: return <DocGlyph isPlan={false} />;
  }
}

function SkillSparkleGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2.2 9.4 6.2 13.4 7.6 9.4 9 8 13 6.6 9 2.6 7.6 6.6 6.2 8 2.2Z" />
    </svg>
  );
}

function SkillMenuItem({ skill, prefix }: { skill: ComposerSkillItem; prefix: "$" | "/" }) {
  const { source, name, detail, chip } = composerSkillDisplay(skill);
  return (
    <>
      <span className="agent-cmd-glyph" data-kind="skill" aria-hidden="true"><SkillSparkleGlyph /></span>
      <span className="agent-cmd-copy" title={detail ? chip + " — " + detail : chip}>
        <span className="agent-cmd-title-row">
          {!source && <span className="agent-cmd-token">{prefix}{skill.id}</span>}
          <span className="agent-cmd-name">{name}</span>
        </span>
        <span className="agent-cmd-sub">
          {detail || tr("调用此技能指导当前任务", "Invoke this skill to guide the current task")}
        </span>
      </span>
      <span className="agent-cmd-tag" data-tone={skill.bound ? "bound" : "skill"} title={source}>
        {source || (skill.bound ? tr("已挂载", "Bound") : tr("技能", "Skill"))}
      </span>
    </>
  );
}

function parentDirOf(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");
  return idx > 0 ? relativePath.slice(0, idx) : tr("工作区根目录", "Workspace root");
}

export interface AgentComposerSubmitOptions {
  alternateSubmit?: boolean;
}

export const AgentComposer = memo(function AgentComposer({
  draft,
  onDraftChange,
  workbenchContext,
  browserScopeId,
  currentAgentId,
  returnOrgId,
  composer,
  label,
  placeholder,
  pending,
  available,
  onSubmit,
  onOpenTask,
  onOpenMessage,
  leadingAction,
  runActions,
  secondarySubmitAction,
  showStop,
  notice,
  onDismissNotice,
  recipient,
  mentionAgents = [],
  mentionPartnerMap,
  slashCommands = [],
  playbooks = [],
  projects = [],
  activeProjectId,
  availableSkills = [],
  mentionDocuments = [],
  onSearchWorkspaceFiles,
  onExecuteSlashAction,
  onSelectPlaybook,
  onOpenLink,
  onPreviewOpenChange,
  showCommandButtons = false,
  allowAttachments = true,
  allowVoice = true,
  showReviewQueue = true,
  submitMode = "enter",
  onEscape,
  popoverPlacement = "up",
  submitLabel,
  submitTooltip,
  submitKeyShortcuts,
  stateTone,
  statusBanner,
  className,
}: {
  draft: AgentDraft;
  onDraftChange: DraftUpdate;
  /** Supplied by the workbench, independent of the saved draft and send eligibility. */
  workbenchContext?: { label: string; kind: string; disabled?: boolean; onRemove: () => void };
  browserScopeId?: string;
  currentAgentId?: string;
  returnOrgId?: string;
  composer: RefObject<HTMLTextAreaElement | null>;
  label: string;
  placeholder: string;
  pending: boolean;
  available: boolean;
  onSubmit(draft: AgentDraft, options?: AgentComposerSubmitOptions): Promise<void>;
  onOpenTask?: (id: string) => void;
  onOpenMessage?: (id: string) => void;
  leadingAction?: ReactNode;
  runActions?: ReactNode;
  secondarySubmitAction?: ReactNode;
  showStop: boolean;
  notice?: string;
  onDismissNotice?: () => void;
  recipient?: string;
  mentionAgents?: MentionableAgent[];
  mentionPartnerMap?: ReadonlyMap<string, Partial<PartnerIdentityLike>>;
  slashCommands?: readonly ComposerSlashCommand[];
  playbooks?: readonly QuickAction[];
  projects?: readonly TaskProject[];
  activeProjectId?: string | null;
  availableSkills?: readonly ComposerSkillItem[];
  mentionDocuments?: readonly ComposerDocumentItem[];
  onSearchWorkspaceFiles?: (query: string) => Promise<WorkspaceFileEntry[]>;
  onExecuteSlashAction?: (command: ComposerSlashCommand, remainingText: string) => void | Promise<void>;
  onSelectPlaybook?: (playbook: QuickAction, remainingText: string) => void | Promise<void>;
  onOpenLink?: (href: string) => void;
  onPreviewOpenChange?: (open: boolean) => void;
  showCommandButtons?: boolean;
  allowAttachments?: boolean;
  allowVoice?: boolean;
  showReviewQueue?: boolean;
  submitMode?: "enter" | "mod_enter";
  onEscape?: () => void;
  popoverPlacement?: "up" | "down";
  submitLabel?: string;
  submitTooltip?: string;
  submitKeyShortcuts?: string;
  stateTone?: "waiting" | "closed" | "cancelled";
  statusBanner?: ReactNode;
  className?: string;
}) {
  const { tr } = useI18n();
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);
  const [activeQuotePreviewId, setActiveQuotePreviewId] = useState<string | null>(null);
  const quoteAnchorRefs = useRef(new Map<string, HTMLButtonElement>());
  const activePreviewQuote = useMemo(
    () => (activeQuotePreviewId ? (draft.quotes ?? []).find((item) => item.id === activeQuotePreviewId) ?? null : null),
    [activeQuotePreviewId, draft.quotes],
  );
  useEffect(() => {
    if (activeQuotePreviewId && !activePreviewQuote) {
      setActiveQuotePreviewId(null);
    }
  }, [activePreviewQuote, activeQuotePreviewId]);
  const closeQuotePreview = useCallback(() => {
    setActiveQuotePreviewId(null);
  }, []);
  const removeDraftQuote = useCallback((quoteId: string) => {
    setActiveQuotePreviewId((curr) => (curr === quoteId ? null : curr));
    onDraftChange((current) => ({
      ...current,
      quotes: (current.quotes ?? []).filter((item) => item.id !== quoteId),
      requestId: crypto.randomUUID(),
    }));
  }, [onDraftChange]);
  const onPreviewOpenChangeRef = useRef(onPreviewOpenChange);
  onPreviewOpenChangeRef.current = onPreviewOpenChange;
  const activeBrowserScope = useRef(browserScopeId);
  activeBrowserScope.current = browserScopeId;
  const draftTextRef = useRef(draft.text);
  draftTextRef.current = draft.text;

  const previewOpen = Boolean(
    previewAttachmentId && draft.attachments.some((item) => item.id === previewAttachmentId),
  );
  useEffect(() => {
    onPreviewOpenChangeRef.current?.(previewOpen);
  }, [previewOpen]);
  useEffect(() => () => {
    onPreviewOpenChangeRef.current?.(false);
  }, []);

  const closeAttachmentPreview = useCallback(() => {
    setPreviewAttachmentId(null);
    requestAnimationFrame(() => {
      composer.current?.focus({ preventScroll: true });
    });
  }, [composer]);

  const voice = useVoiceDictation({
    getCurrentText: () => draftTextRef.current,
    getSelectionRange: () => {
      const el = composer.current;
      if (!el || document.activeElement !== el) return null;
      return { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length };
    },
    onTextChange: (nextText) => {
      onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
    },
  });
  const micButtonProps = useDesktopMicButtonProps(voice, pending);

  useEffect(() => {
    if (voice.error) setError(voice.error);
  }, [voice.error]);
  const [caret, setCaret] = useState<number | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ResourceCategoryTab>("all");
  const [historyMode, setHistoryMode] = useState<"search" | "versions">();
  useLayoutEffect(() => { setHistoryMode(undefined); }, [returnOrgId,browserScopeId,pending]);
  const [plusPickerOpen, setPlusPickerOpen] = useState(false);
  const [plusQuery, setPlusQuery] = useState("");
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileEntry[]>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);
  const [quickClipboard, setQuickClipboard] = useState<QuickClipboardItem[]>([]);
  const [browserTabs, setBrowserTabs] = useState<BrowserTabSnapshot[]>([]);
  const [isComposing, setIsComposing] = useState(false);

  const mainIme = useImeCompositionGuard();
  const plusIme = useImeCompositionGuard();
  const backdropRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const plusTriggerRef = useRef<HTMLDivElement>(null);
  const plusSearchRef = useRef<HTMLInputElement>(null);
  const fileSearchSeqRef = useRef(0);

  const hasCommandsEnabled = slashCommands.length > 0 || availableSkills.length > 0;
  const hasMentionsEnabled =
    Boolean(browserScopeId)
    || mentionAgents.length > 0
    || Boolean(onSearchWorkspaceFiles)
    || mentionDocuments.length > 0
    || availableSkills.length > 0;
  const hasPlusResourcePicker = allowAttachments && showCommandButtons && (hasCommandsEnabled || hasMentionsEnabled || Boolean(returnOrgId || workbenchContext));

  const canSend =
    available
    && !pending
    && !picking
    && Boolean(
      draft.text.trim()
      || draft.attachments.length
      || draft.command?.allowEmptyBody
      || (draft.skills?.length ?? 0) > 0
      || (draft.contextRefs?.length ?? 0) > 0
      || (draft.quotes?.length ?? 0) > 0,
    );

  const activeTrigger = useMemo(() => {
    if (pending) return null;
    const pos = caret === null ? draft.text.length : Math.min(caret, draft.text.length);
    const detected = findActiveComposerTrigger(draft.text, pos);
    if (!detected) return null;
    if (detected.trigger === "/" && !hasCommandsEnabled) return null;
    if (detected.trigger === "@" && !hasMentionsEnabled) return null;
    if (detected.trigger === "$" && availableSkills.length === 0) return null;
    return detected;
  }, [draft.text, caret, pending, hasCommandsEnabled, hasMentionsEnabled, availableSkills.length]);

  const triggerKey = activeTrigger
    ? `${activeTrigger.trigger}:${activeTrigger.start}:${activeTrigger.query}`
    : null;
  const triggerDismissed = Boolean(triggerKey && dismissedKey === triggerKey);
  const inlineTriggerActive = Boolean(activeTrigger && !triggerDismissed);

  // Palette mode: inline trigger (`/`, `@`, `$`) takes precedence when active, otherwise `+` direct picker
  const paletteMode: "/" | "@" | "$" | "plus" | null = inlineTriggerActive
    ? activeTrigger!.trigger
    : (plusPickerOpen && !pending ? "plus" : null);

  const activeQuery = paletteMode === "plus" ? plusQuery : (activeTrigger?.query ?? "");

  // Reset category tab when switching trigger anchor or reopening `+`
  const triggerAnchorKey = inlineTriggerActive
    ? `${activeTrigger!.trigger}:${activeTrigger!.start}`
    : (plusPickerOpen ? "plus" : null);
  useEffect(() => {
    setActiveTab("all");
  }, [triggerAnchorKey]);

  // Close `+` picker automatically when user starts typing an inline trigger or request starts
  useEffect(() => {
    if (inlineTriggerActive || pending) setPlusPickerOpen(false);
  }, [inlineTriggerActive, pending]);

  // Focus search box cleanly when `+` direct picker opens
  useEffect(() => {
    if (!plusPickerOpen) return;
    requestAnimationFrame(() => {
      plusSearchRef.current?.focus({ preventScroll: true });
    });
  }, [plusPickerOpen]);

  // Close `+` picker on outside click
  useEffect(() => {
    if (!plusPickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || plusTriggerRef.current?.contains(target)) return;
      setPlusPickerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (plusIme.shouldIgnoreKeyDown(event, { keys: ["Escape"], preventDefaultOnGhost: true, stopPropagationOnGhost: true })) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setPlusPickerOpen(false);
        composer.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [plusPickerOpen, composer, plusIme]);

  // Debounced workspace file search whenever `@` or `+` picker needs workspace files
  const shouldSearchFiles = Boolean(
    onSearchWorkspaceFiles
    && (paletteMode === "@" || paletteMode === "plus")
    && (activeTab === "all" || activeTab === "file"),
  );

  useEffect(() => {
    if (!shouldSearchFiles || !onSearchWorkspaceFiles) {
      setSearchingFiles(false);
      return;
    }
    const seq = ++fileSearchSeqRef.current;
    setSearchingFiles(true);
    const delay = activeQuery.length === 0 ? 0 : 85;
    const timer = window.setTimeout(() => {
      void onSearchWorkspaceFiles(activeQuery)
        .then((entries) => {
          if (fileSearchSeqRef.current !== seq) return;
          setWorkspaceFiles(Array.isArray(entries) ? entries : []);
        })
        .catch(() => {
          if (fileSearchSeqRef.current !== seq) return;
          setWorkspaceFiles([]);
        })
        .finally(() => {
          if (fileSearchSeqRef.current === seq) setSearchingFiles(false);
        });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [shouldSearchFiles, activeQuery, onSearchWorkspaceFiles]);

  // Listen for one-click "引用到对话" events emitted from the EmbeddedBrowserView toolbar
  useEffect(() => {
    const onQuoteBrowserContext = (ev: Event) => {
      const detail = (ev as CustomEvent<BrowserQuote>).detail;
      const el = composer.current;
      if (ev.defaultPrevented || !browserScopeId || detail?.scopeId !== browserScopeId
        || !el || el.offsetParent === null || pending || picking) return;
      if (detail.reference) {
        const ref = detail.reference;
        if (!isBrowserReference(ref)) return;
        onDraftChange((current) => addBrowserReference(current, ref));
      } else {
        if (!allowAttachments) return;
        const file = detail.image;
        if (!file || !detail.snippet) return;
        if (draft.attachments.length >= MAX_ATTACHMENTS) {
          setError(tr("每次最多添加 6 个附件。", "You can attach up to 6 files at a time."));
          return;
        }
        const attachment = {
          id: crypto.randomUUID(), name: file.name, type: file.type, size: file.size, file, browserSource: detail.snippet,
        };
        onDraftChange((current) => addAgentDraftInput(current, "", [attachment]));
      }
      ev.preventDefault();
      setError("");
      requestAnimationFrame(() => el.focus({ preventScroll: true }));
    };
    window.addEventListener("keyline:quote-browser-context", onQuoteBrowserContext);
    return () => window.removeEventListener("keyline:quote-browser-context", onQuoteBrowserContext);
  }, [composer, onDraftChange, browserScopeId, draft.attachments.length, pending, picking, allowAttachments, tr]);

  // Load the live system clipboard and open browser tabs whenever `+` or `@` resource palette is open
  const shouldLoadExtResources = paletteMode === "plus" || paletteMode === "@";
  useEffect(() => {
    if (!shouldLoadExtResources) return;
    let active = true;
    const delay = activeQuery.length === 0 ? 0 : 120;
    const timer = window.setTimeout(() => {
      void Promise.all([
        invoke<{
          sequence: number;
          kind: "text" | "image" | "files" | "empty";
          text?: string;
          imageWidth?: number;
          imageHeight?: number;
          imageBase64?: string;
          files?: { name: string; mime: string; size: number }[];
        }>("launcher_clipboard_preview").catch(() => null),
        invoke<BrowserWorkspaceSnapshot>("agent_workspace_rpc", { method: "browser_status", args: {} }).catch(() => null),
      ]).then(([clip, browserSnap]) => {
        if (!active) return;
        const qNorm = activeQuery.trim().toLocaleLowerCase();
        const matchingText = clip?.kind === "text" && clip.text
          && clip.text.toLocaleLowerCase().includes(qNorm);
        const matchingFiles = clip?.kind === "files" && (clip.files?.length ?? 0) > 0
          && (!qNorm || clip.files!.some((f) => f.name.toLocaleLowerCase().includes(qNorm)));
        const matchingImage = clip?.kind === "image" && Boolean(clip.imageBase64) && !qNorm;
        setQuickClipboard(clip && (matchingText || matchingImage || matchingFiles)
          && clip.kind !== "empty" ? [{
            id: String(clip.sequence),
            kind: clip.kind,
            text: clip.text,
            width: clip.imageWidth,
            height: clip.imageHeight,
            imageBase64: clip.imageBase64,
            files: clip.files,
          }] : []);
        const liveTabs = (browserSnap?.tabs ?? []).filter((t) => /^https?:\/\//i.test(t.url));
        setBrowserTabs(liveTabs);
      });
    }, delay);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [shouldLoadExtResources, activeQuery]);

  // Build flat grouped list of real concrete resources & commands
  const paletteItems = useMemo<PaletteItem[]>(() => {
    if (!paletteMode) return [];
    const q = activeQuery;
    const skillItems = (limit: number) => searchComposerSkills(availableSkills, q)
      .slice(0, limit)
      .map<PaletteItem>(skill => ({
        kind: "skill",
        key: `skill:${skill.id}`,
        group: tr("技能 · Skills", "Skills"),
        skill,
      }));

    if (paletteMode === "/") {
      const cmdMatches = slashCommands
        .map((command) => ({ command, rank: matchSlashCommand(command, q) }))
        .filter((item) => item.rank < Infinity)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 8)
        .map<PaletteItem>((item) => ({
          kind: "command",
          key: `cmd:${item.command.id}`,
          group: tr("快捷指令", "Quick Actions"),
          command: item.command,
        }));

      const projectsById = new Map(projects.map((p) => [p.id, p]));
      const activeProject = activeProjectId ? projectsById.get(activeProjectId) : undefined;
      const scopedPlaybooks = selectPlaybooksForComposer(
        playbooks.filter((p) => p.kind === "agent_prompt"),
        projects,
        { activeProjectId, query: q },
      );
      const playbookMatches = scopedPlaybooks
        .map((playbook, scopedIdx) => ({
          playbook,
          scopedIdx,
          isCurrentProject: Boolean(activeProject && playbook.projectId === activeProject.id),
          rank: matchPlaybookQuery(playbook, q),
        }))
        .filter((item) => item.rank < Infinity)
        .sort((a, b) => {
          if (a.isCurrentProject !== b.isCurrentProject) return a.isCurrentProject ? -1 : 1;
          return a.rank - b.rank || a.scopedIdx - b.scopedIdx;
        })
        .slice(0, 8)
        .map<PaletteItem>((item) => {
          const pbProj = item.playbook.projectId ? projectsById.get(item.playbook.projectId) : undefined;
          return {
            kind: "playbook",
            key: `pb:${item.playbook.id}`,
            group: item.isCurrentProject && activeProject
              ? tr("{name} · 项目专属指令", "{name} · Project Quick Actions", { name: activeProject.name })
              : (pbProj
                  ? tr("项目专属 · {name}", "Project · {name}", { name: pbProj.name })
                  : tr("通用快捷指令", "General Quick Actions")),
            playbook: item.playbook,
          };
        });

      return [...cmdMatches, ...playbookMatches, ...skillItems(8)];
    }

    if (paletteMode === "$") {
      return skillItems(10);
    }

    // Both `@` and `+` list concrete resources directly (with `+` also exposing local upload & commands)
    const out: PaletteItem[] = [];
    const isPlus = paletteMode === "plus";
    const isAll = activeTab === "all";
    const qLowerTrim = q.trim().toLowerCase();
    const isClipPriorityQuery =
      qLowerTrim === "clip"
      || qLowerTrim === "clipboard"
      || qLowerTrim.startsWith("clip ")
      || qLowerTrim.startsWith("clip:")
      || qLowerTrim === "剪贴板"
      || qLowerTrim.startsWith("剪贴板 ")
      || qLowerTrim === "粘贴";

    if (isClipPriorityQuery && (isAll || activeTab === "clipboard") && quickClipboard.length > 0) {
      for (const clip of quickClipboard.slice(0, 8)) {
        out.push({
          kind: "clipboard",
          key: `clip:${clip.id}`,
          group: tr("最近剪贴板", "Recent Clipboard"),
          clip,
        });
      }
    }

    if (isPlus && (isAll || activeTab === "file") && matchesUploadQuery(q)) {
      out.push({
        kind: "upload",
        key: "upload:local",
        group: tr("本地文件", "Local Files"),
        disabled: pending || picking || draft.attachments.length >= MAX_ATTACHMENTS,
      });
    }

    if ((isAll || activeTab === "file") && onSearchWorkspaceFiles) {
      const files = workspaceFiles.slice(0, isAll ? (isPlus ? 5 : 6) : 12);
      for (const entry of files) {
        out.push({
          kind: "file",
          key: `file:${entry.relativePath}`,
          group: tr("工作区文件", "Workspace Files"),
          entry,
        });
      }
    }

    if (isAll || activeTab === "agent") {
      const agents = mentionAgents
        .filter((agent) => !agent.archived)
        .map((agent) => ({ agent, rank: matchAgentMentionQuery(agent, q) }))
        .filter((item) => item.rank < Infinity)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, isAll ? 4 : 8);
      for (const item of agents) {
        out.push({
          kind: "agent",
          key: `agent:${item.agent.id}`,
          group: tr("伙伴", "Partners"),
          agent: item.agent,
        });
      }
    }

    if ((isAll || activeTab === "doc") && mentionDocuments.length > 0) {
      const docs = mentionDocuments
        .map((doc) => ({ doc, rank: matchDocumentQuery(doc, q) }))
        .filter((item) => item.rank < Infinity)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, isAll ? 3 : 10);
      for (const item of docs) {
        out.push({
          kind: "doc",
          key: `doc:${item.doc.id}`,
          group: tr("计划与文档", "Plans & Docs"),
          doc: item.doc,
        });
      }
    }

    if (!isClipPriorityQuery && (isAll || activeTab === "clipboard") && quickClipboard.length > 0) {
      for (const clip of quickClipboard.slice(0, isAll ? 3 : 10)) {
        out.push({
          kind: "clipboard",
          key: `clip:${clip.id}`,
          group: tr("最近剪贴板", "Recent Clipboard"),
          clip,
        });
      }
    }

    if ((isAll || activeTab === "browser") && browserTabs.length > 0) {
      const qLower = q.trim().toLowerCase();
      const tabKeyword = !qLower || "tab".startsWith(qLower) || "网页".includes(qLower) || "浏览器".includes(qLower);
      const matchedTabs = browserTabs
        .filter((tab) => tabKeyword || tab.title.toLowerCase().includes(qLower) || tab.url.toLowerCase().includes(qLower))
        .slice(0, isAll ? 4 : 10);
      for (const tab of matchedTabs) {
        out.push({
          kind: "browser_tab",
          key: `btab:${tab.tabId}`,
          group: tr("内置浏览器页签", "Browser Tabs"),
          tab,
        });
      }
    }

    if ((isAll || activeTab === "skill") && availableSkills.length > 0) {
      out.push(...skillItems(isAll ? (isPlus ? 4 : 3) : 10));
    }

    if (isPlus && (isAll || activeTab === "command") && (slashCommands.length > 0 || playbooks.length > 0)) {
      const cmds = slashCommands
        .map((command) => ({ command, rank: matchSlashCommand(command, q) }))
        .filter((item) => item.rank < Infinity)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, isAll ? 6 : 12);
      for (const item of cmds) {
        out.push({
          kind: "command",
          key: `cmd:${item.command.id}`,
          group: tr("快捷指令", "Quick Actions"),
          command: item.command,
        });
      }
      const projectsById = new Map(projects.map((p) => [p.id, p]));
      const activeProject = activeProjectId ? projectsById.get(activeProjectId) : undefined;
      const scopedPlaybooks = selectPlaybooksForComposer(
        playbooks.filter((p) => p.kind === "agent_prompt"),
        projects,
        { activeProjectId, query: q },
      );
      const pbs = scopedPlaybooks
        .map((playbook, scopedIdx) => ({
          playbook,
          scopedIdx,
          isCurrentProject: Boolean(activeProject && playbook.projectId === activeProject.id),
          rank: matchPlaybookQuery(playbook, q),
        }))
        .filter((item) => item.rank < Infinity)
        .sort((a, b) => {
          if (a.isCurrentProject !== b.isCurrentProject) return a.isCurrentProject ? -1 : 1;
          return a.rank - b.rank || a.scopedIdx - b.scopedIdx;
        })
        .slice(0, isAll ? 4 : 10);
      for (const item of pbs) {
        const pbProj = item.playbook.projectId ? projectsById.get(item.playbook.projectId) : undefined;
        out.push({
          kind: "playbook",
          key: `pb:${item.playbook.id}`,
          group: item.isCurrentProject && activeProject
            ? tr("{name} · 项目专属指令", "{name} · Project Quick Actions", { name: activeProject.name })
            : (pbProj
                ? tr("项目专属 · {name}", "Project · {name}", { name: pbProj.name })
                : tr("通用快捷指令", "General Quick Actions")),
          playbook: item.playbook,
        });
      }
    }

    return out;
  }, [
    paletteMode,
    activeQuery,
    activeTab,
    slashCommands,
    playbooks,
    projects,
    activeProjectId,
    availableSkills,
    mentionAgents,
    onSearchWorkspaceFiles,
    workspaceFiles,
    mentionDocuments,
    quickClipboard,
    browserTabs,
    pending,
    picking,
    draft.attachments.length,
    tr,
  ]);

  const paletteOpen = Boolean(
    paletteMode
    && (
      paletteMode === "plus"
      || paletteItems.length > 0
      || searchingFiles
      || paletteMode === "/"
      || paletteMode === "$"
      || (paletteMode === "@" && (activeTab !== "all" || activeQuery.length === 0))
    ),
  );

  useEffect(() => {
    setActiveIdx(0);
  }, [triggerKey, activeTab, plusQuery, plusPickerOpen]);

  // Keep active keyboard item scrolled into view smoothly
  useEffect(() => {
    if (!paletteOpen) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-cmd-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, paletteOpen]);

  const focusCaret = (pos: number) => {
    requestAnimationFrame(() => {
      const el = composer.current;
      if (el) {
        el.focus({ preventScroll: true });
        el.setSelectionRange(pos, pos);
      }
    });
  };

  /**
   * Either replaces the active inline trigger range (`/q`, `@q`, `$q`) OR inserts cleanly
   * at the current caret position when picking directly from the `+` resource picker.
   */
  const applyTextInsertion = (replacement: string): { nextText: string; nextCaret: number } => {
    if (inlineTriggerActive && activeTrigger) {
      const before = draft.text.slice(0, activeTrigger.start);
      const after = draft.text.slice(activeTrigger.end);
      const trimmedAfter = replacement === "" ? after.replace(/^[ \t]+/, "") : after;
      const nextText = `${before}${replacement}${trimmedAfter}`;
      const nextCaret = before.length + replacement.length;
      return { nextText, nextCaret };
    }
    const pos = caret === null ? draft.text.length : Math.max(0, Math.min(caret, draft.text.length));
    if (!replacement) {
      return { nextText: draft.text, nextCaret: pos };
    }
    const before = draft.text.slice(0, pos);
    const after = draft.text.slice(pos);
    const needsLeadingSpace =
      before.length > 0 && !/[\s(（[【,，。！？!?:：;；]$/u.test(before);
    const chunk = needsLeadingSpace ? ` ${replacement}` : replacement;
    const nextText = `${before}${chunk}${after}`;
    const nextCaret = before.length + chunk.length;
    return { nextText, nextCaret };
  };

  const pickPaletteItem = (item: PaletteItem) => {
    setDismissedKey(null);
    setPlusPickerOpen(false);
    setPlusQuery("");

    if (item.kind === "upload") {
      if (!item.disabled) void pickFiles();
      return;
    }

    if (item.kind === "command") {
      const { nextText, nextCaret } = applyTextInsertion("");
      if (item.command.kind === "action") {
        const remaining = nextText.trim();
        const shouldConsumeText =
          item.command.id === "new" || item.command.id === "task" || item.command.id === "schedule";
        const finalText = shouldConsumeText ? "" : nextText;
        const finalCaret = shouldConsumeText ? 0 : nextCaret;
        setCaret(finalCaret);
        onDraftChange((current) => ({
          ...current,
          text: finalText,
          ...(shouldConsumeText ? { command: undefined } : {}),
          requestId: crypto.randomUUID(),
        }));
        void onExecuteSlashAction?.(item.command, remaining);
        focusCaret(finalCaret);
        return;
      }

      setCaret(nextCaret);
      onDraftChange((current) => ({
        ...current,
        text: nextText,
        command: {
          id: item.command.id,
          label: item.command.label,
          title: item.command.title,
          placeholderHint: item.command.placeholderHint,
          allowEmptyBody: item.command.allowEmptyBody,
        },
        requestId: crypto.randomUUID(),
      }));
      focusCaret(nextCaret);
      return;
    }

    if (item.kind === "playbook") {
      const { nextText } = applyTextInsertion("");
      const remaining = nextText.trim();
      setCaret(0);
      onDraftChange((current) => ({
        ...current,
        text: "",
        requestId: crypto.randomUUID(),
      }));
      void onSelectPlaybook?.(item.playbook, remaining);
      return;
    }

    if (item.kind === "skill") {
      const { nextText, nextCaret } = applyTextInsertion("");
      setCaret(nextCaret);
      onDraftChange((current) => {
        const existing = current.skills ?? [];
        const already = existing.some((s) => s.id === item.skill.id);
        return {
          ...current,
          text: nextText,
          skills: already
            ? existing
            : [...existing, { id: item.skill.id, name: item.skill.name, description: item.skill.description }],
          requestId: crypto.randomUUID(),
        };
      });
      focusCaret(nextCaret);
      return;
    }

    if (item.kind === "agent") {
      const inserted = `@${item.agent.name} `;
      const { nextText, nextCaret } = applyTextInsertion(inserted);
      setCaret(nextCaret);
      onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
      focusCaret(nextCaret);
      return;
    }

    if (item.kind === "file") {
      const inserted = `@${item.entry.relativePath} `;
      const { nextText, nextCaret } = applyTextInsertion(inserted);
      setCaret(nextCaret);
      const refId = `file:${item.entry.relativePath}`;
      onDraftChange((current) => {
        const existing = current.contextRefs ?? [];
        const already = existing.some((r) => r.id === refId);
        return {
          ...current,
          text: nextText,
          contextRefs: already
            ? existing
            : [
                ...existing,
                {
                  id: refId,
                  kind: item.entry.kind,
                  label: item.entry.name,
                  path: item.entry.relativePath,
                },
              ],
          requestId: crypto.randomUUID(),
        };
      });
      focusCaret(nextCaret);
      return;
    }

    if (item.kind === "doc") {
      const { nextText, nextCaret } = applyTextInsertion("");
      setCaret(nextCaret);
      const refId = `doc:${item.doc.id}`;
      onDraftChange((current) => {
        const existing = current.contextRefs ?? [];
        const already = existing.some((r) => r.id === refId);
        return {
          ...current,
          text: nextText,
          contextRefs: already
            ? existing
            : [
                ...existing,
                {
                  id: refId,
                  kind: "doc",
                  label: item.doc.title,
                  docId: item.doc.id,
                  docKind: item.doc.kind,
                },
              ],
          requestId: crypto.randomUUID(),
        };
      });
      focusCaret(nextCaret);
      return;
    }

    if (item.kind === "clipboard") {
      if (item.clip.kind === "text" && item.clip.text) {
        const { nextText, nextCaret } = applyTextInsertion(`${item.clip.text}\n`);
        setCaret(nextCaret);
        onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
        focusCaret(nextCaret);
        return;
      }
      if (item.clip.kind === "image") {
        const { nextText, nextCaret } = applyTextInsertion("");
        setCaret(nextCaret);
        onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
        void Promise.resolve(item.clip.imageBase64 ?? "")
          .then((base64) => {
            const bin = atob(base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const file = new File([bytes], `clipboard-${item.clip.id.slice(0, 6)}.png`, { type: "image/png" });
            addFiles([file]);
          })
          .catch(() => setError(tr("无法读取剪贴板图片记录。", "Unable to read clipboard image.")));
        focusCaret(nextCaret);
        return;
      }
      if (item.clip.kind === "files") {
        if (!allowAttachments) return;
        const { nextText, nextCaret } = applyTextInsertion("");
        setCaret(nextCaret);
        onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
        const remaining = Math.max(0, MAX_ATTACHMENTS - draft.attachments.length);
        void invoke<ClipboardFilesResult>("agent_read_clipboard_files", { limit: remaining })
          .then((res) => {
            if (res.status === "files" && res.files.length > 0) {
              setError("");
              onDraftChange((current) => addAgentDraftInput(
                current,
                "",
                res.files.map((f) => ({
                  id: f.id,
                  contextId: f.contextId,
                  name: f.name,
                  type: f.mime,
                  size: f.size,
                })),
              ));
            } else if (res.status === "error") {
              setError(res.message);
            }
          })
          .catch(() => setError(tr("无法读取剪贴板文件。", "Unable to read clipboard files.")));
        focusCaret(nextCaret);
      }
      return;
    }

    if (item.kind === "browser_tab") {
      const { nextText, nextCaret } = applyTextInsertion("");
      setCaret(nextCaret);
      onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
      setPicking(true);
      setError("");
      const input = composer.current;
      void createBrowserReference(item.tab, browserScopeId ?? "new")
        .then((ref) => {
          if (input && composer.current === input && browserScopeId === activeBrowserScope.current) {
            onDraftChange((current) => addBrowserReference(current, ref));
          }
        })
        .catch((err) => setError(displayError(err)))
        .finally(() => setPicking(false));
      focusCaret(nextCaret);
    }
  };

  const contextPaths = useMemo(
    () => (draft.contextRefs ?? []).flatMap((ref) => (ref.kind !== "browser" && ref.path ? [ref.path] : [])),
    [draft.contextRefs],
  );

  const syntaxSegments = useMemo(
    () =>
      tokenizeComposerSyntax(draft.text, {
        agents: mentionAgents,
        commands: slashCommands,
        playbooks,
        skills: availableSkills,
        contextPaths,
      }),
    [draft.text, mentionAgents, slashCommands, playbooks, availableSkills, contextPaths],
  );

  const hasSyntaxHighlights = useMemo(
    () => syntaxSegments.some((seg) => seg.kind !== "text"),
    [syntaxSegments],
  );

  const lastBackdropWidthRef = useRef(0);

  const syncBackdropScroll = useCallback(() => {
    const input = composer.current;
    const backdrop = backdropRef.current;
    if (!input || !backdrop) return;
    backdrop.scrollTop = input.scrollTop;
    backdrop.scrollLeft = input.scrollLeft;
  }, [composer]);

  const syncBackdropWidth = useCallback((explicitWidth?: number) => {
    const input = composer.current;
    const backdrop = backdropRef.current;
    if (!input || !backdrop) return;
    const width = explicitWidth ?? input.clientWidth;
    if (width > 0 && width !== lastBackdropWidthRef.current) {
      lastBackdropWidthRef.current = width;
      backdrop.style.width = `${width}px`;
    }
    backdrop.scrollTop = input.scrollTop;
    backdrop.scrollLeft = input.scrollLeft;
  }, [composer]);

  const fitHeight = useCallback((explicitWidth?: number) => {
    const input = composer.current;
    if (!input) return;
    const width = explicitWidth ?? input.clientWidth;
    if (!width) return;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
    syncBackdropWidth(width);
  }, [composer, syncBackdropWidth]);

  useLayoutEffect(() => {
    fitHeight();
  }, [fitHeight, draft.text, hasSyntaxHighlights]);

  useEffect(() => {
    const input = composer.current;
    if (!input || typeof ResizeObserver === "undefined") return;
    let width = input.clientWidth;
    let frame = 0;
    const resize = new ResizeObserver((entries) => {
      const nextWidth = Math.round(entries[0]?.contentRect.width ?? input.clientWidth);
      if (!nextWidth || nextWidth === width || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        width = input.clientWidth;
        fitHeight(width);
      });
    });
    resize.observe(input);
    return () => {
      resize.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [composer, fitHeight]);

  function send(options?: AgentComposerSubmitOptions) {
    if (!canSend) return;
    if (voice.listening) voice.stop();
    setError("");
    void onSubmit(draft, options).catch((failure) => setError(displayError(failure)));
  }

  function addFiles(files: File[]) {
    if (!allowAttachments || !files.length || pending || picking) return;
    if (files.some((file) => file.size <= 0)) {
      setError(tr("不能添加空文件。", "Cannot add empty files."));
      return;
    }
    if (draft.attachments.length + files.length > MAX_ATTACHMENTS) {
      setError(tr("每次最多添加 6 个附件。", "You can attach up to 6 files at a time."));
      return;
    }
    setError("");
    onDraftChange((current) =>
      addAgentDraftInput(
        current,
        "",
        files.map((file) => ({
          id: crypto.randomUUID(),
          name: file.name,
          type: file.type,
          size: file.size,
          file,
        })),
      ),
    );
  }

  async function pickFiles() {
    const limit = MAX_ATTACHMENTS - draft.attachments.length;
    if (!allowAttachments || pending || picking || limit < 1) return;
    setPicking(true);
    setError("");
    try {
      const attachments = await invoke<AgentDraftAttachment[]>("agent_pick_files", { limit });
      onDraftChange((current) => addAgentDraftInput(current, "", attachments));
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      setPicking(false);
      composer.current?.focus({ preventScroll: true });
    }
  }

  const hasDirectiveChips = Boolean(
    draft.command
    || (draft.skills?.length ?? 0) > 0
    || (draft.contextRefs?.length ?? 0) > 0,
  );
  const hasContextTray = Boolean(
    (draft.quotes?.length ?? 0) > 0
    || hasDirectiveChips
    || draft.attachments.length > 0,
  );

  const visibleTabs: { id: ResourceCategoryTab; label: string }[] =
    paletteMode === "plus"
      ? [
          { id: "all", label: tr("全部", "All") },
          { id: "file", label: tr("文件", "Files") },
          ...(quickClipboard.length > 0 ? [{ id: "clipboard" as const, label: tr("剪贴板", "Clipboard") }] : []),
          ...(browserTabs.length > 0 ? [{ id: "browser" as const, label: tr("网页", "Web") }] : []),
          ...(mentionAgents.length > 0 ? [{ id: "agent" as const, label: tr("伙伴", "Partners") }] : []),
          ...(availableSkills.length > 0 ? [{ id: "skill" as const, label: tr("技能", "Skills") }] : []),
          ...(mentionDocuments.length > 0 ? [{ id: "doc" as const, label: tr("文档", "Docs") }] : []),
          ...(slashCommands.length > 0 ? [{ id: "command" as const, label: tr("指令", "Actions") }] : []),
        ]
      : paletteMode === "@"
        ? [
            { id: "all", label: tr("全部", "All") },
            ...(mentionAgents.length > 0 ? [{ id: "agent" as const, label: tr("伙伴", "Partners") }] : []),
            ...(onSearchWorkspaceFiles ? [{ id: "file" as const, label: tr("文件", "Files") }] : []),
            ...(quickClipboard.length > 0 ? [{ id: "clipboard" as const, label: tr("剪贴板", "Clipboard") }] : []),
            ...(browserTabs.length > 0 ? [{ id: "browser" as const, label: tr("网页", "Web") }] : []),
            ...(mentionDocuments.length > 0 ? [{ id: "doc" as const, label: tr("文档", "Docs") }] : []),
            ...(availableSkills.length > 0 ? [{ id: "skill" as const, label: tr("技能", "Skills") }] : []),
          ]
        : [];

  const savedCommand = draft.command && BUILTIN_SLASH_COMMANDS.find((cmd) => cmd.id === draft.command?.id);
  const effectivePlaceholder = savedCommand?.placeholderHint || draft.command?.placeholderHint || placeholder;
  const clampedActiveIdx = paletteItems.length > 0 ? activeIdx % paletteItems.length : 0;

  const activeNoticeText = error || notice || "";
  const activePermissionKind = voice.permissionKind ?? detectSystemPermissionFromMessage(activeNoticeText);

  return (
    <>
    <form
      className={className ? `agent-composer ${className}` : "agent-composer"}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onDragOver={(event) => {
        if (allowAttachments && event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!allowAttachments || !event.dataTransfer.files.length) return;
        event.preventDefault();
        addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {activePermissionKind ? (
        <PermissionPromptBanner
          kind={activePermissionKind}
          onDismiss={() => {
            setError("");
            voice.clearError();
          }}
        />
      ) : activeNoticeText ? (
        <div className="agent-composer-notice-card" role="alert">
          <span className="agent-composer-notice-dot" aria-hidden="true" />
          <span className="agent-composer-notice-text">{activeNoticeText}</span>
          {(error || (notice && onDismissNotice)) && (
            <Tooltip content={tr("关闭提示", "Dismiss notice")} placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="kl-perm-dismiss"
                aria-label={tr("关闭提示", "Dismiss notice")}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setError("");
                  voice.clearError();
                  onDismissNotice?.();
                }}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                  <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
                </svg>
              </button>
            )} />
          )}
        </div>
      ) : null}
      <div
        className="agent-composer-box keyline-editor-surface"
        data-state-tone={stateTone || undefined}
      >
        {paletteOpen && paletteMode && (
          <div
            ref={popoverRef}
            className="agent-cmd-popover"
            data-placement={popoverPlacement}
            role="listbox"
            aria-label={
              paletteMode === "plus"
                ? tr("添加文件、引用资源或快捷指令", "Add files, reference resources, or run quick actions")
                : paletteMode === "/"
                  ? tr("选择快捷指令或技能", "Choose a quick action or skill")
                  : paletteMode === "$"
                    ? tr("选择要调用的技能", "Choose a skill to invoke")
                    : mentionAgents.length > 0
                      ? tr("引用伙伴、工作区文件或文档", "Reference a partner, workspace file, or document")
                      : tr("引用工作区文件或文档", "Reference a workspace file or document")
            }
          >
            {paletteMode === "plus" && (
              <div className="agent-cmd-search-bar">
                <svg className="agent-cmd-search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="7.2" cy="7.2" r="4.6" />
                  <path d="m10.7 10.7 2.8 2.8" />
                </svg>
                <input
                  ref={plusSearchRef}
                  type="text"
                  className="agent-cmd-search-input"
                  value={plusQuery}
                  placeholder={
                    mentionAgents.length > 0
                      ? tr("搜索工作区文件、伙伴、技能或指令…", "Search workspace files, partners, skills, or actions...")
                      : tr("搜索工作区文件、文档、技能或指令…", "Search workspace files, docs, skills, or actions...")
                  }
                  onChange={(event) => setPlusQuery(event.target.value)}
                  onCompositionStart={plusIme.onCompositionStart}
                  onCompositionEnd={plusIme.onCompositionEnd}
                  onBlur={plusIme.onBlur}
                  onKeyDown={(event) => {
                    if (plusIme.shouldIgnoreKeyDown(event, { stopPropagationOnGhost: true })) return;
                    if (event.key === "ArrowDown" && paletteItems.length > 0) {
                      event.preventDefault();
                      setActiveIdx((prev) => (prev + 1) % paletteItems.length);
                      return;
                    }
                    if (event.key === "ArrowUp" && paletteItems.length > 0) {
                      event.preventDefault();
                      setActiveIdx((prev) => (prev - 1 + paletteItems.length) % paletteItems.length);
                      return;
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setPlusPickerOpen(false);
                      composer.current?.focus({ preventScroll: true });
                      return;
                    }
                    if ((event.key === "Enter" || event.key === "Tab") && paletteItems.length > 0) {
                      event.preventDefault();
                      const chosen = paletteItems[clampedActiveIdx];
                      if (chosen) pickPaletteItem(chosen);
                    }
                  }}
                />
                {plusQuery && (
                  <Tooltip content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="agent-cmd-search-clear"
                      aria-label={tr("清空搜索", "Clear search")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => setPlusQuery("")}
                    >
                      ×
                    </button>
                  )} />
                )}
              </div>
            )}

            <div className="agent-cmd-head">
              {visibleTabs.length > 2 ? (
                <div className="agent-cmd-tabs" role="tablist" aria-label={tr("资源分类", "Resource categories")}>
                  {visibleTabs.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === tab.id}
                      className="agent-cmd-tab"
                      data-active={activeTab === tab.id || undefined}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        setActiveTab(tab.id);
                      }}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="agent-cmd-head-title">
                  {paletteMode === "/"
                    ? tr("指令与技能", "Actions & Skills")
                    : paletteMode === "$"
                      ? tr("调用技能", "Invoke Skill")
                      : tr("提及与引用", "Mentions & References")}
                </span>
              )}
              <span className="agent-cmd-head-meta">
                {searchingFiles
                  ? tr("索引工作区…", "Indexing workspace...")
                  : paletteMode === "plus"
                    ? ""
                    : activeQuery
                      ? `${paletteMode}${activeQuery}`
                      : paletteMode === "/"
                        ? tr("输入关键词筛选", "Type to filter")
                        : paletteMode === "$"
                          ? tr("搜索技能或插件名称", "Search skills or plugins")
                          : tr("输入名称或路径", "Type name or path")}
              </span>
            </div>

            <div className="agent-cmd-list" ref={listRef}>
              {workbenchContext && paletteMode === "plus" && !activeQuery && activeTab === "all" && (
                <button
                  type="button"
                  className="agent-cmd-item"
                  data-context-kind={workbenchContext.kind}
                  title={workbenchContext.label}
                  aria-label={workbenchContext.disabled
                    ? tr("恢复上下文 {name}", "Restore context {name}", { name: workbenchContext.label })
                    : tr("移除上下文 {name}", "Remove context {name}", { name: workbenchContext.label })}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => {
                    workbenchContext.onRemove();
                    setPlusPickerOpen(false);
                    composer.current?.focus({ preventScroll: true });
                  }}
                >
                  <span className="agent-cmd-glyph" aria-hidden="true">
                    <WorkbenchContextGlyph kind={workbenchContext.kind} />
                  </span>
                  <span className="agent-cmd-copy">
                    <span className="agent-cmd-name">
                      {tr("当前上下文 · {name}", "Current context · {name}", { name: workbenchContext.label })}
                    </span>
                    <span className="agent-cmd-sub">
                      {workbenchContext.disabled
                        ? tr("本次不附带引用", "Omitted from this message")
                        : tr("AI 可按需读取，本次可移除", "AI can read on demand. Remove for this message.")}
                    </span>
                  </span>
                  <span className="agent-cmd-tag">
                    {workbenchContext.disabled ? tr("恢复", "Restore") : tr("移除", "Remove")}
                  </span>
                </button>
              )}
              {paletteMode === "plus" && !activeQuery && (activeTab === "all" || activeTab === "file") && (
                <DesktopReferences
                  key={JSON.stringify([returnOrgId, browserScopeId])}
                  disabled={pending || picking}
                  remaining={MAX_ATTACHMENTS - draft.attachments.length}
                  existing={draft.attachments}
                  onAttach={(files, native) => {
                    const attachments: AgentDraftAttachment[] = [
                      ...files.map(file => ({
                        id: crypto.randomUUID(), name: file.name, type: file.type,
                        size: file.size, file, selectedText: file.selectedText,
                      })),
                      ...native.map(({ id, contextId, name, mime, size }) => ({
                        id, contextId, name, type: mime, size,
                      })),
                    ];
                    setError("");
                    onDraftChange(current => addAgentDraftInput(current, "", attachments));
                    setPlusPickerOpen(false);
                    composer.current?.focus({ preventScroll: true });
                  }}
                />
              )}
              {returnOrgId && isTauri() && paletteMode === "plus" && !activeQuery && (activeTab === "all" || activeTab === "file") &&
                <div className="work-history-actions">
                  <button type="button" onClick={()=>{setPlusPickerOpen(false);setHistoryMode("search");}}>
                    <WorkHistoryIcon kind="history" />{tr("引用历史工作", "Use previous work")}</button>
                  {browserScopeId?.startsWith("task:") &&
                    <button type="button" onClick={()=>{setPlusPickerOpen(false);setHistoryMode("versions");}}>
                      <WorkHistoryIcon kind="versions" />{tr("本任务的材料与版本", "Files and versions")}</button>}
                </div>}
              {paletteItems.length === 0 ? (
                <div className="agent-cmd-empty">
                  {searchingFiles
                    ? tr("正在检索工作区文件…", "Searching workspace files...")
                    : activeQuery
                      ? tr("没有找到与「{query}」匹配的项", 'No matches found for "{query}"', { query: activeQuery })
                      : activeTab === "file"
                        ? tr("当前工作区暂无可引用的文件", "No referenceable files in the current workspace")
                        : tr("暂无可选项", "No options available")}
                </div>
              ) : (
                paletteItems.map((item, index) => {
                  const prevGroup = index > 0 ? paletteItems[index - 1]!.group : null;
                  const hasMultipleGroups =
                    paletteMode === "/"
                    || activeTab === "all"
                    || (paletteMode === "plus" && activeTab === "file");
                  const showGroupHeader = item.group !== prevGroup && hasMultipleGroups && paletteMode !== "$";
                  const isActive = index === clampedActiveIdx;

                  return (
                    <div key={item.key} className="agent-cmd-row-wrap">
                      {showGroupHeader && (
                        <div className="agent-cmd-group-label" aria-hidden="true">
                          {item.group}
                        </div>
                      )}
                      <button
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        data-cmd-active={isActive || undefined}
                        disabled={item.kind === "upload" ? item.disabled : false}
                        className="agent-cmd-item"
                        onMouseEnter={() => setActiveIdx(index)}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          pickPaletteItem(item);
                        }}
                      >
                        {item.kind === "upload" && (
                          <>
                            <span className="agent-cmd-glyph" data-kind="command" aria-hidden="true">
                              <UploadGlyph />
                            </span>
                            <span className="agent-cmd-copy">
                              <span className="agent-cmd-title-row">
                                <span className="agent-cmd-name">{tr("添加本地文件或图片", "Add local files or images")}</span>
                              </span>
                              <span className="agent-cmd-sub">{tr("从电脑选取附件上传，最多 6 个", "Choose attachments from your computer (up to 6)")}</span>
                            </span>
                            <span className="agent-cmd-tag">{tr("附件", "Attach")}</span>
                          </>
                        )}

                        {item.kind === "command" && (
                          <>
                            <span className="agent-cmd-glyph" data-kind="command" aria-hidden="true">
                              <SlashCommandIcon id={item.command.id} />
                            </span>
                            <span className="agent-cmd-copy">
                              <span className="agent-cmd-title-row">
                                <span className="agent-cmd-token">{item.command.label}</span>
                                <span className="agent-cmd-name">{item.command.title}</span>
                              </span>
                              <span className="agent-cmd-sub">{item.command.description}</span>
                            </span>
                            <span className="agent-cmd-tag" data-tone={item.command.kind}>
                              {item.command.kind === "mode" ? tr("模式", "Mode") : tr("执行", "Action")}
                            </span>
                          </>
                        )}

                        {item.kind === "playbook" && (() => {
                          const varCount = item.playbook.promptTemplate
                            ? extractPlaybookVariables(item.playbook.promptTemplate).length
                            : 0;
                          return (
                            <>
                              <span className="agent-cmd-glyph" data-kind="command" aria-hidden="true">
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M8.8 2.2 4.3 8.6h3.5l-.6 5.2 4.5-6.4H8.2l.6-5.2Z" />
                                </svg>
                              </span>
                              <span className="agent-cmd-copy">
                                <span className="agent-cmd-title-row">
                                  <span className="agent-cmd-token">{playbookSlashLabel(item.playbook)}</span>
                                  <span className="agent-cmd-name">{item.playbook.title}</span>
                                </span>
                                <span className="agent-cmd-sub">
                                  {item.playbook.description || item.playbook.promptTemplate?.slice(0, 72) || tr("复用此常用流程", "Reuse this workflow")}
                                </span>
                              </span>
                              <span className="agent-cmd-tag" data-tone="mode">
                                {varCount > 0
                                  ? tr("{count} 参数", varCount === 1 ? "{count} param" : "{count} params", { count: varCount })
                                  : (item.playbook.defaultMode === "task" ? tr("任务", "Task") : tr("流程", "Flow"))}
                              </span>
                            </>
                          );
                        })()}

                        {item.kind === "skill" && (
                          <SkillMenuItem skill={item.skill} prefix={paletteMode === "$" ? "$" : "/"} />
                        )}

                        {item.kind === "agent" && (
                          <>
                            {mentionPartnerMap?.get(item.agent.id) ? (
                              <PartnerAvatar
                                agent={mentionPartnerMap.get(item.agent.id)}
                                size="xs"
                                fallbackLabel={agentMonogram(item.agent.name)}
                              />
                            ) : (
                              <span className="agent-mention-avatar" aria-hidden="true">
                                {agentMonogram(item.agent.name)}
                              </span>
                            )}
                            <span className="agent-cmd-copy">
                              <span className="agent-cmd-title-row">
                                <span className="agent-cmd-name">{item.agent.name}</span>
                              </span>
                              {(item.agent.roleTitle || item.agent.description) && (
                                <span className="agent-cmd-sub">
                                  {item.agent.roleTitle || item.agent.description}
                                </span>
                              )}
                            </span>
                            <span className="agent-cmd-tag">{tr("伙伴", "Partner")}</span>
                          </>
                        )}

                        {item.kind === "file" && (
                          <>
                            <span className="agent-cmd-glyph" data-kind={item.entry.kind} aria-hidden="true">
                              <FileGlyph isDir={item.entry.kind === "dir"} />
                            </span>
                            <span className="agent-cmd-copy">
                              <span className="agent-cmd-title-row">
                                <span className="agent-cmd-name">{item.entry.name}</span>
                              </span>
                              <span className="agent-cmd-sub agent-cmd-path">
                                {item.entry.relativePath.includes("/")
                                  ? parentDirOf(item.entry.relativePath)
                                  : tr("工作区根目录", "Workspace root")}
                              </span>
                            </span>
                            <span className="agent-cmd-tag">
                              {item.entry.kind === "dir" ? tr("目录", "Folder") : tr("文件", "File")}
                            </span>
                          </>
                        )}

                        {item.kind === "doc" && (
                          <>
                            <span className="agent-cmd-glyph" data-kind="doc" aria-hidden="true">
                              <DocGlyph isPlan={false} />
                            </span>
                            <span className="agent-cmd-copy">
                              <span className="agent-cmd-title-row">
                                <span className="agent-cmd-name">{item.doc.title}</span>
                              </span>
                              <span className="agent-cmd-sub">
                                {item.doc.summary || tr("工作区文档", "Workspace document")}
                              </span>
                            </span>
                            <span className="agent-cmd-tag">
                              {tr("文档", "Doc")}
                            </span>
                          </>
                        )}

                        {item.kind === "clipboard" && (
                          <>
                            <span className="agent-cmd-glyph" data-kind="file" aria-hidden="true">
                              {item.clip.kind === "image"
                                ? "🖼"
                                : item.clip.kind === "files"
                                  ? (item.clip.files?.some((f) => f.mime.startsWith("video/")) ? "🎬" : "📎")
                                  : "📋"}
                            </span>
                            <span className="agent-cmd-copy">
                              <span className="agent-cmd-title-row">
                                <span className="agent-cmd-name">
                                  {item.clip.kind === "image"
                                    ? `${tr("剪贴板图片", "Clipboard image")}${item.clip.width && item.clip.height ? ` (${item.clip.width}×${item.clip.height})` : ""}`
                                    : item.clip.kind === "files"
                                      ? ((item.clip.files?.length ?? 0) > 1
                                          ? tr("{first} 等 {count} 个文件", "{first} and {count} files", {
                                              first: item.clip.files![0]!.name,
                                              count: item.clip.files!.length,
                                            })
                                          : (item.clip.files?.[0]?.name || tr("剪贴板文件", "Clipboard file")))
                                      : (item.clip.text?.replace(/\s+/g, " ").trim().slice(0, 48) || tr("剪贴板文本", "Clipboard text"))}
                                </span>
                              </span>
                              {item.clip.kind === "text" && item.clip.text && (
                                <span className="agent-cmd-sub">
                                  {item.clip.text.replace(/\s+/g, " ").trim().slice(0, 80)}
                                </span>
                              )}
                              {item.clip.kind === "files" && item.clip.files && item.clip.files.length > 0 && (
                                <span className="agent-cmd-sub">
                                  {tr("从剪贴板直接添加为附件", "Attach directly from clipboard")}
                                </span>
                              )}
                            </span>
                            <span className="agent-cmd-tag">
                              {item.clip.id === "__live_clipboard__" ? tr("当前剪贴板", "Current") : tr("剪贴板", "Clipboard")}
                            </span>
                          </>
                        )}

                        {item.kind === "browser_tab" && (
                          <>
                            <span className="agent-cmd-glyph" data-kind="doc" aria-hidden="true">🌐</span>
                            <span className="agent-cmd-copy">
                              <span className="agent-cmd-title-row">
                                <span className="agent-cmd-name">{item.tab.title || item.tab.url}</span>
                              </span>
                              <span className="agent-cmd-sub">{item.tab.url}</span>
                            </span>
                            <span className="agent-cmd-tag">{tr("网页", "Web")}</span>
                          </>
                        )}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="agent-cmd-foot" aria-hidden="true">
              <span>{tr("↑↓ 切换", "↑↓ Navigate")}</span>
              <span>{tr("Enter / Tab 选用", "Enter / Tab Select")}</span>
              <span>{tr("Esc 关闭", "Esc Close")}</span>
            </div>
          </div>
        )}

        {statusBanner}

        {showReviewQueue && (
          <ReviewQueueDock
            disabled={pending}
            onInsertPrompt={(formattedPrompt) => {
              onDraftChange((current) => {
                const prefix = current.text.trimEnd();
                const nextText = prefix ? `${prefix}\n\n${formattedPrompt}\n` : `${formattedPrompt}\n`;
                return { ...current, text: nextText, requestId: crypto.randomUUID() };
              });
              requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }));
            }}
            onSendPrompt={async (formattedPrompt) => {
              if (pending) return;
              if (voice.listening) voice.stop();
              setError("");
              const prefix = draft.text.trimEnd();
              const nextText = prefix ? `${prefix}\n\n${formattedPrompt}` : formattedPrompt;
              const submission: AgentDraft = {
                ...draft,
                text: nextText,
                requestId: crypto.randomUUID(),
              };
              try {
                await onSubmit(submission);
              } catch (failure) {
                setError(displayError(failure));
                throw failure;
              }
            }}
          />
        )}

        {recipient && (
          <div className="agent-composer-recipient" title={recipient}>
            <AgentTopicGlyph create={false} />
            <span>
              {recipient === "新话题" || recipient === "New Topic" || recipient === "New topic"
                ? tr("回复新话题", "Replying to new topic")
                : tr("回复「{recipient}」", 'Replying to "{recipient}"', { recipient })}
            </span>
          </div>
        )}

        {(draft.task || draft.replyTo) && (
          <div className="agent-draft-references">
            {draft.task && (
              <div className="agent-draft-reference">
                <button
                  className="agent-draft-reference-link"
                  type="button"
                  onClick={() => draft.task && onOpenTask?.(draft.task.id)}
                >
                  <strong>{tr("继续任务", "Continue Task")}</strong>
                  <span>{draft.task.title}</span>
                </button>
                <Tooltip content={tr("移除任务", "Remove task")} placement="up" renderAnchor={(props) => (
                  <Button
                    {...props}
                    variant="text"
                    size="small"
                    iconOnly
                    disabled={pending}
                    aria-label={tr("移除任务", "Remove task")}
                    onClick={() =>
                      onDraftChange((current) => ({ ...current, task: undefined, requestId: crypto.randomUUID() }))
                    }
                  >
                    ×
                  </Button>
                )} />
              </div>
            )}
            {draft.replyTo && (
              <div className="agent-draft-reference">
                <button
                  className="agent-draft-reference-link"
                  type="button"
                  onClick={() => draft.replyTo && onOpenMessage?.(draft.replyTo.id)}
                >
                  <strong>
                    {draft.replyTo.role === "user"
                      ? tr("引用你的消息", "Quoting your message")
                      : tr("引用 Agent", "Quoting Agent")}
                  </strong>
                  <span>{draft.replyTo.excerpt}</span>
                </button>
                <Tooltip content={tr("移除引用", "Remove quote")} placement="up" renderAnchor={(props) => (
                  <Button
                    {...props}
                    variant="text"
                    size="small"
                    iconOnly
                    disabled={pending}
                    aria-label={tr("移除引用", "Remove quote")}
                    onClick={() =>
                      onDraftChange((current) => ({ ...current, replyTo: undefined, requestId: crypto.randomUUID() }))
                    }
                  >
                    ×
                  </Button>
                )} />
              </div>
            )}
          </div>
        )}

        {hasContextTray && (
          <div
            className="agent-composer-context-tray"
            role="group"
            aria-label={tr("已引用的内容与附件", "Quoted excerpts, references, and attachments")}
          >
            {(draft.quotes?.length ?? 0) > 0 && (
              <div className="agent-draft-quotes" role="group" aria-label={tr("已引用的对话片段", "Quoted excerpts")}>
                {draft.quotes!.map((quote) => {
                  const previewing = activeQuotePreviewId === quote.id;
                  return (
                    <span
                      key={quote.id}
                      className="agent-draft-quote"
                      data-preview-open={previewing || undefined}
                    >
                      <button
                        ref={(el) => {
                          if (el) {
                            quoteAnchorRefs.current.set(quote.id, el);
                          } else {
                            quoteAnchorRefs.current.delete(quote.id);
                          }
                        }}
                        type="button"
                        className="agent-draft-quote-toggle"
                        aria-expanded={previewing}
                        aria-haspopup="dialog"
                        title={tr("点击浮层查看引用全文", "Click to view full quoted excerpt")}
                        onClick={() =>
                          setActiveQuotePreviewId((curr) => (curr === quote.id ? null : quote.id))
                        }
                      >
                        <span className="agent-draft-quote-rail" aria-hidden="true" />
                        <span className="agent-draft-quote-content">
                          {quote.sourceLabel && (
                            <span className="agent-draft-quote-source">{quote.sourceLabel}</span>
                          )}
                          <span className="agent-draft-quote-text">
                            {formatQuotePreviewText(quote.text)}
                          </span>
                        </span>
                      </button>
                      <Tooltip content={tr("移除引用", "Remove quote")} placement="up" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="agent-draft-quote-remove"
                          disabled={pending}
                          aria-label={tr("移除引用", "Remove quote")}
                          onClick={(event) => {
                            event.stopPropagation();
                            removeDraftQuote(quote.id);
                          }}
                        >
                          <ComposerChipCloseIcon />
                        </button>
                      )} />
                    </span>
                  );
                })}
              </div>
            )}

            {hasDirectiveChips && (
              <div className="agent-composer-chips" role="group" aria-label={tr("已选指令与引用上下文", "Selected actions and referenced context")}>
                {draft.command && (
                  <span className="agent-composer-chip" data-kind="command" title={draft.command.title}>
                    <span className="agent-composer-chip-token">{draft.command.label}</span>
                    <span className="agent-composer-chip-label">{draft.command.title}</span>
                    <Tooltip content={tr("移除指令", "Remove action")} placement="up" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="agent-composer-chip-remove"
                        disabled={pending}
                        aria-label={tr("移除指令 {label}", "Remove action {label}", { label: draft.command!.label })}
                        onClick={() =>
                          onDraftChange((current) => ({
                            ...current,
                            command: undefined,
                            requestId: crypto.randomUUID(),
                          }))
                        }
                      >
                        <ComposerChipCloseIcon />
                      </button>
                    )} />
                  </span>
                )}
                {(draft.skills ?? []).map((skill) => {
                  const { chip, detail } = composerSkillDisplay(availableSkills.find(s => s.id === skill.id) ?? skill);
                  return (
                    <span
                      key={`chip-skill-${skill.id}`}
                      className="agent-composer-chip"
                      data-kind="skill"
                      title={detail ? chip + " — " + detail : chip}
                    >
                      <span className="agent-composer-chip-icon" aria-hidden="true">
                        <SkillSparkleGlyph />
                      </span>
                      <span className="agent-composer-chip-label">{chip}</span>
                      <Tooltip content={tr("移除技能", "Remove skill")} placement="up" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="agent-composer-chip-remove"
                          disabled={pending}
                          aria-label={tr("移除技能 {name}", "Remove skill {name}", { name: chip })}
                          onClick={() =>
                            onDraftChange((current) => ({
                              ...current,
                              skills: (current.skills ?? []).filter((s) => s.id !== skill.id),
                              requestId: crypto.randomUUID(),
                            }))
                          }
                        >
                          <ComposerChipCloseIcon />
                        </button>
                      )} />
                    </span>
                  );
                })}
                {(draft.contextRefs ?? []).map((ref) => (
                  <span
                    key={`chip-ref-${ref.id}`}
                    className="agent-composer-chip"
                    data-kind={ref.kind}
                    title={ref.kind === "browser" ? ref.host + " · " + browserReferenceName(ref) : ref.path || ref.label}
                  >
                    <span className="agent-composer-chip-icon" aria-hidden="true">
                      {ref.kind === "browser" ? "@" : ref.kind === "doc" ? (
                        <DocGlyph isPlan={ref.docKind === "plan"} />
                      ) : (
                        <FileGlyph isDir={ref.kind === "dir"} />
                      )}
                    </span>
                    <span className="agent-composer-chip-label">{ref.kind === "browser" ? browserReferenceName(ref) : ref.label}</span>
                    <Tooltip content={tr("移除引用", "Remove reference")} placement="up" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="agent-composer-chip-remove"
                        disabled={pending}
                        aria-label={tr("移除引用 {label}", "Remove reference {label}", { label: ref.label })}
                        onClick={() =>
                          onDraftChange((current) => ({
                            ...current,
                            contextRefs: (current.contextRefs ?? []).filter((item) => item.id !== ref.id),
                            requestId: crypto.randomUUID(),
                          }))
                        }
                      >
                        <ComposerChipCloseIcon />
                      </button>
                    )} />
                  </span>
                ))}
              </div>
            )}

            {draft.attachments.length > 0 && (
              <div className="agent-attachments" role="group" aria-label={tr("已添加的附件", "Attachments")}>
                {draft.attachments.map((attachment) => (
                  <ComposerAttachmentChip
                    key={attachment.id}
                    attachment={attachment}
                    pending={pending}
                    onPreview={() => setPreviewAttachmentId(attachment.id)}
                    onRemove={() => {
                      setPreviewAttachmentId((curr) => (curr === attachment.id ? null : curr));
                      onDraftChange((current) => ({
                        ...current,
                        requestId: crypto.randomUUID(),
                        attachments: current.attachments.filter((item) => item.id !== attachment.id),
                      }));
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {(historyMode || draft.attachments.length > 0 || (returnOrgId && draft.text.trim().length > 1)) && !pending && !picking && (
          <ComposerMaterialTools
            key={JSON.stringify([returnOrgId, browserScopeId, ...draft.attachments.map(a => a.id)])}
            items={draft.attachments}
            projectId={activeProjectId ?? undefined}
            historyMode={historyMode}
            disableHistory={Boolean(draft.task || draft.replyTo)}
            onHistoryClose={()=>{setHistoryMode(undefined);composer.current?.focus({preventScroll:true});}}
            onReference={(items,text)=>{
              const attachments: AgentDraftAttachment[]=items.map(item=>{
                const existing=draft.attachments.find(a=>a.id===item.id);
                if (existing && historyMode!=="search" && browserScopeId?.startsWith("task:")) {
                  return {...existing,workRelation:item.previousId || item.batch ?
                    {taskId:browserScopeId.slice(5),previousId:item.previousId,batch:item.batch} : undefined};
                }
                return existing ?? {id:item.id,name:item.name,type:item.type||item.mime,
                  artifactId:item.artifactId,size:item.size};
              });
              // The new attachments remount ComposerMaterialTools, aborting its
              // in-flight handler before it can dismiss the manual history.
              setHistoryMode(undefined);
              onDraftChange(current=>({...addAgentDraftInput(current,text,[]),attachments,requestId:crypto.randomUUID()}));
            }}
            question={draft.text}
            suggest={Boolean(returnOrgId && !paletteOpen && !isComposing && !draft.command && !draft.contextRefs?.length && !draft.skills?.length && !draft.quotes?.length)}
            mentionIds={mentionAgents.map(a => a.id)}
            currentAgentId={currentAgentId}
            onMention={name => {
              const text = "@" + name + " " + draft.text;
              onDraftChange(current => ({ ...current, text, requestId: crypto.randomUUID() }));
              focusCaret(text.length);
            }}
            returnScope={browserScopeId}
            returnOrgId={returnOrgId}
          />
        )}

        <div
          className="agent-composer-input-wrap"
          data-has-highlights={hasSyntaxHighlights || undefined}
          data-composing={isComposing || undefined}
        >
          {hasSyntaxHighlights && (
            <div
              ref={backdropRef}
              className="agent-composer-backdrop"
              aria-hidden="true"
            >
              {syntaxSegments.map((seg) => {
                if (seg.kind === "text") {
                  return <Fragment key={seg.start}>{seg.text}</Fragment>;
                }
                if (seg.kind === "partner" && seg.text.startsWith("@")) {
                  const partner = (seg.agentId ? mentionPartnerMap?.get(seg.agentId) : undefined)
                    ?? (seg.agentId ? mentionAgents.find((a) => a.id === seg.agentId) : undefined);
                  if (partner) {
                    return (
                      <mark
                        key={seg.start}
                        className="agent-syntax-mark"
                        data-kind="partner"
                        data-has-avatar="true"
                      >
                        <span className="agent-syntax-partner-at">
                          <span className="agent-syntax-partner-at-glyph">@</span>
                          <PartnerAvatar
                            agent={partner}
                            size="xs"
                            className="agent-syntax-partner-avatar"
                            fallbackLabel={agentMonogram(seg.agentName ?? seg.text.slice(1))}
                          />
                        </span>
                        {seg.text.slice(1)}
                      </mark>
                    );
                  }
                }
                return (
                  <mark key={seg.start} className="agent-syntax-mark" data-kind={seg.kind}>
                    {seg.text}
                  </mark>
                );
              })}
              {draft.text.endsWith("\n") ? "\u200b" : null}
            </div>
          )}
          <textarea
            aria-label={label}
            ref={composer}
            rows={1}
            value={draft.text}
            disabled={pending}
            placeholder={effectivePlaceholder}
            onScroll={syncBackdropScroll}
            onChange={(event) => {
              const text = event.target.value;
              setCaret(event.target.selectionStart ?? text.length);
              setDismissedKey(null);
              setPlusPickerOpen(false);
              if (error) setError("");
              onDraftChange((current) => ({ ...current, text, requestId: crypto.randomUUID() }));
            }}
            onSelect={(event) => {
              setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
            }}
            onPaste={(event) => {
              if (!allowAttachments || pending || picking) return;
              const domFiles = getClipboardFiles(event.clipboardData);
              if (!isTauri()) {
                if (domFiles.length > 0) {
                  event.preventDefault();
                  addFiles(domFiles);
                }
                return;
              }
              event.preventDefault();
              const targetEl = event.currentTarget;
              const plainText = event.clipboardData.getData("text/plain");
              const remaining = Math.max(0, MAX_ATTACHMENTS - draft.attachments.length);
              void resolvePastedContent({
                isTauri: true,
                limit: remaining,
                domFiles,
                plainText,
                readNativeClipboardFiles: (limit) =>
                  invoke<ClipboardFilesResult>("agent_read_clipboard_files", { limit }),
              }).then((outcome) => {
                if (outcome.kind === "native_files") {
                  setError("");
                  onDraftChange((current) => addAgentDraftInput(
                    current,
                    "",
                    outcome.files.map((f) => ({
                      id: f.id,
                      contextId: f.contextId,
                      name: f.name,
                      type: f.mime,
                      size: f.size,
                    })),
                  ));
                } else if (outcome.kind === "error") {
                  setError(outcome.message);
                } else if (outcome.kind === "dom_files") {
                  addFiles(outcome.files);
                } else if (outcome.kind === "text") {
                  insertPlainTextIntoEditable(targetEl, outcome.text, (nextText, nextCaret) => {
                    setCaret(nextCaret);
                    setDismissedKey(null);
                    setPlusPickerOpen(false);
                    onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
                    focusCaret(nextCaret);
                  });
                }
              });
            }}
            onCompositionStart={() => {
              setIsComposing(true);
              mainIme.onCompositionStart();
            }}
            onCompositionEnd={(event) => {
              setIsComposing(false);
              mainIme.onCompositionEnd(event);
              setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
            }}
            onBlur={() => {
              setIsComposing(false);
              mainIme.onBlur();
            }}
            onKeyDown={(event) => {
              if (mainIme.shouldIgnoreKeyDown(event, { stopPropagationOnGhost: true })) return;

              if (paletteOpen && inlineTriggerActive) {
                if (event.key === "ArrowDown" && paletteItems.length > 0) {
                  event.preventDefault();
                  setActiveIdx((prev) => (prev + 1) % paletteItems.length);
                  return;
                }
                if (event.key === "ArrowUp" && paletteItems.length > 0) {
                  event.preventDefault();
                  setActiveIdx((prev) => (prev - 1 + paletteItems.length) % paletteItems.length);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setDismissedKey(triggerKey);
                  return;
                }
                if (
                  paletteItems.length > 0
                  && ((event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) || event.key === "Tab")
                ) {
                  event.preventDefault();
                  const chosen = paletteItems[clampedActiveIdx];
                  if (chosen) pickPaletteItem(chosen);
                  return;
                }
              }

              if (event.key === "Escape" && onEscape && !pending && !plusPickerOpen) {
                event.preventDefault();
                event.stopPropagation();
                if (voice.listening) voice.stop();
                onEscape();
                return;
              }

              if (
                event.key === "Backspace"
                && draft.text === ""
                && hasDirectiveChips
                && !event.metaKey
                && !event.ctrlKey
                && !event.altKey
              ) {
                event.preventDefault();
                onDraftChange((current) => {
                  if ((current.contextRefs?.length ?? 0) > 0) {
                    return {
                      ...current,
                      contextRefs: current.contextRefs!.slice(0, -1),
                      requestId: crypto.randomUUID(),
                    };
                  }
                  if ((current.skills?.length ?? 0) > 0) {
                    return {
                      ...current,
                      skills: current.skills!.slice(0, -1),
                      requestId: crypto.randomUUID(),
                    };
                  }
                  if (current.command) {
                    return {
                      ...current,
                      command: undefined,
                      requestId: crypto.randomUUID(),
                    };
                  }
                  return current;
                });
                return;
              }

              if (event.key !== "Enter" || event.shiftKey || event.altKey || event.defaultPrevented) return;
              if (submitMode === "mod_enter") {
                if (!event.metaKey && !event.ctrlKey) return;
                event.preventDefault();
                if (!event.repeat) void send();
                return;
              }
              event.preventDefault();
              const isMac = typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");
              const alternateSubmit = isAlternateSubmitKeyEvent(event, isMac);
              if (!event.repeat) void send(alternateSubmit ? { alternateSubmit: true } : undefined);
            }}
          />
        </div>

        <div className="agent-composer-footer">
          {allowVoice && (voice.listening || voice.isTranscribing || voice.hasRetryableAudio) ? (
            <DesktopVoiceBar voice={voice} variant="footer" />
          ) : (
            <>
          {hasPlusResourcePicker ? (
            <div className="agent-plus-wrap" ref={plusTriggerRef}>
              <Tooltip content={tr("添加文件、引用资源或快捷指令", "Add files, reference resources, or run quick actions")} placement="up" renderAnchor={(props) => (
                <Button
                  {...props}
                  variant="text"
                  iconOnly
                  className="agent-composer-attach"
                  data-active={plusPickerOpen || undefined}
                  aria-label={tr("添加文件、引用资源或快捷指令", "Add files, reference resources, or run quick actions")}
                  aria-haspopup="listbox"
                  aria-expanded={plusPickerOpen}
                  disabled={pending || picking}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (inlineTriggerActive && triggerKey) {
                      setDismissedKey(triggerKey);
                    }
                    setPlusPickerOpen((open) => {
                      const next = !open;
                      if (next) {
                        setPlusQuery("");
                        setActiveTab("all");
                      }
                      return next;
                    });
                  }}
                >
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                    <path d="M8 3.25v9.5M3.25 8h9.5" />
                  </svg>
                </Button>
              )} />
            </div>
          ) : allowAttachments ? (
            <Tooltip content={tr("添加附件", "Add attachment")} placement="up" renderAnchor={(props) => (
              <Button
                {...props}
                variant="text"
                iconOnly
                className="agent-composer-attach"
                aria-label={tr("添加附件", "Add attachment")}
                disabled={pending || picking || draft.attachments.length >= MAX_ATTACHMENTS}
                onClick={() => void pickFiles()}
              >
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                  <path d="M8 3.25v9.5M3.25 8h9.5" />
                </svg>
              </Button>
            )} />
          ) : null}
          {leadingAction}
          <div className="agent-composer-submit">
            {allowVoice && voice.lastInserted && (
              <Tooltip content={tr("撤回刚刚插入的语音文本（{n} 字）", "Undo inserted voice text ({n} chars)", { n: voice.lastInserted.charCount })} placement="up" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="kl-voice-footer-undo"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={voice.undoLastInsert}
                >
                  {tr("↩ 撤回语音", "↩ Undo voice")}
                </button>
              )} />
            )}
            {allowVoice && voice.supported && <Tooltip content={voice.listening ? tr("点击停止语音输入（Esc 取消还原）", "Click to stop voice input (Esc to cancel)") : tr("语音输入：轻点锁定 · 长按说话", "Voice input: click to lock · hold to speak")} placement="up" renderAnchor={(props) => (
              <Button
                {...props}
                variant="text"
                iconOnly
                className="agent-composer-attach agent-composer-voice-btn"
                data-listening={voice.listening || undefined}
                aria-label={voice.listening ? tr("停止语音输入", "Stop voice input") : tr("语音输入", "Voice input")}
                aria-pressed={voice.listening}
                disabled={pending || voice.isTranscribing}
                onMouseDown={(event) => event.preventDefault()}
                {...micButtonProps}
              >
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="5.8" y="2.2" width="4.4" height="7.2" rx="2.2" />
                  <path d="M3.5 7.8a4.5 4.5 0 0 0 9 0M8 12.3v1.8M5.8 14.1h4.4" />
                </svg>
              </Button>
            )} />}
            {runActions}
            {!showStop && (
              <>
                {secondarySubmitAction}
                {submitLabel ? (
                  <Tooltip
                    content={submitMode === "mod_enter"
                      ? (submitTooltip ?? tr("⌘↩ / Ctrl+Enter 提交", "⌘↩ / Ctrl+Enter to submit"))
                      : (submitTooltip ?? tr("回车提交 · Shift+回车换行", "Enter to submit · Shift+Enter for new line"))}
                    placement="up"
                    delay="slow"
                    renderAnchor={(props) => (
                      <Button
                        {...props}
                        variant="filled"
                        type="submit"
                        className="agent-composer-submit-label"
                        disabled={!canSend}
                        aria-keyshortcuts={submitKeyShortcuts ?? (submitMode === "mod_enter" ? "Meta+Enter Control+Enter" : "Enter")}
                      >
                        {submitLabel}
                      </Button>
                    )}
                  />
                ) : (
                  <Tooltip
                    content={submitMode === "mod_enter"
                      ? (submitTooltip ?? tr("⌘↩ / Ctrl+Enter 发送", "⌘↩ / Ctrl+Enter to send"))
                      : (submitTooltip ?? tr("回车发送 · Shift+回车换行", "Enter to send · Shift+Enter for new line"))}
                    placement="up"
                    renderAnchor={(props) => (
                      <Button
                        {...props}
                        variant="filled"
                        iconOnly
                        type="submit"
                        disabled={!canSend}
                        aria-label={tr("发送", "Send")}
                        aria-keyshortcuts={submitKeyShortcuts ?? (submitMode === "mod_enter" ? "Meta+Enter Control+Enter" : "Enter")}
                      >
                      <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M8 12.5v-9m-3.5 3.5L8 3.5 11.5 7" />
                      </svg>
                    </Button>
                  )} />
                )}
              </>
            )}
          </div>
            </>
          )}
        </div>
      </div>
    </form>
    <DraftQuotePreviewPopover
      quote={activePreviewQuote}
      anchorEl={activePreviewQuote ? quoteAnchorRefs.current.get(activePreviewQuote.id) ?? null : null}
      pending={pending}
      onClose={closeQuotePreview}
      onRemove={removeDraftQuote}
    />
    <DraftAttachmentPreviewModal
      attachments={draft.attachments}
      activeId={previewAttachmentId}
      onSelectId={setPreviewAttachmentId}
      onClose={closeAttachmentPreview}
      onOpenLink={onOpenLink}
    />
    </>
  );
});

function displayError(error: unknown) {
  const raw = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return raw.trim() || tr("操作失败，请重试。", "Operation failed. Please try again.");
}

export interface IsolatedAgentDraftStore {
  getSnapshot: () => AgentDraft;
  subscribe: (listener: () => void) => () => void;
  update: DraftUpdate;
}

/**
 * Isolates high-frequency keystroke draft state from monolithic parent components
 * (AgentWorkspaceWindow / MatterXrayView). Only flips lightweight boolean flags in
 * the parent when empty <-> non-empty state changes; full draft updates re-render
 * only IsolatedAgentComposer.
 *
 * When `persistenceKey` is provided (uncontrolled mode), drafts are cached in memory
 * (including live File attachments across view/task/partner switches) and persisted
 * to `localStorage` so unfinished input survives app restarts.
 */
export function useIsolatedAgentDraft(
  controlledDraft?: AgentDraft,
  onControlledChange?: DraftUpdate,
  persistenceKey?: string | null,
): {
  store: IsolatedAgentDraftStore;
  updateDraft: DraftUpdate;
  hasText: boolean;
  hasAttachments: boolean;
  hasContent: boolean;
} {
  const activeKey = controlledDraft === undefined && onControlledChange === undefined
    ? (persistenceKey?.trim() || null)
    : null;
  const activeKeyRef = useRef<string | null>(activeKey);
  if (activeKeyRef.current !== activeKey) {
    if (activeKeyRef.current) {
      composerDraftCache.flush();
    }
    activeKeyRef.current = activeKey;
  }

  const draftRef = useRef<AgentDraft>(
    controlledDraft ?? (activeKey ? composerDraftCache.get(activeKey) : emptyAgentDraft()),
  );
  const listenersRef = useRef(new Set<() => void>());
  const controlledRef = useRef(controlledDraft);
  const onControlledChangeRef = useRef(onControlledChange);
  controlledRef.current = controlledDraft;
  onControlledChangeRef.current = onControlledChange;

  const initialSnapshot = controlledDraft ?? (activeKey ? composerDraftCache.get(activeKey) : draftRef.current);
  const [hasText, setHasText] = useState(() => Boolean(initialSnapshot.text.trim()));
  const [hasAttachments, setHasAttachments] = useState(() => initialSnapshot.attachments.length > 0);
  const [hasContent, setHasContent] = useState(() => !isAgentDraftEmpty(initialSnapshot));

  useEffect(() => {
    if (controlledDraft === undefined) return;
    if (draftRef.current !== controlledDraft) {
      draftRef.current = controlledDraft;
      const nextHasText = Boolean(controlledDraft.text.trim());
      const nextHasAttachments = controlledDraft.attachments.length > 0;
      const nextHasContent = !isAgentDraftEmpty(controlledDraft);
      setHasText((prev) => (prev === nextHasText ? prev : nextHasText));
      setHasAttachments((prev) => (prev === nextHasAttachments ? prev : nextHasAttachments));
      setHasContent((prev) => (prev === nextHasContent ? prev : nextHasContent));
      listenersRef.current.forEach((listener) => listener());
    }
  }, [controlledDraft]);

  useLayoutEffect(() => {
    if (controlledRef.current !== undefined || onControlledChangeRef.current !== undefined) return;
    const syncSnapshot = () => {
      const snap = activeKey ? composerDraftCache.get(activeKey) : draftRef.current;
      const nextHasText = Boolean(snap.text.trim());
      const nextHasAttachments = snap.attachments.length > 0;
      const nextHasContent = !isAgentDraftEmpty(snap);
      setHasText((curr) => (curr === nextHasText ? curr : nextHasText));
      setHasAttachments((curr) => (curr === nextHasAttachments ? curr : nextHasAttachments));
      setHasContent((curr) => (curr === nextHasContent ? curr : nextHasContent));
      listenersRef.current.forEach((listener) => listener());
    };
    syncSnapshot();
    if (!activeKey) return;
    return composerDraftCache.subscribe(activeKey, syncSnapshot);
  }, [activeKey]);

  const updateDraft: DraftUpdate = useCallback((next) => {
    if (onControlledChangeRef.current) {
      onControlledChangeRef.current(next);
      return;
    }
    const key = activeKeyRef.current;
    if (key) {
      composerDraftCache.update(key, next);
      return;
    }
    const prev = draftRef.current;
    const resolved = typeof next === "function" ? next(prev) : next;
    if (resolved === prev) return;
    draftRef.current = resolved;
    const nextHasText = Boolean(resolved.text.trim());
    const nextHasAttachments = resolved.attachments.length > 0;
    const nextHasContent = !isAgentDraftEmpty(resolved);
    setHasText((curr) => (curr === nextHasText ? curr : nextHasText));
    setHasAttachments((curr) => (curr === nextHasAttachments ? curr : nextHasAttachments));
    setHasContent((curr) => (curr === nextHasContent ? curr : nextHasContent));
    listenersRef.current.forEach((listener) => listener());
  }, []);

  const store = useMemo<IsolatedAgentDraftStore>(() => ({
    getSnapshot: () => {
      if (controlledRef.current !== undefined) return controlledRef.current;
      const key = activeKeyRef.current;
      return key ? composerDraftCache.get(key) : draftRef.current;
    },
    subscribe: (listener) => {
      listenersRef.current.add(listener);
      return () => {
        listenersRef.current.delete(listener);
      };
    },
    update: updateDraft,
  }), [updateDraft]);

  return { store, updateDraft, hasText, hasAttachments, hasContent };
}

export const IsolatedAgentComposer = memo(function IsolatedAgentComposer({
  draftStore,
  ...rest
}: Omit<ComponentProps<typeof AgentComposer>, "draft" | "onDraftChange"> & {
  draftStore: IsolatedAgentDraftStore;
}) {
  const draft = useSyncExternalStore(
    draftStore.subscribe,
    draftStore.getSnapshot,
    draftStore.getSnapshot,
  );
  return <AgentComposer {...rest} draft={draft} onDraftChange={draftStore.update} />;
});
