import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Tooltip } from "../../packages/ui/index.js";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";

const LAUNCHER_REMARK_PLUGINS = [remarkGfm];

const LauncherChatMarkdown = memo(function LauncherChatMarkdown({
  output,
  streaming,
  onOpenLink,
}: {
  output: string;
  streaming: boolean;
  onOpenLink: (href: string) => void;
}) {
  return (
    <Markdown
      remarkPlugins={LAUNCHER_REMARK_PLUGINS}
      components={{
        a({ href, children }) {
          return (
            <a
              href={href ?? "#"}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.preventDefault();
                if (href) onOpenLink(href);
              }}
            >
              {children}
            </a>
          );
        },
      }}
    >
      {streaming ? remend(output) : output}
    </Markdown>
  );
});
import { stageFileViaTauriChunks } from "./workspace-window-helpers";
import { DraftAttachmentPreview, FileTypeIcon } from "./AgentArtifactPreview";
import { detectArtifactPreviewKind, inferPreviewMimeType } from "./artifact-preview-model";
import type {
  AgentProfile, ApprovalRequest, Channel, LiveRunSummary, MatterSummary, MatterXray, Organization, QuickAction, RuntimeProviderRecord, Snapshot, TaskProject, ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { reconcileValue } from "../shared/structural-share";
import { ComposerRuntimePicker } from "./ComposerRuntimePicker";
import type { RuntimeSelectionValue } from "../shared/runtime-inheritance";
import { resolveTaskDestination, taskDispatchRequest, unfilledShortcutFields } from "../shared/task-dispatch";
import { findCanonicalDirectChannel } from "./chat-channel-model";
import {
  computeChannelViewedWatermark,
  extractLauncherChatTurns,
  findActiveChatRunForChannel,
  hasUnreadChannelReply,
  parseKeylineDeepLinkTarget,
  replyHasTaskLink,
  resolveLauncherConversationTarget,
  shouldMarkChannelReadOnDismiss,
  type LauncherChatTurn,
} from "../shared/launcher-chat";
import {
  filterPlaybooksForProject,
  matchProjectFromDesktopContext,
  selectPlaybooksForFlash,
  selectToolsForLauncher,
} from "../shared/capability-scope";
import {
  findTrailingMentionQuery,
  matchAgentMentionQuery,
  resolveMentionToken,
} from "../../packages/agent/agent-mention.ts";
import {
  applyPlaybookVariables,
  extractPlaybookVariables,
  matchPlaybookQuery,
  playbookSlashLabel,
} from "../../packages/agent/composer-commands.ts";
import {
  getClipboardFiles,
  insertPlainTextIntoEditable,
  resolvePastedContent,
  type ClipboardFilesResult,
} from "../shared/clipboard-files";
import {
  inspectClipboardPreview,
  type ClipboardPreview,
  type ClipboardQuickSuggestion,
} from "../shared/quick-tools";
import {
  rankLocalHits,
  shouldQueryLocalDesktop,
  type LauncherAppItem,
  type LauncherFileItem,
  type LauncherLocalHit,
  type LauncherSystemAction,
  type LauncherSystemIconKind,
} from "../shared/launcher-local-search";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import { findToolForTrigger } from "../shared/tool-triggers";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { DesktopVoiceBar, useDesktopMicButtonProps } from "../shared/DesktopVoiceBar";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import {
  detectSystemPermissionFromMessage,
  type SystemPermissionKind,
} from "../shared/system-permissions";
import { PartnerAvatar } from "./PartnerAvatar";
import { DesktopReferences } from "./DesktopReferences";
import { CapabilitySuggestion } from "./CapabilitySuggestion";
import { ToolMaterialPicker } from "./ToolMaterialPicker";
import { matchesMaterials, type MaterialItem } from "../shared/tool-materials";
import { useI18n } from "../shared/i18n";
import { shouldHandleLauncherKey } from "./launcher-keys";
import "./launcher.css";

interface DispatchOverview {
  organizations?: Organization[];
  activeOrgId?: string | null;
  channels: Channel[];
  agents: AgentProfile[];
  secretaryAgentId?: string;
  providers: RuntimeProviderRecord[];
  approvals: ApprovalRequest[];
  projects?: TaskProject[];
  matters?: MatterSummary[];
  quickActions?: QuickAction[];
  tools?: ToolRegistryRecord[];
  liveRuns?: LiveRunSummary[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
}

interface MentionOption {
  kind: "agent";
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  agent: AgentProfile;
  agentId: string;
  unread?: boolean;
}

interface LauncherAttachment {
  id: string;
  contextId?: string;
  nativeId?: string;
  name: string;
  mime: string;
  size: number;
  base64?: string;
  isImage: boolean;
  textExcerpt?: string;
  truncated?: boolean;
  previewUrl?: string;
  selectedText?: string;
  source: "screenshot" | "paste" | "drop";
}

interface DroppedFilePayload {
  contextId: string;
  id: string;
  name: string;
  mime: string;
  size: number;
  base64?: string;
  isImage: boolean;
  textExcerpt?: string;
  truncated?: boolean;
}

interface OptimisticChatTurn {
  requestId: string;
  taskId?: string;
  channelId?: string;
  agentId?: string;
  userText: string;
  createdAt: number;
  error?: string;
}

interface QuickChipSpec {
  id: string;
  label: string;
  actionId: string;
  kind: "chat" | "tool_qr_decode" | "material";
}

type DrawerKind = "partners" | "playbooks" | "local";

type LocalDrawerEntry =
  | { kind: "app"; id: string; app: LauncherAppItem; strong: boolean }
  | { kind: "system"; id: string; action: LauncherSystemAction; strong: boolean }
  | { kind: "tool"; id: string; tool: ToolRegistryRecord }
  | { kind: "file"; id: string; file: LauncherFileItem }
  | { kind: "ai_fallback"; id: string; query: string };

interface DrawerSnapshot {
  kind: DrawerKind;
  mentions: MentionOption[];
  playbooks: QuickAction[];
  localEntries: LocalDrawerEntry[];
  hasDesktopHits: boolean;
  strongPrimaryMatch: boolean;
  state: "open" | "closing";
}

function renderSystemActionIcon(kind: LauncherSystemIconKind) {
  switch (kind) {
    case "screenshot":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 5.2V3.5a1 1 0 0 1 1-1h1.7M10.8 2.5h1.7a1 1 0 0 1 1 1v1.7M13.5 10.8v1.7a1 1 0 0 1-1 1h-1.7M5.2 13.5H3.5a1 1 0 0 1-1-1v-1.7" />
          <circle cx="8" cy="8" r="2.1" />
        </svg>
      );
    case "appearance":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "lock":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3.4" y="7" width="9.2" height="6.5" rx="1.6" />
          <path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" />
        </svg>
      );
    case "settings":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 2.4v1.4M8 12.2v1.4M2.4 8h1.4M12.2 8h1.4M4 4l1 1M11 11l1 1M12 4l-1 1M5 11l-1 1" />
        </svg>
      );
    case "trash":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.8 4.4h10.4M6.2 4.4V3.1a.9.9 0 0 1 .9-.9h1.8a.9.9 0 0 1 .9.9v1.3" />
          <path d="M4.2 4.4 4.8 12.6a1.1 1.1 0 0 0 1.1 1h4.2a1.1 1.1 0 0 0 1.1-1l.6-8.2" />
        </svg>
      );
    case "desk":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
          <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
        </svg>
      );
    case "preferences":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 4.8h10M3 8h10M3 11.2h10" />
          <circle cx="5.6" cy="4.8" r="1.2" fill="var(--dl-surface)" />
          <circle cx="10.4" cy="8" r="1.2" fill="var(--dl-surface)" />
          <circle cx="6.8" cy="11.2" r="1.2" fill="var(--dl-surface)" />
        </svg>
      );
  }
}

interface HighlightMetrics {
  top: number;
  height: number;
  visible: boolean;
  animate: boolean;
}

const MAX_ATTACHMENTS = 6;
const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;
const COMPACT_HEIGHT = 64;
const FOOTER_HEIGHT = 42;
const SINGLE_IMAGE_EXTRA_HEIGHT = 40;
const MULTI_FILES_EXTRA_HEIGHT = 76;
const PLAYBOOK_VARS_EXTRA_HEIGHT = 162;
const MAX_EXPANDED_HEIGHT = 472;
const DRAWER_CLOSE_MS = 200;

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fileToAttachment(file: File, source: "paste" | "drop"): Promise<LauncherAttachment> {
  const mime = inferPreviewMimeType({ name: file.name, mimeType: file.type });
  const isImage = /^image\/(png|jpeg|gif|webp)$/i.test(mime);
  let contextId: string | undefined;
  let nativeId: string | undefined;
  let base64: string | undefined;
  let textExcerpt: string | undefined;
  let truncated = false;

  if (isTauri()) {
    const staged = await stageFileViaTauriChunks(file);
    contextId = staged.contextId;
    nativeId = staged.id;
    if (isImage && file.size <= MAX_IMAGE_PREVIEW_BYTES) {
      base64 = toBase64(await file.arrayBuffer());
    } else if (!isImage) {
      const prefix = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
      let hasNul = false;
      for (let i = 0; i < Math.min(prefix.length, 4096); i += 1) {
        if (prefix[i] === 0) {
          hasNul = true;
          break;
        }
      }
      if (!hasNul) {
        try {
          const decoded = new TextDecoder("utf-8", { fatal: false }).decode(prefix);
          textExcerpt = decoded.slice(0, 14_000);
          truncated = file.size > 64 * 1024 || decoded.length > 14_000;
        } catch { /* binary */ }
      }
    }
  } else {
    const buf = await file.arrayBuffer();
    base64 = toBase64(buf);
    if (!isImage && buf.byteLength <= 256 * 1024) {
      const view = new Uint8Array(buf);
      let hasNul = false;
      for (let i = 0; i < Math.min(view.length, 4096); i += 1) {
        if (view[i] === 0) {
          hasNul = true;
          break;
        }
      }
      if (!hasNul) {
        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(view);
          textExcerpt = decoded.slice(0, 14_000);
          truncated = decoded.length > 14_000;
        } catch { /* binary */ }
      }
    }
  }

  return {
    id: crypto.randomUUID(),
    ...(contextId ? { contextId, nativeId } : {}),
    name: file.name || (isImage ? "image.png" : "file"),
    mime,
    size: file.size,
    selectedText: (file as File & { selectedText?: string }).selectedText,
    base64,
    isImage,
    textExcerpt,
    truncated,
    previewUrl: isImage && base64 ? `data:${mime};base64,${base64}` : undefined,
    source,
  };
}

function droppedToAttachment(item: DroppedFilePayload): LauncherAttachment {
  return {
    id: crypto.randomUUID(),
    contextId: item.contextId,
    nativeId: item.id,
    name: item.name,
    mime: item.mime,
    size: item.size,
    base64: item.base64,
    isImage: item.isImage,
    textExcerpt: item.textExcerpt,
    truncated: item.truncated,
    previewUrl: item.isImage && item.base64 ? `data:${item.mime};base64,${item.base64}` : undefined,
    source: "drop",
  };
}

function deriveLauncherTaskTitle(text: string, fallbackAttachmentName?: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
  }
  if (fallbackAttachmentName) {
    return fallbackAttachmentName.slice(0, 48);
  }
  return "快捷任务";
}

function mapTaskStatusToTurnStatus(status: string | undefined): LauncherChatTurn["status"] {
  if (status === "queued" || status === "running") return "running";
  if (status === "failed") return "failed";
  if (status === "stopped" || status === "interrupted") return "stopped";
  return "completed";
}

function extractLauncherMatterTurns(
  xray: MatterXray | null,
  liveDeltas: Readonly<Record<string, string>>,
  latestDelta: { runId: string; text: string } | null,
  liveRuns: readonly LiveRunSummary[] | undefined,
): LauncherChatTurn[] {
  if (!xray) return [];
  const { matter, timeline, runsByTask = {} } = xray;
  const rootTask = matter.task;
  const turns: LauncherChatTurn[] = [];

  const rootRunSummary = runsByTask[rootTask.id];
  const liveRootRun = liveRuns?.find((r) => r.backgroundTaskId === rootTask.id);
  const rootRunId = rootRunSummary?.runId ?? liveRootRun?.id ?? rootTask.runId ?? `matter-root:${rootTask.id}`;
  const hasPendingRootDecision = (xray.decisions ?? []).some((d) => d.status === "pending");
  const rawRootStatus = rootRunSummary?.status ?? (hasPendingRootDecision && rootTask.status === "queued" ? "stopped" : rootTask.status);
  const rootStatus = mapTaskStatusToTurnStatus(rawRootStatus);
  const rootDelta = rootStatus === "running"
    ? (liveDeltas[rootRunId] ?? (latestDelta && (latestDelta.runId === rootRunId || !rootRunSummary?.runId) ? latestDelta.text : undefined))
    : undefined;
  const persistedRootText = rootTask.result?.text ?? "";
  const rootAssistantText = rootDelta && rootDelta.length >= persistedRootText.length
    ? rootDelta
    : (persistedRootText || rootDelta || "");
  const rootRunningTool = [...(rootRunSummary?.tools ?? [])].reverse().find((t) => t.status === "running");

  turns.push({
    runId: rootRunId,
    ...(rootTask.text?.trim()
      ? {
          userMessage: {
            id: `matter-user:${rootTask.id}`,
            runId: rootRunId,
            role: "user",
            text: rootTask.text,
            attachments: [],
            createdAt: rootTask.createdAt,
            channelId: rootTask.channelId,
          },
        }
      : {}),
    ...(rootAssistantText
      ? {
          assistantMessage: {
            id: `matter-asst:${rootTask.id}`,
            runId: rootRunId,
            role: "assistant",
            text: rootAssistantText,
            attachments: [],
            createdAt: rootRunSummary?.updatedAt ?? rootTask.updatedAt,
            channelId: rootTask.channelId,
            senderType: "agent",
            senderAgentId: matter.ownerAgentId,
          },
        }
      : {}),
    status: rootStatus,
    ...(liveRootRun?.phase ? { phase: liveRootRun.phase } : {}),
    ...(rootTask.error || rootRunSummary?.error ? { error: rootTask.error ?? rootRunSummary?.error } : {}),
    ...(rootRunningTool ? { activeToolLabel: rootRunningTool.label || rootRunningTool.name } : {}),
    createdAt: rootTask.createdAt,
    updatedAt: rootRunSummary?.updatedAt ?? rootTask.updatedAt,
    agentId: matter.ownerAgentId,
  });

  const bossInstructionByTaskId = new Map<string, string>();
  for (const ev of timeline) {
    if (ev.kind === "mail" && ev.subKind === "boss_instruction" && ev.taskId && ev.body?.trim()) {
      bossInstructionByTaskId.set(ev.taskId, ev.body.trim());
    }
  }

  for (const ev of timeline) {
    if (ev.kind !== "followup") continue;
    const fTaskId = ev.taskId ?? ev.id;
    const fRunSummary = ev.taskId ? runsByTask[ev.taskId] : undefined;
    const liveFollowupRun = ev.taskId ? liveRuns?.find((r) => r.backgroundTaskId === ev.taskId) : undefined;
    const fRunId = fRunSummary?.runId ?? liveFollowupRun?.id ?? `matter-followup:${fTaskId}`;
    const metaStatus = typeof ev.metadata?.status === "string" ? ev.metadata.status : undefined;
    const rawStatus = fRunSummary?.status
      ?? metaStatus
      ?? (ev.subKind === "followup_running" || ev.subKind === "followup_queued" ? "running" : "completed");
    const status = mapTaskStatusToTurnStatus(rawStatus);
    const fDelta = status === "running"
      ? (liveDeltas[fRunId] ?? (latestDelta && (latestDelta.runId === fRunId || !fRunSummary?.runId) ? latestDelta.text : undefined))
      : undefined;
    const persistedBody = ev.body ?? "";
    const assistantText = fDelta && fDelta.length >= persistedBody.length
      ? fDelta
      : (persistedBody || fDelta || "");
    const userText = (ev.taskId ? bossInstructionByTaskId.get(ev.taskId) : undefined) || ev.title;
    const fRunningTool = [...(fRunSummary?.tools ?? [])].reverse().find((t) => t.status === "running");
    const errText = typeof ev.metadata?.error === "string" ? ev.metadata.error : fRunSummary?.error;
    const createdAt = typeof ev.metadata?.createdAt === "number" ? ev.metadata.createdAt : ev.at;
    const updatedAt = fRunSummary?.updatedAt ?? (typeof ev.metadata?.displayAt === "number" ? ev.metadata.displayAt : ev.at);

    turns.push({
      runId: fRunId,
      ...(userText?.trim()
        ? {
            userMessage: {
              id: `matter-user:${fTaskId}`,
              runId: fRunId,
              role: "user",
              text: userText,
              attachments: [],
              createdAt,
              channelId: rootTask.channelId,
            },
          }
        : {}),
      ...(assistantText
        ? {
            assistantMessage: {
              id: `matter-asst:${fTaskId}`,
              runId: fRunId,
              role: "assistant",
              text: assistantText,
              attachments: [],
              createdAt: updatedAt,
              channelId: rootTask.channelId,
              senderType: "agent",
              senderAgentId: ev.fromAgentId ?? matter.ownerAgentId,
            },
          }
        : {}),
      status,
      ...(liveFollowupRun?.phase ? { phase: liveFollowupRun.phase } : {}),
      ...(errText ? { error: errText } : {}),
      ...(fRunningTool ? { activeToolLabel: fRunningTool.label || fRunningTool.name } : {}),
      createdAt,
      updatedAt,
      agentId: ev.fromAgentId ?? matter.ownerAgentId,
    });
  }

  return turns.slice(-3);
}

export function Launcher() {
  const { tr } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<LauncherAttachment[]>([]);
  const [materialPicker, setMaterialPicker] = useState<{ toolId?: string; pending?: MaterialItem[] }>();
  const [referenceHeight, setReferenceHeight] = useState(0);
  const [referenceSession, setReferenceSession] = useState(0);
  const [referencesOpen, setReferencesOpen] = useState(false);
  const [suggestionHeight, setSuggestionHeight] = useState(0);
  const [searchHistory,setSearchHistory] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [materialHeight, setMaterialHeight] = useState(0);
  const attachmentState = useRef({ attachments, materialPicker });
  attachmentState.current = { attachments, materialPicker };
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);
  const [overview, setOverview] = useState<DispatchOverview | null>(null);
  const overviewRef = useRef<DispatchOverview | null>(null);
  overviewRef.current = overview;
  const openEpochRef = useRef(0);
  const [openEpoch, setOpenEpoch] = useState(0);
  const [overviewSyncedEpoch, setOverviewSyncedEpoch] = useState(0);
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>(undefined);
  const [activeMatterId, setActiveMatterId] = useState<string | null>(null);
  const [activeMatterChannelId, setActiveMatterChannelId] = useState<string | null>(null);
  const [activeMatterXray, setActiveMatterXray] = useState<MatterXray | null>(null);
  const [liveMatterDeltas, setLiveMatterDeltas] = useState<Record<string, string>>({});
  const [latestMatterDelta, setLatestMatterDelta] = useState<{ runId: string; text: string } | null>(null);
  const [channelSnapshot, setChannelSnapshot] = useState<Snapshot | null>(null);
  const [optimisticTurn, setOptimisticTurn] = useState<OptimisticChatTurn | null>(null);
  const [pinnedRunIds, setPinnedRunIds] = useState<Set<string>>(() => new Set());
  const [conversationDismissed, setConversationDismissed] = useState(false);
  const [conversationOpenedExplicitly, setConversationOpenedExplicitly] = useState(false);
  const [revealedChannelId, setRevealedChannelId] = useState<string | null>(null);
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  const [draftOrgId, setDraftOrgId] = useState<string>();
  const [manualPickerOpen, setManualPickerOpen] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [playbookIdx, setPlaybookIdx] = useState(0);
  const [localIdx, setLocalIdx] = useState(-1);
  const [appCatalog, setAppCatalog] = useState<LauncherAppItem[]>([]);
  const [localFiles, setLocalFiles] = useState<LauncherFileItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [launcherRuntimeOverride, setLauncherRuntimeOverride] = useState<RuntimeSelectionValue | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "ok" | "error";
    text: string;
    permissionKind?: SystemPermissionKind;
  } | null>(null);
  const [peekContentHeight, setPeekContentHeight] = useState(0);
  const [clipboardPreview, setClipboardPreview] = useState<ClipboardPreview | null>(null);
  const [frontmostCtx, setFrontmostCtx] = useState<{
    appName: string;
    appId: string;
    windowTitle?: string | null;
    pageUrl?: string | null;
    documentPath?: string | null;
  } | null>(null);
  const [dismissedClipboardSeq, setDismissedClipboardSeq] = useState<number | null>(null);
  const [instantCopied, setInstantCopied] = useState(false);
  const [resumeSyncNonce, setResumeSyncNonce] = useState(0);
  const [pendingPlaybookVars, setPendingPlaybookVars] = useState<{
    playbook: QuickAction;
    vars: string[];
    values: Record<string, string>;
    trailingBody: string;
    forceOpenDesk: boolean;
  } | null>(null);

  const [renderedDrawer, setRenderedDrawer] = useState<DrawerSnapshot | null>(null);
  const [highlight, setHighlight] = useState<HighlightMetrics>({ top: 0, height: 0, visible: false, animate: false });

  const mainRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const variableInputs = useRef<(HTMLInputElement | null)[]>([]);
  const peekBodyRef = useRef<HTMLDivElement>(null);
  const peekInnerRef = useRef<HTMLDivElement>(null);
  const prevPeekOpenRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const hasDraftRef = useRef(false);
  const activeChannelIdRef = useRef<string | undefined>(undefined);
  const activeMatterIdRef = useRef<string | null>(null);
  activeMatterIdRef.current = activeMatterId;
  const activeMatterChannelIdRef = useRef<string | null>(null);
  activeMatterChannelIdRef.current = activeMatterChannelId;
  const activeMatterXrayRef = useRef<MatterXray | null>(null);
  activeMatterXrayRef.current = activeMatterXray;
  const optimisticTurnRef = useRef<OptimisticChatTurn | null>(null);
  optimisticTurnRef.current = optimisticTurn;
  const unreadBaselineByChannelRef = useRef<Map<string, number>>(new Map());
  const snapshotSeqRef = useRef(0);
  const matterXraySeqRef = useRef(0);
  const lastMarkedKeyRef = useRef("");
  const shownReplyKeyRef = useRef("");
  const shownAtRef = useRef(0);
  const readContextRef = useRef<{
    channelId?: string;
    hasDisplayedCanvas: boolean;
    isRunning: boolean;
    coveredByLocalDrawer: boolean;
    watermark: number | null;
  }>({
    hasDisplayedCanvas: false,
    isRunning: false,
    coveredByLocalDrawer: false,
    watermark: null,
  });
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const keyboardNavRef = useRef(false);
  const prevHighlightDrawerKindRef = useRef<DrawerKind | null>(null);
  const lastTargetHeightRef = useRef<number | null>(null);
  const animateResizeReadyRef = useRef(false);
  const fileSearchSeqRef = useRef(0);
  const catalogLoadedRef = useRef(false);
  const catalogRetryTimerRef = useRef<number | null>(null);
  const selectedLocalIdRef = useRef<string | null>(null);
  const launcherIme = useImeCompositionGuard();
  const mac = navigator.platform.startsWith("Mac");
  const windows = document.documentElement.dataset.desktopPlatform === "windows";

  const loadChannelSnapshot = useCallback(async (targetChannelId: string) => {
    if (!isTauri() || !targetChannelId) return;
    const seq = ++snapshotSeqRef.current;
    try {
      const snap = await invoke<Snapshot>("agent_snapshot", { channelId: targetChannelId });
      if (snapshotSeqRef.current !== seq) return;
      if (activeChannelIdRef.current && activeChannelIdRef.current !== targetChannelId) return;
      setChannelSnapshot((prev) => (prev ? reconcileValue(prev, snap) : snap));
    } catch { /* non-fatal */ }
  }, []);

  const loadMatterXray = useCallback(async (targetTaskId: string) => {
    if (!isTauri() || !targetTaskId) return;
    const seq = ++matterXraySeqRef.current;
    try {
      const xray = await invoke<MatterXray>("agent_workspace_rpc", {
        method: "matter_xray",
        args: { taskId: targetTaskId },
      });
      if (matterXraySeqRef.current !== seq) return;
      if (activeMatterIdRef.current !== targetTaskId) return;
      if (xray?.matter?.task?.channelId && activeMatterChannelIdRef.current !== xray.matter.task.channelId) {
        setActiveMatterChannelId(xray.matter.task.channelId);
      }
      setActiveMatterXray((prev) => (prev ? reconcileValue(prev, xray) : xray));
      const opt = optimisticTurnRef.current;
      if (opt && (!opt.taskId || opt.taskId === targetTaskId)) {
        const hasMatchingTurn = xray.matter.task.text.trim() === opt.userText.trim()
          || xray.timeline.some(
            (ev) => ev.kind === "mail" && ev.subKind === "boss_instruction" && ev.body?.trim() === opt.userText.trim(),
          )
          || xray.timeline.some((ev) => ev.kind === "followup" && ev.at >= opt.createdAt - 1_500);
        if (hasMatchingTurn) {
          setOptimisticTurn(null);
        }
      }
    } catch { /* non-fatal */ }
  }, []);

  const markChannelViewed = useCallback((targetChannelId: string, upTo?: number) => {
    if (!isTauri() || !targetChannelId) return;
    const markAt = upTo && upTo > 0 ? upTo : Date.now();
    const dedupeKey = `${targetChannelId}:${markAt}`;
    if (lastMarkedKeyRef.current === dedupeKey) return;
    lastMarkedKeyRef.current = dedupeKey;
    setOverview((prev) => {
      if (!prev?.channels?.length) return prev;
      return {
        ...prev,
        channels: prev.channels.map((ch) => (
          ch.id === targetChannelId
            ? { ...ch, lastViewedAt: Math.max(ch.lastViewedAt ?? 0, markAt) }
            : ch
        )),
      };
    });
    void invoke<Channel | null>("agent_workspace_rpc", {
      method: "channel_mark_viewed",
      args: { channelId: targetChannelId, ...(upTo ? { upTo } : {}) },
    })
      .then((updated) => {
        if (!updated?.lastViewedAt) return;
        setOverview((prev) => {
          if (!prev?.channels?.length) return prev;
          return {
            ...prev,
            channels: prev.channels.map((ch) => (
              ch.id === updated.id
                ? { ...ch, lastViewedAt: Math.max(ch.lastViewedAt ?? 0, updated.lastViewedAt ?? 0) }
                : ch
            )),
          };
        });
      })
      .catch(() => {});
  }, []);

  const maybeMarkViewedOnHide = useCallback((explicitDismiss: boolean) => {
    const ctx = readContextRef.current;
    if (!ctx.channelId) return;
    const visibleDurationMs = shownAtRef.current > 0 ? Date.now() - shownAtRef.current : 0;
    if (shouldMarkChannelReadOnDismiss({
      hasDisplayedCanvas: ctx.hasDisplayedCanvas,
      isRunning: ctx.isRunning,
      coveredByLocalDrawer: ctx.coveredByLocalDrawer,
      explicitDismiss,
      visibleDurationMs,
    })) {
      markChannelViewed(ctx.channelId, ctx.watermark ?? Date.now());
    }
  }, [markChannelViewed]);

  const voice = useVoiceDictation({
    getCurrentText: () => textRef.current,
    getSelectionRange: () => {
      const el = inputRef.current;
      if (!el || document.activeElement !== el) return null;
      return { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length };
    },
    onTextChange: (next) => {
      setText(next);
      if (feedback) setFeedback(null);
    },
  });
  const launcherMicProps = useDesktopMicButtonProps(voice, busy || Boolean(pendingPlaybookVars));

  const voiceRef = useRef(voice);
  voiceRef.current = voice;

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (voiceRef.current.listening) voiceRef.current.stop();
        maybeMarkViewedOnHide(false);
      }
    };
    const onBlur = () => {
      if (voiceRef.current.listening) voiceRef.current.stop();
      maybeMarkViewedOnHide(false);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onBlur);
    };
  }, [maybeMarkViewedOnHide]);

  useEffect(() => {
    if (voice.error) {
      setFeedback({
        tone: "error",
        text: voice.error,
        permissionKind: voice.permissionKind ?? detectSystemPermissionFromMessage(voice.error) ?? undefined,
      });
    }
  }, [voice.error, voice.permissionKind]);

  const overviewInFlightRef = useRef<Promise<void> | null>(null);
  const overviewPendingRef = useRef(false);

  const refreshOverview = useCallback(async () => {
    if (!isTauri()) return;
    if (overviewInFlightRef.current) {
      overviewPendingRef.current = true;
      return overviewInFlightRef.current;
    }
    let task: Promise<void> | null = null;
    const requestedEpoch = openEpochRef.current;
    task = (async () => {
      try {
        const next = await invoke<DispatchOverview>("agent_workspace_rpc", {
          method: "channel_workspace_bundle",
          args: {},
        });
        setOverview((prev) => (prev ? reconcileValue(prev, next) : next));
        setOverviewSyncedEpoch((prev) => Math.max(prev, requestedEpoch));
      } catch { /* non-fatal */ } finally {
        if (overviewInFlightRef.current === task) {
          overviewInFlightRef.current = null;
          if (overviewPendingRef.current) {
            overviewPendingRef.current = false;
            void refreshOverview();
          }
        }
      }
    })();
    overviewInFlightRef.current = task;
    return task;
  }, []);

  const refreshAppCatalog = useCallback(async (allowRetry = true) => {
    if (!isTauri()) return;
    try {
      const list = await invoke<LauncherAppItem[] | null>("app_catalog");
      if (Array.isArray(list)) {
        catalogLoadedRef.current = true;
        if (catalogRetryTimerRef.current !== null) {
          window.clearTimeout(catalogRetryTimerRef.current);
          catalogRetryTimerRef.current = null;
        }
        setAppCatalog(list);
      } else if (list === null && allowRetry && catalogRetryTimerRef.current === null) {
        catalogRetryTimerRef.current = window.setTimeout(() => {
          catalogRetryTimerRef.current = null;
          if (!catalogLoadedRef.current) {
            void refreshAppCatalog(false);
          }
        }, 900);
      }
    } catch { /* non-fatal */ }
  }, []);

  const appendAttachments = useCallback((originals: LauncherAttachment[], added: LauncherAttachment[]) => {
    const current = attachmentState.current;
    if (current.attachments !== originals || current.materialPicker || originals.length + added.length > MAX_ATTACHMENTS) {
      setFeedback({ tone: "error", text: trRef.current("附件已变更，请重新添加。", "Attachments changed. Please add the files again.") });
      return;
    }
    const next = [...originals, ...added];
    current.attachments = next;
    setAttachments(next);
    setFeedback(null);
  }, []);

  // Native Tauri file drag-and-drop into Launcher
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: UnlistenFn | undefined;
    void getCurrentWindow()
      .onDragDropEvent((event) => {
        if (!active) return;
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDragActive(true);
        } else if (payload.type === "leave") {
          setDragActive(false);
        } else if (payload.type === "drop") {
          setDragActive(false);
          const paths = payload.paths ?? [];
          if (!paths.length || attachmentState.current.materialPicker) return;
          const originals = attachmentState.current.attachments;
          const dropped = paths.map(path => ({
            id: crypto.randomUUID(), path, name: path.split(/[\\/]/).pop() || path,
          }));
          if (paths.length + originals.length > MAX_ATTACHMENTS) {
            setPreviewAttachmentId(null);
            setFeedback(null);
            setMaterialPicker({ pending: dropped });
            return;
          }
          void invoke<DroppedFilePayload[]>("read_dropped_files", { paths })
            .then((loaded) => {
              if (!active) return;
              if (loaded.length !== paths.length) throw trRef.current("未能读取所有文件。", "Unable to read all files.");
              appendAttachments(originals, loaded.map(droppedToAttachment));
              requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
            })
            .catch((err: unknown) => {
              if (!active || attachmentState.current.attachments !== originals || attachmentState.current.materialPicker) return;
              setPreviewAttachmentId(null);
              setMaterialPicker({ pending: dropped });
              setFeedback({ tone: "error", text: typeof err === "string" ? err : trRef.current("无法读取拖入的文件。", "Unable to read the dropped file.") });
            });
        }
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let mounted = true;
    const listeners: UnlistenFn[] = [];
    const shotToAttachment = (shot: { name: string; mimeType: string; base64: string }): LauncherAttachment => {
      const mime = shot.mimeType || "image/png";
      return {
        id: crypto.randomUUID(),
        name: shot.name || "screenshot.png",
        mime,
        size: Math.floor((shot.base64.replace(/=+$/, "").length * 3) / 4),
        base64: shot.base64,
        isImage: true,
        previewUrl: `data:${mime};base64,${shot.base64}`,
        source: "screenshot",
      };
    };
    const consumePendingScreenshot = () => {
      void invoke<{ name: string; mimeType: string; base64: string } | null>("take_pending_screenshot")
        .then((shot) => {
          if (!mounted || !shot?.base64) return;
          setMaterialPicker(undefined);
          setAttachments([shotToAttachment(shot)]);
          setConversationDismissed(true);
          setRevealedChannelId(null);
          setFeedback(null);
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        })
        .catch(() => {});
    };
    let contextRequest = 0;
    const refreshFrontmostContext = () => {
      const request = ++contextRequest;
      void invoke<typeof frontmostCtx>("launcher_frontmost_context")
        .catch(() => null)
        .then((ctx) => {
          if (mounted && request === contextRequest) setFrontmostCtx(ctx ?? null);
        });
    };
    const resetBar = () => {
      if (!mounted) return;
      if (voiceRef.current.listening) {
        voiceRef.current.stop();
      }
      openEpochRef.current += 1;
      setOpenEpoch(openEpochRef.current);
      animateResizeReadyRef.current = false;
      lastTargetHeightRef.current = null;
      lastPointerRef.current = null;
      keyboardNavRef.current = false;
      unreadBaselineByChannelRef.current.clear();
      shownReplyKeyRef.current = "";
      shownAtRef.current = 0;
      lastMarkedKeyRef.current = "";
      setText("");
      setMaterialPicker(undefined);
      setSearchHistory(false);
      setAttachments([]);
      setRenderedDrawer(null);
      setSelectedAgentId(undefined);
      setActiveMatterId(null);
      setActiveMatterChannelId(null);
      setActiveMatterXray(null);
      setLiveMatterDeltas({});
      setLatestMatterDelta(null);
      setChannelSnapshot(null);
      setOptimisticTurn(null);
      setPinnedRunIds(new Set());
      setConversationDismissed(false);
      setConversationOpenedExplicitly(false);
      setRevealedChannelId(null);
      setCopiedRunId(null);
      setDraftOrgId(undefined);
      setFrontmostCtx(null);
      setReferencesOpen(false);
      setReferenceSession(n => n + 1);
      setManualPickerOpen(false);
      setPendingPlaybookVars(null);
      setDragActive(false);
      setMentionIdx(0);
      setPlaybookIdx(0);
      setLocalIdx(-1);
      selectedLocalIdRef.current = null;
      fileSearchSeqRef.current += 1;
      setLocalFiles([]);
      setFeedback(null);
      setInstantCopied(false);
      setBusy(false);
      void refreshOverview();
      if (!catalogLoadedRef.current) {
        void refreshAppCatalog(true);
      }
      void invoke<ClipboardPreview>("launcher_clipboard_preview")
        .then((preview) => {
          if (mounted) setClipboardPreview(preview ?? null);
        })
        .catch(() => {
          if (mounted) setClipboardPreview(null);
        });
      refreshFrontmostContext();
      consumePendingScreenshot();
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    };
    let overviewTimer: number | null = null;
    let matterXrayTimer: number | null = null;
    let hiddenWarmupTimer: number | null = null;
    let lastOverviewSyncAt = 0;
    let lastMatterXraySyncAt = 0;
    let deltaRafId = 0;
    const pendingDeltas = new Map<string, { channelId?: string; runId: string; assistantId: string; text: string }>();
    const flushDeltas = () => {
      deltaRafId = 0;
      if (!mounted || pendingDeltas.size === 0) return;
      const batch = [...pendingDeltas.values()];
      pendingDeltas.clear();
      const matterId = activeMatterIdRef.current;
      const matterChannelId = activeMatterChannelIdRef.current;
      if (matterId) {
        const knownRunIds = new Set<string>();
        const xray = activeMatterXrayRef.current;
        if (xray) {
          if (xray.matter.task.runId) knownRunIds.add(xray.matter.task.runId);
          for (const run of Object.values(xray.runsByTask ?? {})) {
            if (run.runId) knownRunIds.add(run.runId);
          }
        }
        for (const lr of overviewRef.current?.liveRuns ?? []) {
          if (lr.rootTaskId === matterId || lr.backgroundTaskId === matterId) {
            knownRunIds.add(lr.id);
          }
        }
        const matterUpdates: Record<string, string> = {};
        let newestDelta: { runId: string; text: string } | null = null;
        for (const delta of batch) {
          const matchesMatter = knownRunIds.has(delta.runId)
            || (matterChannelId && delta.channelId === matterChannelId);
          if (!matchesMatter) continue;
          matterUpdates[delta.runId] = delta.text;
          newestDelta = { runId: delta.runId, text: delta.text };
        }
        if (newestDelta) {
          setLiveMatterDeltas((prev) => ({ ...prev, ...matterUpdates }));
          setLatestMatterDelta(newestDelta);
        }
      }
      setChannelSnapshot((prev) => {
        if (!prev) return prev;
        let messages = prev.messages;
        let changed = false;
        for (const delta of batch) {
          if (delta.channelId && delta.channelId !== prev.channelId) continue;
          const idx = messages.findIndex((m) => m.id === delta.assistantId);
          if (idx >= 0) {
            if (messages[idx]!.text === delta.text) continue;
            if (!changed) messages = [...messages];
            messages[idx] = { ...messages[idx]!, text: delta.text };
            changed = true;
          } else {
            if (!changed) messages = [...messages];
            messages.push({
              id: delta.assistantId,
              runId: delta.runId,
              role: "assistant",
              text: delta.text,
              attachments: [],
              createdAt: Date.now(),
              channelId: prev.channelId,
              senderType: "agent",
            });
            changed = true;
          }
        }
        return changed ? { ...prev, messages } : prev;
      });
      requestAnimationFrame(() => {
        const el = peekBodyRef.current;
        if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
          el.scrollTop = el.scrollHeight;
        }
      });
    };
    const scheduleMatterXrayRefresh = (taskId: string) => {
      if (document.hidden || !taskId) return;
      const now = Date.now();
      const elapsed = now - lastMatterXraySyncAt;
      if (elapsed >= 220 && matterXrayTimer === null) {
        lastMatterXraySyncAt = now;
        void loadMatterXray(taskId);
        return;
      }
      if (matterXrayTimer === null) {
        matterXrayTimer = window.setTimeout(() => {
          matterXrayTimer = null;
          if (!mounted || document.hidden || activeMatterIdRef.current !== taskId) return;
          lastMatterXraySyncAt = Date.now();
          void loadMatterXray(taskId);
        }, Math.max(120, 220 - elapsed));
      }
    };
    const scheduleOverviewRefresh = () => {
      if (document.hidden) return;
      const now = Date.now();
      const elapsed = now - lastOverviewSyncAt;
      if (elapsed >= 350 && overviewTimer === null) {
        lastOverviewSyncAt = now;
        void refreshOverview();
        return;
      }
      if (overviewTimer === null) {
        overviewTimer = window.setTimeout(() => {
          overviewTimer = null;
          if (!mounted || document.hidden) return;
          lastOverviewSyncAt = Date.now();
          void refreshOverview();
        }, Math.max(150, 350 - elapsed));
      }
    };
    const keep = (fn: UnlistenFn) => (mounted ? listeners.push(fn) : fn());
    const cancelHiddenWarmup = () => {
      if (hiddenWarmupTimer !== null) {
        window.clearTimeout(hiddenWarmupTimer);
        hiddenWarmupTimer = null;
      }
    };
    void Promise.all([
      listen("panel-opened", () => {
        cancelHiddenWarmup();
        resetBar();
      }).then(keep),
      listen("panel-resumed", () => {
        if (!mounted) return;
        cancelHiddenWarmup();
        animateResizeReadyRef.current = false;
        lastTargetHeightRef.current = null;
        setResumeSyncNonce((n) => n + 1);
        void refreshOverview();
        if (activeMatterIdRef.current) {
          void loadMatterXray(activeMatterIdRef.current);
        } else if (activeChannelIdRef.current) {
          void loadChannelSnapshot(activeChannelIdRef.current);
        }
        // A resumed draft still belongs to the app/document it was captured from.
        if (!hasDraftRef.current) refreshFrontmostContext();
        if (!catalogLoadedRef.current) {
          void refreshAppCatalog(true);
        }
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }).then(keep),
      listen("catalog-ready", () => {
        if (!mounted) return;
        void refreshAppCatalog(false);
      }).then(keep),
      listen<{ name: string; mimeType: string; base64: string }>("launcher-screenshot-captured", ({ payload }) => {
        if (!mounted || !payload?.base64) return;
        void invoke("take_pending_screenshot").catch(() => {});
        setMaterialPicker(undefined);
        setAttachments([shotToAttachment(payload)]);
        setConversationDismissed(true);
        setRevealedChannelId(null);
        setFeedback(null);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }).then(keep),
      listen<Snapshot>("agent-event", ({ payload }) => {
        if (!mounted) return;
        scheduleOverviewRefresh();
        const curMatterId = activeMatterIdRef.current;
        if (curMatterId) {
          const curMatterCh = activeMatterChannelIdRef.current;
          const chMatch = Boolean(payload?.channelId && curMatterCh && payload.channelId === curMatterCh);
          const runMatch = Boolean(
            Array.isArray(payload?.runs) && payload.runs.some(
              (r) => r.backgroundTaskId === curMatterId || r.taskId === curMatterId,
            ),
          );
          if (chMatch || runMatch || !curMatterCh) {
            scheduleMatterXrayRefresh(curMatterId);
          }
        }
        if (payload?.channelId && activeChannelIdRef.current && payload.channelId === activeChannelIdRef.current) {
          setChannelSnapshot((prev) => (prev ? reconcileValue(prev, payload) : payload));
          const opt = optimisticTurnRef.current;
          if (opt && !opt.taskId && opt.channelId && opt.channelId === payload.channelId) {
            const matchedRun = payload.runs.find((r) => (
              r.createdAt >= opt.createdAt - 1_000
              && (
                r.status === "running"
                || payload.messages.some((m) => m.runId === r.id && m.role === "user" && m.text === opt.userText)
              )
            ));
            if (matchedRun) {
              setPinnedRunIds((prev) => {
                if (prev.has(matchedRun.id)) return prev;
                const next = new Set(prev);
                next.add(matchedRun.id);
                return next;
              });
              setOptimisticTurn(null);
            }
          }
        }
      }).then(keep),
      listen<{ channelId?: string; runId: string; assistantId: string; text: string }>("agent-delta", ({ payload }) => {
        if (!mounted || !payload?.assistantId) return;
        const curMatterId = activeMatterIdRef.current;
        const curMatterCh = activeMatterChannelIdRef.current;
        const matchesMatter = Boolean(
          curMatterId && (!payload.channelId || !curMatterCh || payload.channelId === curMatterCh),
        );
        const matchesChannel = Boolean(
          !payload.channelId || !activeChannelIdRef.current || payload.channelId === activeChannelIdRef.current,
        );
        if (!matchesMatter && !matchesChannel) return;
        pendingDeltas.set(payload.assistantId, payload);
        if (deltaRafId === 0) {
          deltaRafId = requestAnimationFrame(flushDeltas);
        }
      }).then(keep),
    ]).then(() => {
      if (!mounted) return;
      if (!document.hidden) {
        void refreshOverview();
        void refreshAppCatalog(true);
        refreshFrontmostContext();
        consumePendingScreenshot();
        inputRef.current?.focus({ preventScroll: true });
      } else {
        // Hidden at cold boot: defer warm-up past first paint so workspace startup stays silky,
        // while still pre-warming the app catalog & overview before first Cmd+Space open.
        hiddenWarmupTimer = window.setTimeout(() => {
          hiddenWarmupTimer = null;
          if (!mounted) return;
          if (!catalogLoadedRef.current) void refreshAppCatalog(true);
          void refreshOverview();
        }, 2_500);
      }
    }).catch(() => {});
    return () => {
      mounted = false;
      cancelHiddenWarmup();
      if (deltaRafId !== 0) {
        cancelAnimationFrame(deltaRafId);
        deltaRafId = 0;
      }
      if (overviewTimer !== null) {
        window.clearTimeout(overviewTimer);
        overviewTimer = null;
      }
      if (matterXrayTimer !== null) {
        window.clearTimeout(matterXrayTimer);
        matterXrayTimer = null;
      }
      if (catalogRetryTimerRef.current !== null) {
        window.clearTimeout(catalogRetryTimerRef.current);
        catalogRetryTimerRef.current = null;
      }
      listeners.forEach((fn) => fn());
    };
  }, [loadChannelSnapshot, loadMatterXray, refreshAppCatalog, refreshOverview]);

  const activeAgents = useMemo(
    () => (overview?.agents ?? []).filter((a) => !a.archived),
    [overview?.agents],
  );

  const defaultAgent = useMemo(
    () => activeAgents.find((a) => a.id === overview?.secretaryAgentId) ?? activeAgents[0] ?? null,
    [activeAgents, overview?.secretaryAgentId],
  );

  const conversationTarget = useMemo(
    () => resolveLauncherConversationTarget({
      activeAgents,
      channels: overview?.channels ?? [],
      defaultAgent,
      liveRuns: overview?.liveRuns,
      selectedAgentId,
    }),
    [activeAgents, defaultAgent, overview?.channels, overview?.liveRuns, selectedAgentId],
  );

  const activeAgent = conversationTarget.agent ?? defaultAgent;
  const activeChannel = conversationTarget.channel ?? null;
  const activeChannelId = activeChannel?.id;
  activeChannelIdRef.current = activeChannelId;

  const isCustomPartnerSelected = Boolean(
    selectedAgentId && activeAgent && defaultAgent && activeAgent.id !== defaultAgent.id,
  );

  const isOverviewFreshForOpen = overviewSyncedEpoch >= openEpoch && Boolean(overview);
  const autoExpandReady = isOverviewFreshForOpen && conversationTarget.shouldAutoExpand;

  // Capture each channel's initial lastViewedAt baseline once per Launcher open (after fresh overview
  // arrives) so marking read while the user is reading doesn't yank the reply off screen.
  if (isOverviewFreshForOpen && activeChannel && !unreadBaselineByChannelRef.current.has(activeChannel.id)) {
    unreadBaselineByChannelRef.current.set(activeChannel.id, activeChannel.lastViewedAt ?? 0);
  }
  const activeUnreadBaseline = activeChannel
    ? (unreadBaselineByChannelRef.current.get(activeChannel.id) ?? activeChannel.lastViewedAt ?? 0)
    : 0;

  // Keep revealedChannelId sticky once an unread/running reply auto-opens during this session.
  useEffect(() => {
    if (!conversationDismissed && autoExpandReady && activeChannelId && revealedChannelId !== activeChannelId) {
      setRevealedChannelId(activeChannelId);
    }
  }, [activeChannelId, autoExpandReady, conversationDismissed, revealedChannelId]);

  const hasSessionChat = Boolean(activeMatterId || optimisticTurn || pinnedRunIds.size > 0);
  const activeChannelLiveRun = useMemo(
    () => findActiveChatRunForChannel(overview?.liveRuns, activeChannelId),
    [activeChannelId, overview?.liveRuns],
  );
  const activeMatterLiveRun = useMemo(
    () => (activeMatterId
      ? overview?.liveRuns?.find(
          (run) => run.rootTaskId === activeMatterId || run.backgroundTaskId === activeMatterId,
        )
      : undefined),
    [activeMatterId, overview?.liveRuns],
  );
  const shouldShowConversation = Boolean(
    !conversationDismissed
    && (hasSessionChat || conversationOpenedExplicitly || autoExpandReady || (activeChannelId && revealedChannelId === activeChannelId)),
  );

  // Load channel snapshot whenever a legacy/unread conversation needs to be shown (no active Matter).
  useEffect(() => {
    if (activeMatterId || !activeChannelId || !shouldShowConversation) return;
    if (channelSnapshot?.channelId !== activeChannelId) {
      setChannelSnapshot(null);
    }
    void loadChannelSnapshot(activeChannelId);
  }, [activeMatterId, activeChannelId, shouldShowConversation, loadChannelSnapshot]);

  const pendingMatterDecisions = useMemo(
    () => (activeMatterId
      ? (activeMatterXray?.decisions ?? []).filter((d) => d.status === "pending")
      : []),
    [activeMatterId, activeMatterXray?.decisions],
  );

  const matterTurns = useMemo<LauncherChatTurn[]>(
    () => (activeMatterId
      ? extractLauncherMatterTurns(activeMatterXray, liveMatterDeltas, latestMatterDelta, overview?.liveRuns)
      : []),
    [activeMatterId, activeMatterXray, latestMatterDelta, liveMatterDeltas, overview?.liveRuns],
  );

  const displayTurns = useMemo<LauncherChatTurn[]>(() => {
    if (activeMatterId) return matterTurns;
    if (!activeChannelId || !channelSnapshot || channelSnapshot.channelId !== activeChannelId) return [];
    const includeLatestFallback = Boolean(
      conversationTarget.shouldAutoExpand
      || conversationOpenedExplicitly
      || (activeChannelId && revealedChannelId === activeChannelId)
      || activeChannelLiveRun,
    );
    return extractLauncherChatTurns(channelSnapshot, {
      unreadBaselineAt: activeUnreadBaseline,
      pinnedRunIds,
      includeLatestFallback,
      maxTurns: 3,
    });
  }, [
    activeChannelId,
    activeChannelLiveRun,
    activeMatterId,
    activeUnreadBaseline,
    channelSnapshot,
    conversationOpenedExplicitly,
    conversationTarget.shouldAutoExpand,
    matterTurns,
    pinnedRunIds,
    revealedChannelId,
  ]);

  const runningTurn = useMemo(
    () => [...displayTurns].reverse().find((t) => t.status === "running"),
    [displayTurns],
  );
  const isMatterActiveRunning = Boolean(
    activeMatterId && (
      (optimisticTurn && !optimisticTurn.error)
      || runningTurn
      || activeMatterLiveRun
      || (pendingMatterDecisions.length === 0 && (
        activeMatterXray?.hasActiveLeadTurn
        || activeMatterXray?.matter.task.status === "running"
        || activeMatterXray?.matter.task.status === "queued"
      ))
    ),
  );
  const isChatRunning = activeMatterId
    ? isMatterActiveRunning
    : Boolean(
        (optimisticTurn && !optimisticTurn.error)
        || runningTurn
        || activeChannelLiveRun,
      );

  // Keep active Launcher Matter synchronized while running or awaiting initial hydration.
  useEffect(() => {
    if (!activeMatterId) return;
    void loadMatterXray(activeMatterId);
  }, [activeMatterId, loadMatterXray]);

  useEffect(() => {
    if (!activeMatterId || (!isMatterActiveRunning && activeMatterXray)) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadMatterXray(activeMatterId);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [activeMatterId, activeMatterXray, isMatterActiveRunning, loadMatterXray]);
  const latestTurn = displayTurns.length > 0 ? displayTurns[displayTurns.length - 1] : undefined;
  const latestAssistantText = latestTurn?.assistantMessage?.text?.trim() ?? "";

  // Parse trailing @mention token (Chinese name or pinyin) for interactive picker
  const trailingMention = useMemo(() => findTrailingMentionQuery(text), [text]);
  const mentionQuery = trailingMention ? trailingMention.query : null;

  const providersById = useMemo(
    () => new Map((overview?.providers ?? []).map((p) => [p.id, p])),
    [overview?.providers],
  );

  const mentionOptions = useMemo<MentionOption[]>(() => {
    const query = mentionQuery !== null ? mentionQuery : manualPickerOpen ? "" : null;
    if (query === null || !overview) return [];
    const ranked: { option: MentionOption; rank: number; isDefault: boolean; unread: boolean }[] = [];
    for (const ag of activeAgents) {
      const rank = matchAgentMentionQuery(ag, query);
      if (rank < Infinity) {
        const p = providersById.get(ag.runtimeProviderId);
        const ch = findCanonicalDirectChannel(overview.channels ?? [], ag.id);
        const unread = hasUnreadChannelReply(ch) || Boolean(findActiveChatRunForChannel(overview.liveRuns, ch?.id));
        const isDefault = Boolean(defaultAgent && ag.id === defaultAgent.id);
        ranked.push({
          rank,
          isDefault,
          unread,
          option: {
            kind: "agent",
            id: `ag:${ag.id}`,
            title: ag.name,
            subtitle: ag.description,
            badge: unread
              ? tr("未读", "Unread")
              : isDefault
                ? tr("默认伙伴", "Default")
                : (p ? (p.preset?.toUpperCase() ?? "CLI") : tr("未绑定", "Unbound")),
            agent: ag,
            agentId: ag.id,
            unread,
          },
        });
      }
    }
    ranked.sort((a, b) => a.rank - b.rank || Number(b.unread) - Number(a.unread) || Number(b.isDefault) - Number(a.isDefault));
    return ranked.slice(0, 6).map((item) => item.option);
  }, [activeAgents, defaultAgent, manualPickerOpen, mentionQuery, overview, providersById, tr]);

  const pickerOpen = (mentionQuery !== null || manualPickerOpen) && activeAgents.length > 1 && mentionOptions.length > 0;

  // Match /Playbooks when user types leading "/"
  const slashMatch = useMemo(() => {
    if (pickerOpen || pendingPlaybookVars) return null;
    const m = text.match(/^\/([^\s]*)(?:\s+([\s\S]*))?$/u);
    if (!m) return null;
    return { query: m[1] ?? "", trailing: (m[2] ?? "").trim() };
  }, [pickerOpen, pendingPlaybookVars, text]);

  const projectsById = useMemo(
    () => new Map((overview?.projects ?? []).map((p) => [p.id, p])),
    [overview?.projects],
  );

  const matchedDesktopProject = useMemo(
    () => matchProjectFromDesktopContext(frontmostCtx, overview?.projects ?? []),
    [frontmostCtx, overview?.projects],
  );

  const activeDesktopProjectId = matchedDesktopProject?.project.id ?? null;

  const playbookMatches = useMemo<QuickAction[]>(() => {
    if (!slashMatch) return [];
    const eligible = selectPlaybooksForFlash(
      (overview?.quickActions ?? []).filter(
        (qa) => qa.kind === "agent_prompt" && qa.showInContext !== false && qa.showInLauncher !== false && Boolean(qa.promptTemplate?.trim()),
      ),
      overview?.projects ?? [],
      {
        query: slashMatch.query,
        activeProjectId: activeDesktopProjectId,
        appName: frontmostCtx?.appName,
        appId: frontmostCtx?.appId,
        pageUrl: frontmostCtx?.pageUrl,
      },
    );
    return eligible
      .map((pb, idx) => ({ pb, rank: matchPlaybookQuery(pb, slashMatch.query), idx }))
      .filter((item) => item.rank < Infinity)
      .sort((a, b) => {
        const aProj = activeDesktopProjectId && a.pb.projectId === activeDesktopProjectId ? 0 : 1;
        const bProj = activeDesktopProjectId && b.pb.projectId === activeDesktopProjectId ? 0 : 1;
        return a.rank - b.rank || aProj - bProj || a.pb.sortOrder - b.pb.sortOrder || a.idx - b.idx;
      })
      .slice(0, 6)
      .map((item) => item.pb);
  }, [activeDesktopProjectId, frontmostCtx?.appId, frontmostCtx?.appName, frontmostCtx?.pageUrl, overview?.projects, overview?.quickActions, slashMatch]);

  const playbooksDrawerOpen = Boolean(slashMatch && playbookMatches.length > 0 && !slashMatch.trailing);
  const shortcutToRun = pendingPlaybookVars?.playbook ?? (
    playbooksDrawerOpen ? playbookMatches[playbookIdx] ?? playbookMatches[0] : slashMatch?.trailing ? playbookMatches[0] : undefined
  );
  const displayAgent = useMemo(
    () => (activeMatterXray?.matter.ownerAgentId
      ? activeAgents.find((a) => a.id === activeMatterXray.matter.ownerAgentId) ?? activeAgent
      : activeAgent),
    [activeAgent, activeAgents, activeMatterXray?.matter.ownerAgentId],
  );
  const missingVars = pendingPlaybookVars ? unfilledShortcutFields(pendingPlaybookVars.vars, pendingPlaybookVars.values) : [];
  const hasDraft = Boolean(text.trim() || attachments.length || materialPicker || pendingPlaybookVars || hasSessionChat);
  hasDraftRef.current = hasDraft;
  useEffect(() => {
    if (hasDraft && overview?.activeOrgId) {
      setDraftOrgId((prev) => prev ?? overview.activeOrgId ?? undefined);
    } else if (!hasDraft) {
      setDraftOrgId(undefined);
    }
  }, [hasDraft, overview?.activeOrgId]);
  const draftOrgChanged = Boolean(draftOrgId && draftOrgId !== overview?.activeOrgId);

  // Match installed tools by keyword and usage.
  const toolMatches = useMemo<ToolRegistryRecord[]>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || hasSessionChat || isCustomPartnerSelected || attachments.length > 0) {
      return [];
    }
    const q = text.trim().toLowerCase();
    if (!q || q.startsWith("@") || q.startsWith("/") || q.length > 36) return [];
    const candidates = selectToolsForLauncher(overview?.tools ?? [], {
      query: q,
      appName: frontmostCtx?.appName,
      appId: frontmostCtx?.appId,
      pageUrl: frontmostCtx?.pageUrl,
    });
    const scored: { tool: ToolRegistryRecord; rank: number }[] = [];
    for (const tool of candidates) {
      const title = tool.title.toLowerCase();
      const slug = tool.slug.toLowerCase();
      const id = tool.id.toLowerCase();
      const desc = tool.description.toLowerCase();
      const keywords = [...(tool.keywords ?? []), ...(findBuiltinTool(tool.id)?.keywords ?? [])].map((k) => k.toLowerCase());
      let rank = Infinity;
      if (title === q || slug === q || keywords.includes(q)) rank = 0;
      else if (title.startsWith(q) || slug.startsWith(q) || keywords.some((k) => k.startsWith(q))) rank = 1;
      else if (title.includes(q) || slug.includes(q) || id.includes(q) || keywords.some((k) => k.includes(q))) rank = 2;
      else if (q.length >= 2 && desc.includes(q)) rank = 3;
      if (rank < Infinity) scored.push({ tool, rank });
    }
    scored.sort((a, b) => {
      return a.rank - b.rank || (b.tool.humanRunCount + b.tool.agentRunCount) - (a.tool.humanRunCount + a.tool.agentRunCount);
    });
    return scored.slice(0, 4).map((item) => item.tool);
  }, [frontmostCtx?.appId, frontmostCtx?.appName, frontmostCtx?.pageUrl, pickerOpen, playbooksDrawerOpen, pendingPlaybookVars, hasSessionChat, isCustomPartnerSelected, attachments.length, text, overview?.tools]);

  const jsonTriggerTool = useMemo(() => findToolForTrigger(overview?.tools, "json"), [overview?.tools]);
  const qrGenTriggerTool = useMemo(
    () => findToolForTrigger(overview?.tools, "qr_generate") ?? findToolForTrigger(overview?.tools, "url"),
    [overview?.tools],
  );
  const qrDecodeTriggerTool = useMemo(() => findToolForTrigger(overview?.tools, "qr_decode"), [overview?.tools]);

  // 0-Token Instant Local Layer: instant math / timestamp / color / JSON / URL on typed input OR clipboard preview when empty
  const instantLocalResult = useMemo<{ source: "typed" | "clipboard"; rawText: string; item: ClipboardQuickSuggestion } | null>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || attachments.length > 0) {
      return null;
    }
    const matchesInstant = (hit: ClipboardQuickSuggestion | null): hit is ClipboardQuickSuggestion => {
      if (!hit) return false;
      if ((hit.kind === "math" || hit.kind === "unit" || hit.kind === "datetime" || hit.kind === "decode" || hit.kind === "timestamp" || hit.kind === "color" || hit.kind === "json") && hit.copyText) {
        return true;
      }
      if (hit.kind === "url" && qrGenTriggerTool) {
        return true;
      }
      return false;
    };
    const clean = text.trim();
    if (clean) {
      if (clean.startsWith("@") || clean.startsWith("/") || hasSessionChat) return null;
      const hit = inspectClipboardPreview({ sequence: 0, kind: "text", text: clean });
      if (matchesInstant(hit)) {
        return { source: "typed", rawText: clean, item: hit };
      }
      return null;
    }
    if (shouldShowConversation) return null;
    if (clipboardPreview && clipboardPreview.sequence !== dismissedClipboardSeq) {
      const hit = inspectClipboardPreview(clipboardPreview);
      if (matchesInstant(hit)) {
        return { source: "clipboard", rawText: clipboardPreview.text ?? "", item: hit };
      }
    }
    return null;
  }, [
    attachments.length,
    clipboardPreview,
    dismissedClipboardSeq,
    hasSessionChat,
    qrGenTriggerTool,
    pendingPlaybookVars,
    pickerOpen,
    playbooksDrawerOpen,
    shouldShowConversation,
    text,
  ]);

  // Show shortcuts for the matched desktop project.
  const matchedProjectQuickStrip = useMemo(() => {
    if (
      !matchedDesktopProject
      || text.trim().length > 0
      || pickerOpen
      || playbooksDrawerOpen
      || pendingPlaybookVars
      || shouldShowConversation
      || attachments.length > 0
      || instantLocalResult
    ) {
      return null;
    }
    const project = matchedDesktopProject.project;
    const projectPlaybookCount = filterPlaybooksForProject(
      (overview?.quickActions ?? []).filter((qa) => qa.kind === "agent_prompt" && qa.showInContext !== false && qa.showInLauncher !== false),
      project.id,
    ).length;
    if (projectPlaybookCount === 0) return null;
    return {
      project,
      reason: matchedDesktopProject.reason,
      playbookCount: projectPlaybookCount,
    };
  }, [
    attachments.length,
    instantLocalResult,
    matchedDesktopProject,
    overview?.quickActions,
    pendingPlaybookVars,
    pickerOpen,
    playbooksDrawerOpen,
    shouldShowConversation,
    text,
  ]);

  // Unified Desktop Entry: local apps (0ms) + system actions (0ms) + debounced local file search (150ms)
  const localQueryEligible = useMemo(
    () => shouldQueryLocalDesktop(text, {
      hasAttachments: attachments.length > 0,
      pickerOpen,
      playbooksDrawerOpen,
      quickPeekOpen: hasSessionChat,
      hasSelectedTarget: isCustomPartnerSelected,
      pendingPlaybookVars: Boolean(pendingPlaybookVars),
      hasInstantLocalResult: Boolean(instantLocalResult && instantLocalResult.source === "typed"),
    }),
    [
      attachments.length,
      hasSessionChat,
      instantLocalResult,
      isCustomPartnerSelected,
      pendingPlaybookVars,
      pickerOpen,
      playbooksDrawerOpen,
      text,
    ],
  );

  useEffect(() => {
    const trimmed = text.trim();
    if (!isTauri() || !localQueryEligible || trimmed.length < 2) {
      fileSearchSeqRef.current += 1;
      setLocalFiles((prev) => (prev.length > 0 ? [] : prev));
      return;
    }
    const seq = ++fileSearchSeqRef.current;
    const timer = window.setTimeout(() => {
      void invoke<LauncherFileItem[]>("launcher_search_files", { query: trimmed, limit: 6 })
        .then((hits) => {
          if (fileSearchSeqRef.current === seq) {
            setLocalFiles(Array.isArray(hits) ? hits : []);
          }
        })
        .catch(() => {
          if (fileSearchSeqRef.current === seq) {
            setLocalFiles([]);
          }
        });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [localQueryEligible, text]);

  const rankedLocal = useMemo(() => {
    if (!localQueryEligible) {
      return { hits: [] as LauncherLocalHit[], strongPrimaryMatch: false, primaryHit: null };
    }
    return rankLocalHits({
      apps: appCatalog,
      files: localFiles,
      query: text,
      isMac: mac,
      maxApps: 4,
      maxFiles: 4,
      maxSystem: 3,
      maxTotal: 6,
    });
  }, [appCatalog, localFiles, localQueryEligible, mac, text]);

  const localDrawerEntries = useMemo<LocalDrawerEntry[]>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || hasSessionChat) {
      return [];
    }
    const strongDesktop: LocalDrawerEntry[] = [];
    const secondaryDesktop: LocalDrawerEntry[] = [];
    const fileEntries: LocalDrawerEntry[] = [];
    for (const hit of rankedLocal.hits) {
      if (hit.kind === "app") {
        const entry: LocalDrawerEntry = { kind: "app", id: hit.id, app: hit.app, strong: hit.strong };
        if (hit.strong) strongDesktop.push(entry);
        else secondaryDesktop.push(entry);
      } else if (hit.kind === "system") {
        const entry: LocalDrawerEntry = { kind: "system", id: hit.id, action: hit.action, strong: hit.strong };
        if (hit.strong) strongDesktop.push(entry);
        else secondaryDesktop.push(entry);
      } else {
        fileEntries.push({ kind: "file", id: hit.id, file: hit.file });
      }
    }
    const toolEntries: LocalDrawerEntry[] = toolMatches.slice(0, 3).map((tool) => ({
      kind: "tool",
      id: `tool:${tool.id}`,
      tool,
    }));
    const merged = [...strongDesktop, ...toolEntries, ...secondaryDesktop, ...fileEntries].slice(0, 6);
    if (merged.length === 0) return [];
    const trimmed = text.trim();
    if (rankedLocal.hits.length > 0 && trimmed) {
      merged.push({ kind: "ai_fallback", id: "ai:fallback", query: trimmed });
    }
    return merged;
  }, [
    hasSessionChat,
    pendingPlaybookVars,
    pickerOpen,
    playbooksDrawerOpen,
    rankedLocal.hits,
    text,
    toolMatches,
  ]);

  const hasDesktopHits = rankedLocal.hits.length > 0;
  const localDrawerOpen = !pickerOpen && !playbooksDrawerOpen && !pendingPlaybookVars && !hasSessionChat && localDrawerEntries.length > 0;

  const handleCopyInstantResult = useCallback(async () => {
    const copyText = instantLocalResult?.item.copyText;
    if (!copyText) return;
    try {
      await invoke("copy_text", { text: copyText });
    } catch {
      try { await navigator.clipboard.writeText(copyText); } catch { /* ignore */ }
    }
    setInstantCopied(true);
    setFeedback({ tone: "ok", text: tr("已复制：{text}", "Copied: {text}", { text: copyText.slice(0, 48) }) });
    window.setTimeout(() => setInstantCopied(false), 1400);
  }, [instantLocalResult, tr]);

  const materialItems = materialPicker?.pending ?? attachments;
  const materialTools = useMemo(() => materialItems.length && !draftOrgChanged
    ? selectToolsForLauncher(overview?.tools ?? [], {
        appId: frontmostCtx?.appId, appName: frontmostCtx?.appName, pageUrl: frontmostCtx?.pageUrl,
      }).filter(tool => matchesMaterials(tool, materialItems))
    : [], [materialItems, draftOrgChanged, overview?.tools, frontmostCtx]);
  const closeMaterialPicker = () => {
    setMaterialPicker(undefined);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  // Zero-typing chips for screenshot / image / dropped files
  const attachmentChips = useMemo<QuickChipSpec[]>(() => {
    if (attachments.length === 0 || pendingPlaybookVars) return [];
    const tool = materialTools[0];
    const materialChips: QuickChipSpec[] = tool && !suggesting ? [{
      id: "tool-materials", kind: "material", actionId: materialTools.length === 1 ? tool.id : "",
      label: tr("用工具打开…", "Open with…"),
    }] : [];
    const hasOnlyImages = attachments.every((a) => a.isImage);
    if (hasOnlyImages) {
      return [
        ...materialChips,
        ...(qrDecodeTriggerTool && attachments.length === 1
          ? [{ id: "qr-decode", label: tr("识别二维码", "Scan QR code"), actionId: "qr_decode", kind: "tool_qr_decode" as const }]
          : []),
        { id: "ocr", label: tr("提取文字", "Extract text"), actionId: "ocr_image", kind: "chat" },
        { id: "translate-img", label: tr("翻译图文", "Translate image"), actionId: "translate_image", kind: "chat" },
        { id: "explain-img", label: tr("解释界面", "Explain screen"), actionId: "explain_image", kind: "chat" },
      ];
    }
    return [
      ...materialChips,
      { id: "sum-file", label: tr("总结文件", "Summarize file"), actionId: "summarize_file", kind: "chat" },
      { id: "explain-file", label: tr("解释问题", "Explain issue"), actionId: "explain_error", kind: "chat" },
    ];
  }, [attachments, materialTools, suggesting, qrDecodeTriggerTool, pendingPlaybookVars, tr]);

  useEffect(() => {
    setMentionIdx(0);
    keyboardNavRef.current = false;
  }, [mentionQuery, manualPickerOpen]);

  useEffect(() => {
    setPlaybookIdx(0);
    keyboardNavRef.current = false;
  }, [slashMatch?.query, playbooksDrawerOpen]);

  useEffect(() => {
    const nextIdx = localDrawerOpen && rankedLocal.strongPrimaryMatch ? 0 : -1;
    setLocalIdx(nextIdx);
    selectedLocalIdRef.current = nextIdx >= 0 ? (localDrawerEntries[nextIdx]?.id ?? null) : null;
    keyboardNavRef.current = false;
  }, [text, rankedLocal.strongPrimaryMatch, localDrawerOpen]);

  // Preserve highlighted row by ID if async file search appends/shifts entries for the same query
  useEffect(() => {
    if (!localDrawerOpen) {
      selectedLocalIdRef.current = null;
      return;
    }
    const targetId = selectedLocalIdRef.current;
    if (!targetId) return;
    const foundIdx = localDrawerEntries.findIndex((entry) => entry.id === targetId);
    if (foundIdx >= 0 && foundIdx !== localIdx) {
      setLocalIdx(foundIdx);
    } else if (foundIdx === -1 && localIdx >= localDrawerEntries.length) {
      setLocalIdx(localDrawerEntries.length - 1);
    }
  }, [localDrawerEntries, localDrawerOpen, localIdx]);

  // Keep drawer mounted with fade-out during animated native window collapse
  useEffect(() => {
    if (pickerOpen) {
      setRenderedDrawer({
        kind: "partners",
        mentions: mentionOptions,
        playbooks: [],
        localEntries: [],
        hasDesktopHits: false,
        strongPrimaryMatch: false,
        state: "open",
      });
      return;
    }
    if (playbooksDrawerOpen) {
      setRenderedDrawer({
        kind: "playbooks",
        mentions: [],
        playbooks: playbookMatches,
        localEntries: [],
        hasDesktopHits: false,
        strongPrimaryMatch: false,
        state: "open",
      });
      return;
    }
    if (localDrawerOpen) {
      setRenderedDrawer({
        kind: "local",
        mentions: [],
        playbooks: [],
        localEntries: localDrawerEntries,
        hasDesktopHits,
        strongPrimaryMatch: rankedLocal.strongPrimaryMatch,
        state: "open",
      });
      return;
    }
    setRenderedDrawer((prev) => (prev ? { ...prev, state: "closing" } : null));
    const timer = window.setTimeout(() => {
      setRenderedDrawer((prev) => (prev?.state === "closing" ? null : prev));
    }, DRAWER_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [
    hasDesktopHits,
    localDrawerEntries,
    localDrawerOpen,
    mentionOptions,
    pickerOpen,
    playbookMatches,
    playbooksDrawerOpen,
    rankedLocal.strongPrimaryMatch,
  ]);

  // Animate native macOS window height smoothly on expand/collapse
  const previewAttachment = useMemo(
    () => (previewAttachmentId ? attachments.find((a) => a.id === previewAttachmentId) ?? null : null),
    [attachments, previewAttachmentId],
  );
  useEffect(() => {
    if (previewAttachmentId && !previewAttachment) {
      setPreviewAttachmentId(null);
    }
  }, [previewAttachment, previewAttachmentId]);

  const singleImageAttachment = attachments.length === 1 && attachments[0]!.isImage ? attachments[0]! : null;
  const isCleanScreenshotMode = Boolean(
    singleImageAttachment && !materialPicker
    && singleImageAttachment.source === "screenshot"
    && !text.trim()
    && !previewAttachment
    && !hasSessionChat
    && !renderedDrawer
    && !pendingPlaybookVars
    && !feedback
    && !manualPickerOpen
    && !isCustomPartnerSelected,
  );
  const conversationOpen = Boolean(
    shouldShowConversation
    && !materialPicker
    && !pendingPlaybookVars
    && !previewAttachment
    && !pickerOpen
    && !playbooksDrawerOpen
    && !localDrawerOpen
    && !instantLocalResult
    && !isCleanScreenshotMode
    && (Boolean(activeMatterId) || Boolean(optimisticTurn) || displayTurns.length > 0 || Boolean(activeChannelLiveRun)),
  );
  const viewedWatermark = useMemo(
    () => computeChannelViewedWatermark({ channel: activeChannel, turns: displayTurns }),
    [activeChannel, displayTurns],
  );
  readContextRef.current = {
    channelId: activeChannelId,
    hasDisplayedCanvas: conversationOpen && displayTurns.length > 0,
    isRunning: isChatRunning,
    coveredByLocalDrawer: localDrawerOpen || pickerOpen || playbooksDrawerOpen,
    watermark: viewedWatermark,
  };

  // Track how long the latest completed partner reply has been visibly displayed, and auto-ack
  // unread state after a brief read dwell so next open starts fresh without swallowing app launches.
  const visibleCompletedKey = conversationOpen && !isChatRunning && activeChannelId && latestTurn
    ? `${activeChannelId}:${latestTurn.runId}:${latestTurn.updatedAt}`
    : "";
  useEffect(() => {
    if (!visibleCompletedKey || !activeChannelId) {
      shownReplyKeyRef.current = "";
      shownAtRef.current = 0;
      return;
    }
    if (shownReplyKeyRef.current !== visibleCompletedKey) {
      shownReplyKeyRef.current = visibleCompletedKey;
      shownAtRef.current = Date.now();
    }
    if (!hasUnreadChannelReply(activeChannel)) return;
    const watermark = viewedWatermark ?? Date.now();
    const timer = window.setTimeout(() => {
      if (document.hidden) return;
      const ctx = readContextRef.current;
      if (ctx.channelId === activeChannelId && ctx.hasDisplayedCanvas && !ctx.isRunning && !ctx.coveredByLocalDrawer) {
        markChannelViewed(activeChannelId, watermark);
      }
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [activeChannel, activeChannelId, markChannelViewed, viewedWatermark, visibleCompletedKey]);

  // Measure live partner conversation height so the window hugs short & multi-turn replies seamlessly.
  const peekOpen = conversationOpen;
  useLayoutEffect(() => {
    if (!peekOpen) {
      setPeekContentHeight(0);
      return;
    }
    const el = peekInnerRef.current;
    if (!el) return;
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const next = Math.ceil(el.getBoundingClientRect().height);
      setPeekContentHeight((prev) => (prev === next ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(() => {
      if (rafId === 0) rafId = requestAnimationFrame(measure);
    });
    observer.observe(el);
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [peekOpen, activeChannelId, activeMatterId]);

  const activeRuns = overview?.activeRunCounts.total ?? 0;
  const pendingApprovals = overview?.approvals.length ?? 0;
  const isEmptyInput = !pendingPlaybookVars && !text.trim() && attachments.length === 0;
  const unreadShortcut = useMemo(() => {
    if (conversationDismissed && activeAgent && activeChannel && (hasUnreadChannelReply(activeChannel) || Boolean(activeChannelLiveRun))) {
      return { agent: activeAgent };
    }
    return conversationTarget.otherUnreadPartners[0] ?? null;
  }, [activeAgent, activeChannel, activeChannelLiveRun, conversationDismissed, conversationTarget.otherUnreadPartners]);
  const hasNoAgents = Boolean(overview && overview.agents.length === 0);
  const showFooter = Boolean(
    !isCleanScreenshotMode
    && !materialPicker
    && !pendingPlaybookVars
    && (conversationOpen || Boolean(feedback) || Boolean(unreadShortcut) || hasNoAgents),
  );

  const lastResumeSyncNonceRef = useRef(resumeSyncNonce);
  useEffect(() => {
    if (!isTauri()) return;
    const forceSync = resumeSyncNonce !== lastResumeSyncNonceRef.current;
    lastResumeSyncNonceRef.current = resumeSyncNonce;
    const attachExtra = reviewing || attachments.length === 0 || isCleanScreenshotMode
      ? 0
      : singleImageAttachment
        ? (peekOpen || previewAttachment ? 36 : SINGLE_IMAGE_EXTRA_HEIGHT)
        : (peekOpen || previewAttachment ? 40 : MULTI_FILES_EXTRA_HEIGHT);
    const instantExtra = instantLocalResult ? 44 : 0;
    const projectStripExtra = matchedProjectQuickStrip ? 40 : 0;
    const footerExtra = showFooter ? FOOTER_HEIGHT : 0;
    const baseHeight = COMPACT_HEIGHT + footerExtra + referenceHeight + suggestionHeight + attachExtra + instantExtra + projectStripExtra;
    let targetHeight = baseHeight;
    if (previewAttachment) {
      targetHeight = MAX_EXPANDED_HEIGHT;
    } else if (pendingPlaybookVars) {
      targetHeight = Math.min(
        MAX_EXPANDED_HEIGHT,
        baseHeight - 64 + Math.max(PLAYBOOK_VARS_EXTRA_HEIGHT, 104 + pendingPlaybookVars.vars.length * 58),
      );
    } else if (peekOpen) {
      const desiredPeek = Math.max(76, Math.min(340, peekContentHeight > 0 ? peekContentHeight + 28 : 84));
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + desiredPeek);
    } else if (pickerOpen) {
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + mentionOptions.length * 46);
    } else if (playbooksDrawerOpen) {
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + playbookMatches.length * 46);
    } else if (localDrawerOpen) {
      const fallbackGap = hasDesktopHits ? 8 : 0;
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + localDrawerEntries.length * 46 + fallbackGap);
    }
    const peekToggled = peekOpen !== prevPeekOpenRef.current;
    prevPeekOpenRef.current = peekOpen;
    const shouldAnimate = animateResizeReadyRef.current
      && lastTargetHeightRef.current !== null
      && lastTargetHeightRef.current !== targetHeight
      && (!peekOpen || peekToggled);
    const applyHeight = (nextHeight: number, animate: boolean) => {
      if (!forceSync && lastTargetHeightRef.current === nextHeight) {
        animateResizeReadyRef.current = true;
        return;
      }
      lastTargetHeightRef.current = nextHeight;
      animateResizeReadyRef.current = true;
      const width = Math.max(540, Math.min(820, window.innerWidth || 640));
      void invoke("resize_launcher", { width, height: nextHeight, animate }).catch(() => {});
    };
    const frame = requestAnimationFrame(() => {
      let resolvedHeight = targetHeight;
      const isCompactLayout = !previewAttachment && !peekOpen && !pendingPlaybookVars && !pickerOpen && !playbooksDrawerOpen && !localDrawerOpen;
      if ((materialPicker || isCompactLayout) && mainRef.current) {
        let naturalHeight = 0;
        for (const child of Array.from(mainRef.current.children)) {
          if (child instanceof HTMLElement && !child.classList.contains("dispatch-drop-overlay")) {
            naturalHeight += child.offsetHeight;
          }
        }
        if (naturalHeight > 0) {
          resolvedHeight = Math.max(COMPACT_HEIGHT, Math.min(MAX_EXPANDED_HEIGHT, Math.ceil(naturalHeight)));
        }
      }
      applyHeight(resolvedHeight, shouldAnimate);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    attachments.length,
    materialPicker,
    materialHeight,
    suggestionHeight,
    reviewing,
    referenceHeight,
    materialTools.length,
    feedback,
    hasDesktopHits,
    instantLocalResult,
    isCleanScreenshotMode,
    localDrawerEntries.length,
    localDrawerOpen,
    matchedProjectQuickStrip,
    mentionOptions.length,
    peekContentHeight,
    peekOpen,
    pendingPlaybookVars,
    pickerOpen,
    playbookMatches.length,
    playbooksDrawerOpen,
    previewAttachment,
    resumeSyncNonce,
    showFooter,
    singleImageAttachment,
  ]);

  // Measure active row for single smooth sliding highlight indicator
  const activeDrawerKind = renderedDrawer?.state === "open" ? renderedDrawer.kind : null;
  const activeHighlightIdx = activeDrawerKind === "partners"
    ? mentionIdx
    : activeDrawerKind === "playbooks"
      ? playbookIdx
      : activeDrawerKind === "local"
        ? localIdx
        : -1;
  const activeItemCount = activeDrawerKind === "partners"
    ? (renderedDrawer?.mentions.length ?? 0)
    : activeDrawerKind === "playbooks"
      ? (renderedDrawer?.playbooks.length ?? 0)
      : activeDrawerKind === "local"
        ? (renderedDrawer?.localEntries.length ?? 0)
        : 0;

  useLayoutEffect(() => {
    if (!activeDrawerKind || activeHighlightIdx < 0 || activeHighlightIdx >= activeItemCount) {
      prevHighlightDrawerKindRef.current = activeDrawerKind;
      setHighlight((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const el = rowRefs.current[activeHighlightIdx];
    if (!el) return;
    const sameDrawer = prevHighlightDrawerKindRef.current === activeDrawerKind;
    prevHighlightDrawerKindRef.current = activeDrawerKind;
    const nextTop = el.offsetTop;
    const nextHeight = el.offsetHeight;
    setHighlight((prev) => {
      const nextAnimate = sameDrawer && prev.visible;
      if (
        prev.visible
        && prev.top === nextTop
        && prev.height === nextHeight
        && prev.animate === nextAnimate
      ) {
        return prev;
      }
      return {
        top: nextTop,
        height: nextHeight,
        visible: true,
        animate: nextAnimate,
      };
    });
    if (keyboardNavRef.current) {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [activeDrawerKind, activeHighlightIdx, activeItemCount, renderedDrawer?.mentions, renderedDrawer?.playbooks, renderedDrawer?.localEntries]);

  const handleRowPointerMove = useCallback(
    (event: MouseEvent<HTMLElement>, idx: number, kind: DrawerKind) => {
      const prev = lastPointerRef.current;
      if (!prev) {
        lastPointerRef.current = { x: event.clientX, y: event.clientY };
        return;
      }
      if (Math.abs(event.clientX - prev.x) < 2 && Math.abs(event.clientY - prev.y) < 2) {
        return;
      }
      lastPointerRef.current = { x: event.clientX, y: event.clientY };
      keyboardNavRef.current = false;
      if (kind === "partners") {
        setMentionIdx((current) => (current === idx ? current : idx));
      } else if (kind === "playbooks") {
        setPlaybookIdx((current) => (current === idx ? current : idx));
      } else {
        selectedLocalIdRef.current = renderedDrawer?.localEntries[idx]?.id ?? null;
        setLocalIdx((current) => (current === idx ? current : idx));
      }
    },
    [renderedDrawer?.localEntries],
  );

  const openDesk = useCallback(async (target: Record<string, unknown> = {}) => {
    try {
      await invoke("agent_workspace_open", { target });
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法打开指挥台。", "Unable to open Workspace.") });
    }
  }, [tr]);

  const dismiss = useCallback(() => {
    maybeMarkViewedOnHide(false);
    setPreviewAttachmentId(null);
    if (voiceRef.current.listening) {
      voiceRef.current.stop();
    }
    void invoke("dismiss_launcher").catch(() => {});
  }, [maybeMarkViewedOnHide]);

  const handleOpenInstantTool = useCallback(async () => {
    if (!instantLocalResult) return;
    const { item, rawText } = instantLocalResult;
    try {
      if (item.kind === "json" && jsonTriggerTool) {
        await openPinnedToolWindow({
          toolId: jsonTriggerTool.id,
          title: jsonTriggerTool.title,
          initialInput: { text: rawText || item.copyText || "" },
        });
        setText("");
        dismiss();
      } else if (item.kind === "url" && qrGenTriggerTool) {
        await openPinnedToolWindow({
          toolId: qrGenTriggerTool.id,
          title: qrGenTriggerTool.title,
          initialInput: { mode: "generate", text: rawText.trim() },
        });
        setText("");
        dismiss();
      }
    } catch {
      setFeedback({ tone: "error", text: tr("无法打开小工具窗口。", "Unable to open micro-tool window.") });
    }
  }, [dismiss, instantLocalResult, jsonTriggerTool, qrGenTriggerTool, tr]);

  const launchToolInCenter = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      if (toolSupportsA2UIPanel(tool)) {
        await openPinnedToolWindow({
          toolId: tool.id,
          title: tool.title,
        });
        dismiss();
        return;
      }
      await openDesk({ toolId: tool.id });
      dismiss();
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法打开小工具。", "Unable to open micro-tool.") });
    }
  }, [dismiss, openDesk, tr]);

  const popOutToolWindow = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      if (!toolSupportsA2UIPanel(tool)) {
        await launchToolInCenter(tool);
        return;
      }
      await openPinnedToolWindow({
        toolId: tool.id,
        title: tool.title,
      });
      dismiss();
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法打开独立工具窗口。", "Unable to open standalone tool window.") });
    }
  }, [dismiss, launchToolInCenter, tr]);

  const collapseConversation = useCallback((markRead = true) => {
    if (markRead && activeMatterId && !isChatRunning) {
      void invoke("agent_workspace_rpc", {
        method: "matter_mark_viewed",
        args: { taskId: activeMatterId },
      }).catch(() => {});
    } else if (markRead && activeChannelId && !isChatRunning) {
      markChannelViewed(activeChannelId, viewedWatermark ?? Date.now());
    }
    setConversationDismissed(true);
    setConversationOpenedExplicitly(false);
    setRevealedChannelId(null);
    setActiveMatterId(null);
    setActiveMatterChannelId(null);
    setActiveMatterXray(null);
    setLiveMatterDeltas({});
    setLatestMatterDelta(null);
    setPinnedRunIds(new Set());
    setOptimisticTurn(null);
    setSelectedAgentId(undefined);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  }, [activeChannelId, activeMatterId, isChatRunning, markChannelViewed, viewedWatermark]);

  const pickMention = (opt: MentionOption) => {
    if (trailingMention) {
      const cleaned = `${text.slice(0, trailingMention.start)}${text.slice(trailingMention.end)}`.trim();
      setText(cleaned ? `${cleaned} ` : "");
    }
    setManualPickerOpen(false);
    if (activeMatterId && activeMatterXray?.matter.ownerAgentId && activeMatterXray.matter.ownerAgentId !== opt.agentId) {
      setActiveMatterId(null);
      setActiveMatterChannelId(null);
      setActiveMatterXray(null);
      setLiveMatterDeltas({});
      setLatestMatterDelta(null);
      setOptimisticTurn(null);
    }
    setSelectedAgentId(opt.agentId);
    setConversationDismissed(false);
    if (opt.unread) {
      setConversationOpenedExplicitly(true);
    }
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  const resolveRecipient = (rawText: string) => {
    let body = rawText.trim();
    let targetAgent: AgentProfile | null = activeAgent;

    const leading = body.match(/^@([^\s@,，。！？!?:：;；()（）[\]【】]+)(?:\s+([\s\S]*))?$/u);
    if (leading && overview) {
      const token = leading[1];
      const matchedAgent = resolveMentionToken(activeAgents, token);
      if (matchedAgent) {
        targetAgent = matchedAgent;
        body = (leading[2] ?? "").trim();
      }
    }
    if (!targetAgent) {
      targetAgent = defaultAgent;
    }
    return { body, agent: targetAgent };
  };

  const sendToPartner = useCallback(async (opts: {
    body: string;
    agent?: AgentProfile | null;
    projectId?: string;
    forceOpenDesk?: boolean;
  }) => {
    if (draftOrgChanged) {
      setFeedback({ tone: "error", text: tr("工作区已切换，请返回原工作区或清空草稿。", "Workspace changed. Return to the original workspace or clear the draft.") });
      return;
    }
    const targetAgent = opts.agent ?? activeAgent ?? defaultAgent;
    if (!targetAgent) {
      await openDesk({ section: "tasks" });
      return;
    }
    const textBody = opts.body.trim();
    if (!textBody && attachments.length === 0) return;

    setBusy(true);
    setFeedback(null);
    setManualPickerOpen(false);
    try {
      const sendAttachments = attachments.map((att) => (
        att.contextId && att.nativeId
          ? { contextId: att.contextId, id: att.nativeId }
          : { name: att.name, mime: att.mime, base64: att.base64 ?? "" }
      ));
      const firstAttachmentName = attachments[0]?.name;
      const requestId = crypto.randomUUID();
      const sentAt = Date.now();
      const effectiveText = textBody || tr("请帮我看一下附带的内容。", "Please review the attached content.");
      const activeOrgId = overviewRef.current?.activeOrgId ?? undefined;
      const currentMatterId = activeMatterIdRef.current;
      const currentMatterOwner = activeMatterXrayRef.current?.matter.ownerAgentId;
      const canContinueActiveMatter = Boolean(
        currentMatterId
        && !opts.projectId
        && (!currentMatterOwner || currentMatterOwner === targetAgent.id),
      );

      setPendingPlaybookVars(null);
      setPreviewAttachmentId(null);
      setReferencesOpen(false);
      setText("");
      setAttachments([]);

      if (opts.forceOpenDesk) {
        if (canContinueActiveMatter && currentMatterId) {
          await invoke<MatterXray>("agent_workspace_rpc", {
            method: "matter_instruct",
            args: {
              taskId: currentMatterId,
              instruction: effectiveText,
              deliveryMode: "queue",
              ...(launcherRuntimeOverride?.runtimeProviderId ? { runtimeProviderId: launcherRuntimeOverride.runtimeProviderId } : {}),
              ...(launcherRuntimeOverride?.runtimeModel ? { runtimeModel: launcherRuntimeOverride.runtimeModel } : {}),
              ...(launcherRuntimeOverride?.reasoningEffort ? { reasoningEffort: launcherRuntimeOverride.reasoningEffort } : {}),
              ...(sendAttachments.length > 0 ? { attachments: sendAttachments } : {}),
            },
          });
          await openDesk({ section: "tasks", taskId: currentMatterId });
          return;
        }
        const created = await invoke<MatterSummary>("agent_workspace_rpc", {
          method: "matter_create",
          args: {
            ...(activeOrgId ? { orgId: activeOrgId } : {}),
            ...(opts.projectId ? { projectId: opts.projectId } : {}),
            requestId,
            title: deriveLauncherTaskTitle(effectiveText, firstAttachmentName),
            autoTitle: true,
            text: effectiveText,
            ownerAgentId: targetAgent.id,
            ...(launcherRuntimeOverride?.runtimeProviderId ? { runtimeProviderId: launcherRuntimeOverride.runtimeProviderId } : {}),
            ...(launcherRuntimeOverride?.runtimeModel ? { runtimeModel: launcherRuntimeOverride.runtimeModel } : {}),
            ...(launcherRuntimeOverride?.reasoningEffort ? { reasoningEffort: launcherRuntimeOverride.reasoningEffort } : {}),
            ...(sendAttachments.length > 0 ? { attachments: sendAttachments } : {}),
          },
        });
        await openDesk({ section: "tasks", ...(created?.task?.id ? { taskId: created.task.id } : {}) });
        return;
      }

      setSelectedAgentId(targetAgent.id === defaultAgent?.id ? undefined : targetAgent.id);
      setConversationDismissed(false);
      setConversationOpenedExplicitly(true);
      setCopiedRunId(null);
      setLatestMatterDelta(null);

      if (canContinueActiveMatter && currentMatterId) {
        setOptimisticTurn({
          requestId,
          taskId: currentMatterId,
          channelId: activeMatterChannelIdRef.current ?? undefined,
          agentId: targetAgent.id,
          userText: effectiveText,
          createdAt: sentAt,
        });
        const updatedXray = await invoke<MatterXray>("agent_workspace_rpc", {
          method: "matter_instruct",
          args: {
            taskId: currentMatterId,
            instruction: effectiveText,
            deliveryMode: "queue",
            ...(launcherRuntimeOverride?.runtimeProviderId ? { runtimeProviderId: launcherRuntimeOverride.runtimeProviderId } : {}),
            ...(launcherRuntimeOverride?.runtimeModel ? { runtimeModel: launcherRuntimeOverride.runtimeModel } : {}),
            ...(launcherRuntimeOverride?.reasoningEffort ? { reasoningEffort: launcherRuntimeOverride.reasoningEffort } : {}),
            ...(sendAttachments.length > 0 ? { attachments: sendAttachments } : {}),
          },
        });
        if (updatedXray?.matter?.task?.id === currentMatterId) {
          if (updatedXray.matter.task.channelId) {
            setActiveMatterChannelId(updatedXray.matter.task.channelId);
          }
          setActiveMatterXray((prev) => (prev ? reconcileValue(prev, updatedXray) : updatedXray));
          setOptimisticTurn(null);
        }
        void refreshOverview();
        return;
      }

      setActiveMatterId(null);
      setActiveMatterChannelId(null);
      setActiveMatterXray(null);
      setLiveMatterDeltas({});
      setOptimisticTurn({
        requestId,
        agentId: targetAgent.id,
        userText: effectiveText,
        createdAt: sentAt,
      });

      const created = await invoke<MatterSummary>("agent_workspace_rpc", {
        method: "matter_create",
        args: {
          ...(activeOrgId ? { orgId: activeOrgId } : {}),
          ...(opts.projectId ? { projectId: opts.projectId } : {}),
          requestId,
          title: deriveLauncherTaskTitle(effectiveText, firstAttachmentName),
          autoTitle: true,
          text: effectiveText,
          ownerAgentId: targetAgent.id,
          ...(launcherRuntimeOverride?.runtimeProviderId ? { runtimeProviderId: launcherRuntimeOverride.runtimeProviderId } : {}),
          ...(launcherRuntimeOverride?.runtimeModel ? { runtimeModel: launcherRuntimeOverride.runtimeModel } : {}),
          ...(launcherRuntimeOverride?.reasoningEffort ? { reasoningEffort: launcherRuntimeOverride.reasoningEffort } : {}),
          ...(sendAttachments.length > 0 ? { attachments: sendAttachments } : {}),
        },
      });
      if (created?.task?.id) {
        const createdTaskId = created.task.id;
        const createdChannelId = created.task.channelId ?? null;
        activeMatterIdRef.current = createdTaskId;
        activeMatterChannelIdRef.current = createdChannelId;
        setActiveMatterId(createdTaskId);
        setActiveMatterChannelId(createdChannelId);
        setOptimisticTurn((prev) => (prev
          ? { ...prev, taskId: createdTaskId, ...(createdChannelId ? { channelId: createdChannelId } : {}) }
          : null));
        void loadMatterXray(createdTaskId);
      }
      void refreshOverview();
    } catch (failure) {
      const message = failure instanceof Error
        ? failure.message
        : typeof failure === "string"
          ? failure
          : tr("发送失败，请检查伙伴绑定的执行引擎状态后重试。", "Send failed. Please check the partner's runtime and retry.");
      setOptimisticTurn((prev) => (prev ? { ...prev, error: message } : null));
      setFeedback({ tone: "error", text: message });
    } finally {
      setBusy(false);
    }
  }, [activeAgent, attachments, defaultAgent, draftOrgChanged, launcherRuntimeOverride, loadMatterXray, openDesk, refreshOverview, tr]);

  const dispatchTaskPlaybook = useCallback(async (opts: {
    body: string;
    shortcut?: QuickAction;
    agentId?: string;
    forceOpenDesk: boolean;
  }) => {
    if (draftOrgChanged) {
      setFeedback({ tone: "error", text: tr("工作区已切换，请返回原工作区或清空草稿。", "Workspace changed. Return to the original workspace or clear the draft.") });
      return;
    }
    setBusy(true);
    setFeedback(null);
    setManualPickerOpen(false);
    try {
      const rpcAttachments = attachments.map((att) => (
        att.contextId && att.nativeId
          ? { contextId: att.contextId, id: att.nativeId }
          : { name: att.name, mime: att.mime, base64: att.base64 ?? "" }
      ));
      const route = resolveTaskDestination({
        orgId: overview?.activeOrgId,
        projects: overview?.projects ?? [],
        matters: overview?.matters,
        agents: activeAgents,
        matchedProjectId: activeDesktopProjectId,
        selection: {},
        shortcut: opts.shortcut,
        selectedAgentId: opts.agentId,
        defaultAgentId: defaultAgent?.id,
      });
      const rpc = taskDispatchRequest(route, {
        orgId: overview?.activeOrgId,
        title: opts.body.slice(0, 48) || (attachments[0] ? tr("处理：{name}", "Process: {name}", { name: attachments[0].name }) : tr("快捷任务", "Quick Task")),
        text: opts.body || tr("请处理附带的文件或图片内容并交付结论。", "Please process the attached files or images and deliver the results."),
        attachments: rpcAttachments,
      });
      const created = await invoke<{ task?: { id: string }; ownerAgentId?: string }>("agent_workspace_rpc", rpc);
      const taskId = route.matter?.task.id ?? created.task?.id;
      setPendingPlaybookVars(null);
      setText("");
      setAttachments([]);
      if (opts.forceOpenDesk) {
        await openDesk({ section: "tasks", taskId });
        return;
      }
      const assignedName = route.agent?.name ?? overview?.agents.find((a) => a.id === created.ownerAgentId)?.name ?? defaultAgent?.name ?? tr("伙伴", "Partner");
      setFeedback({
        tone: "ok",
        text: tr("已交由「{name}」作为后台任务推进", 'Started background task with "{name}"', { name: assignedName }),
      });
      window.setTimeout(() => {
        if (!hasDraftRef.current) dismiss();
      }, 650);
    } catch (failure) {
      setFeedback({ tone: "error", text: failure instanceof Error ? failure.message : typeof failure === "string" ? failure : tr("派发失败，请重试。", "Dispatch failed. Please try again.") });
    } finally {
      setBusy(false);
    }
  }, [activeAgents, activeChannelId, activeDesktopProjectId, attachments, defaultAgent, dismiss, draftOrgChanged, openDesk, overview, tr]);

  const triggerAttachmentChip = useCallback(async (chip: QuickChipSpec) => {
    if (busy || attachments.length === 0) return;
    if (chip.kind === "material") {
      setPreviewAttachmentId(null);
      setMaterialPicker({ toolId: chip.actionId });
      return;
    }
    if (chip.kind === "tool_qr_decode") {
      const firstImg = attachments.find((a) => a.isImage && a.base64);
      if (!firstImg?.base64 || !qrDecodeTriggerTool) return;
      try {
        await openPinnedToolWindow({
          toolId: qrDecodeTriggerTool.id,
          title: qrDecodeTriggerTool.title,
          initialInput: {
            mode: "decode",
            imageBase64: firstImg.base64,
            imageMime: firstImg.mime || "image/png",
            imageName: firstImg.name || tr("截图.png", "screenshot.png"),
          },
        });
        setText("");
        setAttachments([]);
        dismiss();
      } catch {
        setFeedback({ tone: "error", text: tr("无法打开二维码识别窗口。", "Unable to open QR scanner window.") });
      }
      return;
    }
    const chipPrompts: Record<string, string> = {
      ocr_image: tr("请提取附带图片中的所有文字，保持清晰排版。", "Extract all text from the attached image cleanly."),
      translate_image: tr("请识别并翻译附带图片中的文字为自然流畅的中文。", "Extract and translate the text in the attached image."),
      explain_image: tr("请简要解释这张界面或图片的内容与关键信息。", "Briefly explain what this screen or image shows and its key points."),
      summarize_file: tr("请提炼附带文件的核心内容、关键数据与行动要点。", "Summarize the attached file's key points and actionable takeaways."),
      explain_error: tr("请分析附带内容中的问题原因并给出解决建议。", "Explain the issue in the attached content and suggest how to fix it."),
    };
    const basePrompt = chipPrompts[chip.actionId] ?? chip.label;
    const extra = text.trim();
    const combined = extra ? `${extra}\n\n${basePrompt}` : basePrompt;
    await sendToPartner({ body: combined });
  }, [attachments, busy, dismiss, qrDecodeTriggerTool, sendToPartner, text, tr]);

  const dispatchPlaybook = (playbook: QuickAction, body: string, forceOpenDesk: boolean) => {
    const chosenAgent = activeAgent ?? defaultAgent;
    if (playbook.defaultMode === "task") {
      void dispatchTaskPlaybook({
        body,
        shortcut: playbook,
        agentId: chosenAgent?.id,
        forceOpenDesk,
      });
      return;
    }
    void sendToPartner({
      body,
      agent: chosenAgent,
      projectId: !playbook.isBuiltin ? playbook.projectId : undefined,
      forceOpenDesk,
    });
  };

  const executePlaybook = (playbook: QuickAction, trailingBody = "", forceOpenDesk = false) => {
    const template = playbook.promptTemplate ?? "";
    const vars = extractPlaybookVariables(template);
    const trimmed = trailingBody.trim();
    if (vars.length > 1 || (vars.length === 1 && !trimmed)) {
      setPendingPlaybookVars({ playbook, vars, values: {}, trailingBody: trimmed, forceOpenDesk });
      return;
    }
    const rendered = applyPlaybookVariables(
      template,
      vars.length === 1 ? { [vars[0]!]: trimmed } : {},
      vars.length === 1 ? "" : trimmed,
    );
    dispatchPlaybook(playbook, rendered, forceOpenDesk);
  };

  const handleContinueInDesk = useCallback(async () => {
    if (activeMatterId) {
      if (!isChatRunning) {
        void invoke("agent_workspace_rpc", {
          method: "matter_mark_viewed",
          args: { taskId: activeMatterId },
        }).catch(() => {});
      }
      await openDesk({
        section: "tasks",
        taskId: activeMatterId,
      });
      return;
    }
    if (activeChannelId && !isChatRunning) {
      markChannelViewed(activeChannelId, viewedWatermark ?? Date.now());
    }
    if (conversationOpen && activeChannelId?.startsWith("ext:")) {
      await openDesk({
        section: "chat",
        channelId: activeChannelId,
        ...(activeAgent ? { agentId: activeAgent.id } : {}),
      });
      return;
    }
    await openDesk({
      section: "tasks",
    });
  }, [activeAgent, activeChannelId, activeMatterId, conversationOpen, isChatRunning, markChannelViewed, openDesk, viewedWatermark]);

  const handleStopTurn = useCallback(async () => {
    if (activeMatterId) {
      try {
        await invoke("agent_workspace_rpc", {
          method: "matter_stop_turn",
          args: { taskId: activeMatterId },
        });
        void loadMatterXray(activeMatterId);
        void refreshOverview();
      } catch {
        setFeedback({ tone: "error", text: tr("无法停止当前任务。", "Unable to stop current task.") });
      }
      return;
    }
    const stopRunId = runningTurn?.runId ?? activeChannelLiveRun?.id;
    if (!stopRunId) return;
    try {
      await invoke("agent_stop", { runId: stopRunId });
      if (activeChannelId) {
        void loadChannelSnapshot(activeChannelId);
      }
      void refreshOverview();
    } catch {
      setFeedback({ tone: "error", text: tr("无法停止当前回复。", "Unable to stop current reply.") });
    }
  }, [activeChannelId, activeChannelLiveRun?.id, activeMatterId, loadChannelSnapshot, loadMatterXray, refreshOverview, runningTurn?.runId, tr]);

  const handleDispatchTurnAsTask = useCallback(async () => {
    if (!latestTurn || isChatRunning || busy) return;
    if (activeChannelId) {
      markChannelViewed(activeChannelId, viewedWatermark ?? Date.now());
    }
    const userPrompt = latestTurn.userMessage?.text?.trim();
    const replyText = latestTurn.assistantMessage?.text?.trim();
    const parts = [
      userPrompt ? `${tr("原始需求：", "Original request: ")}${userPrompt}` : "",
      replyText ? `${tr("【伙伴对话上下文】", "[Partner Chat Context]")}\n${replyText}` : "",
      tr("请基于以上对话作为正式后台任务推进并交付完整结果。", "Please continue this as a formal background task and deliver the complete result."),
    ].filter(Boolean);
    await dispatchTaskPlaybook({
      body: parts.join("\n\n"),
      agentId: activeAgent?.id,
      forceOpenDesk: false,
    });
  }, [activeAgent?.id, activeChannelId, busy, dispatchTaskPlaybook, isChatRunning, latestTurn, markChannelViewed, tr, viewedWatermark]);

  const handleOpenChatLink = useCallback((href: string) => {
    if (activeChannelId && !isChatRunning) {
      markChannelViewed(activeChannelId, viewedWatermark ?? Date.now());
    }
    const target = parseKeylineDeepLinkTarget(href);
    if (target) {
      void openDesk(target);
      return;
    }
    void invoke("agent_open_link", { url: href }).catch(() => {});
  }, [activeChannelId, isChatRunning, markChannelViewed, openDesk, viewedWatermark]);

  const dispatch = async (forceOpenDesk = false) => {
    if (busy || materialPicker || reviewing) return;
    if (pendingPlaybookVars) {
      handlePlaybookVarsSubmit();
      return;
    }
    // Check if user typed `/slug arg` directly and pressed Enter
    if (slashMatch) {
      const exact = shortcutToRun;
      if (exact && (slashMatch.trailing || playbooksDrawerOpen)) {
        executePlaybook(exact, slashMatch.trailing, forceOpenDesk);
        return;
      }
    }
    const { body, agent } = resolveRecipient(text);
    if (!body && attachments.length === 0) {
      await handleContinueInDesk();
      return;
    }
    await sendToPartner({
      body,
      agent,
      forceOpenDesk,
    });
  };

  const handleCycleOrganization = async () => {
    if (hasDraft && !draftOrgChanged) {
      setFeedback({ tone: "error", text: tr("请先发送或清空当前草稿，再切换工作区。", "Send or clear the draft before switching workspaces.") });
      return;
    }
    const orgs = overview?.organizations ?? [];
    if (orgs.length < 2) return;
    const currentIdx = orgs.findIndex((o) => o.id === overview?.activeOrgId);
    const nextOrg = orgs[(currentIdx + 1) % orgs.length];
    if (!nextOrg) return;
    try {
      await invoke("agent_workspace_rpc", {
        method: "organization_set_active",
        args: { orgId: nextOrg.id },
      });
      setSelectedAgentId(undefined);
      setActiveMatterId(null);
      setActiveMatterChannelId(null);
      setActiveMatterXray(null);
      setLiveMatterDeltas({});
      setLatestMatterDelta(null);
      setChannelSnapshot(null);
      setRevealedChannelId(null);
      setConversationDismissed(false);
      setConversationOpenedExplicitly(false);
      setPinnedRunIds(new Set());
      setOptimisticTurn(null);
      setFeedback({ tone: "ok", text: tr("已切换到「{name}」", "Switched to {name}", { name: nextOrg.name }) });
      await refreshOverview();
    } catch {
      // ignore
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const domFiles = getClipboardFiles(event.clipboardData);
    const attachDomFiles = (files: File[]) => {
      if (files.some((file) => !file.size)) {
        setFeedback({ tone: "error", text: tr("不能添加空文件。", "Cannot add empty files.") });
        return;
      }
      if (materialPicker) return;
      if (attachments.length + files.length > MAX_ATTACHMENTS) {
        setFeedback({ tone: "error", text: tr("最多添加 {n} 个附件，请移除部分文件。", "Remove a file first. Limit: {n}.", { n: MAX_ATTACHMENTS }) });
        return;
      }
      void Promise.all(files.map((file) => fileToAttachment(file, "paste"))).then((loaded) => {
        appendAttachments(attachments, loaded);
      }).catch(() => {
        setFeedback({ tone: "error", text: tr("无法读取粘贴的文件。", "Unable to read the pasted file.") });
      });
    };

    if (!isTauri()) {
      if (!domFiles.length) return;
      event.preventDefault();
      attachDomFiles(domFiles);
      return;
    }

    event.preventDefault();
    const targetEl = event.currentTarget;
    const plainText = event.clipboardData.getData("text/plain");
    const originals = attachments;
    const remaining = Math.max(0, MAX_ATTACHMENTS - originals.length);
    void resolvePastedContent({
      isTauri: true,
      limit: remaining,
      domFiles,
      plainText,
      readNativeClipboardFiles: (limit) =>
        invoke<ClipboardFilesResult>("agent_read_clipboard_files", { limit }),
    }).then((outcome) => {
      if (outcome.kind === "native_files") {
        if (materialPicker) return;
        appendAttachments(originals, outcome.files.map((item) => ({ ...droppedToAttachment(item), source: "paste" as const })));
      } else if (outcome.kind === "error") {
        setFeedback({ tone: "error", text: outcome.message });
      } else if (outcome.kind === "dom_files") {
        attachDomFiles(outcome.files);
      } else if (outcome.kind === "text") {
        insertPlainTextIntoEditable(targetEl, outcome.text, (nextText) => {
          setText(nextText);
        });
      }
    });
  };

  const handleHtmlDragOver = (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    setDragActive(true);
  };

  const handleHtmlDragLeave = (event: DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragActive(false);
  };

  const handleHtmlDrop = (event: DragEvent<HTMLElement>) => {
    if (isTauri()) return; // Tauri native onDragDropEvent handles OS file paths cleanly
    event.preventDefault();
    setDragActive(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length || materialPicker) return;
    if (files.length + attachments.length > MAX_ATTACHMENTS) {
      setPreviewAttachmentId(null);
      setMaterialPicker({ pending: files.map(file => ({ id: crypto.randomUUID(), name: file.name, file })) });
      return;
    }
    void Promise.all(files.map((f) => fileToAttachment(f, "drop")))
      .then((loaded) => {
        appendAttachments(attachments, loaded);
      })
      .catch(() => {
        setFeedback({ tone: "error", text: tr("无法读取拖入的文件。", "Unable to read the dropped file.") });
      });
  };

  const handlePlaybookVarsSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!pendingPlaybookVars || busy || launcherIme.isComposing()) return;
    if (missingVars.length) {
      variableInputs.current[pendingPlaybookVars.vars.indexOf(missingVars[0]!)]?.focus();
      return;
    }
    const { playbook, values, trailingBody } = pendingPlaybookVars;
    const rendered = applyPlaybookVariables(playbook.promptTemplate ?? "", values, trailingBody);
    if (!rendered.trim()) return;
    dispatchPlaybook(playbook, rendered, pendingPlaybookVars.forceOpenDesk);
  };

  const executeLocalEntry = async (entry: LocalDrawerEntry, mod: boolean) => {
    if (busy) return;
    if (entry.kind === "app") {
      try {
        await invoke("launch_app", { id: entry.app.id });
        setText("");
        setLocalFiles([]);
      } catch (failure) {
        setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法启动该应用。", "Unable to launch this app.") });
      }
      return;
    }
    if (entry.kind === "file") {
      try {
        await invoke("launcher_open_path", { path: entry.file.path, reveal: mod });
        setText("");
        setLocalFiles([]);
      } catch (failure) {
        setFeedback({
          tone: "error",
          text: typeof failure === "string"
            ? failure
            : (mod
                ? (mac
                    ? tr("无法在访达中定位该路径。", "Unable to reveal this path in Finder.")
                    : tr("无法在资源管理器中定位该路径。", "Unable to reveal this path in File Explorer."))
                : tr("无法打开该本地文件。", "Unable to open this local file.")),
        });
      }
      return;
    }
    if (entry.kind === "system") {
      if (entry.action.id === "open_desk") {
        setText("");
        setLocalFiles([]);
        await openDesk({ section: "tasks" });
        return;
      }
      if (entry.action.id === "open_preferences") {
        setText("");
        setLocalFiles([]);
        await openDesk({ section: "settings" });
        return;
      }
      try {
        await invoke("launcher_run_system_action", { actionId: entry.action.id });
        setText("");
        setLocalFiles([]);
      } catch (failure) {
        setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法执行该系统动作。", "Unable to run this system action.") });
      }
      return;
    }
    if (entry.kind === "tool") {
      if (mod && toolSupportsA2UIPanel(entry.tool)) {
        await popOutToolWindow(entry.tool);
      } else {
        await launchToolInCenter(entry.tool);
      }
      return;
    }
    await dispatch(mod);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (materialPicker) {
      if (event.key === "Escape") { event.preventDefault(); closeMaterialPicker(); }
      return;
    }
    if (event.target instanceof HTMLSelectElement) return;
    if (!shouldHandleLauncherKey(event, launcherIme, windows, event.target === inputRef.current)) return;
    const mod = mac ? event.metaKey : event.ctrlKey;

    if (event.key === "Escape") {
      event.preventDefault();
      if (previewAttachment) {
        setPreviewAttachmentId(null);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        return;
      }
      if (pendingPlaybookVars) {
        setPendingPlaybookVars(null);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        return;
      }
      if (manualPickerOpen) {
        setManualPickerOpen(false);
        return;
      }
      if (referencesOpen) {
        setReferencesOpen(false);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        return;
      }
      if (conversationOpen) {
        if (isChatRunning) {
          // Keep the partner turn running in the background while hiding Launcher.
          dismiss();
        } else {
          collapseConversation(true);
        }
        return;
      }
      dismiss();
      return;
    }

    if (pendingPlaybookVars) return;
    if (previewAttachment && (event.target as HTMLElement | null)?.closest?.(".dispatch-attach-preview")) return;

    // ⌘1~4 triggers zero-typing attachment quick chips when visible
    if (mod && attachmentChips.length > 0 && ["1", "2", "3", "4"].includes(event.key)) {
      const idx = Number(event.key) - 1;
      const chip = attachmentChips[idx];
      if (chip) {
        event.preventDefault();
        void triggerAttachmentChip(chip);
        return;
      }
    }

    if (mod && event.key === ",") {
      event.preventDefault();
      void openDesk({ section: "settings" });
      return;
    }
    if (
      mod
      && event.key.toLowerCase() === "c"
      && conversationOpen
      && !isChatRunning
      && latestAssistantText
      && !text
      && !window.getSelection()?.toString()
    ) {
      event.preventDefault();
      if (activeChannelId) markChannelViewed(activeChannelId, viewedWatermark ?? Date.now());
      void invoke("copy_text", { text: latestAssistantText })
        .then(() => setCopiedRunId(latestTurn?.runId ?? "latest"))
        .catch(() => {});
      return;
    }
    if (pickerOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setMentionIdx((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setMentionIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const opt = mentionOptions[mentionIdx];
        if (opt) pickMention(opt);
        return;
      }
    }
    if (playbooksDrawerOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setPlaybookIdx((i) => (i + 1) % playbookMatches.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setPlaybookIdx((i) => (i - 1 + playbookMatches.length) % playbookMatches.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = playbookMatches[playbookIdx];
        if (chosen) executePlaybook(chosen, slashMatch?.trailing ?? "", mod);
        return;
      }
    }
    if (localDrawerOpen) {
      const total = localDrawerEntries.length;
      const fallbackIdx = localDrawerEntries.findIndex((entry) => entry.kind === "ai_fallback");
      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setLocalIdx((i) => {
          const next = i + 1 >= total ? 0 : i + 1;
          selectedLocalIdRef.current = localDrawerEntries[next]?.id ?? null;
          return next;
        });
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setLocalIdx((i) => {
          const next = i <= 0 ? (rankedLocal.strongPrimaryMatch ? total - 1 : -1) : i - 1;
          selectedLocalIdRef.current = next >= 0 ? (localDrawerEntries[next]?.id ?? null) : null;
          return next;
        });
        return;
      }
      if (event.key === "Tab") {
        if (localIdx >= 0 && localDrawerEntries[localIdx]?.kind !== "ai_fallback") {
          event.preventDefault();
          keyboardNavRef.current = true;
          const next = fallbackIdx >= 0 ? fallbackIdx : -1;
          selectedLocalIdRef.current = next >= 0 ? (localDrawerEntries[next]?.id ?? null) : null;
          setLocalIdx(next);
          return;
        }
      }
      if (event.key === "Enter" && !event.repeat && localIdx >= 0) {
        const chosen = localDrawerEntries[localIdx];
        if (chosen) {
          event.preventDefault();
          if (voice.listening) voice.stop();
          void executeLocalEntry(chosen, mod);
          return;
        }
      }
    }
    if (event.key === "Backspace" && !text && attachments.length > 0) {
      event.preventDefault();
      setAttachments((prev) => prev.slice(0, -1));
      return;
    }
    if (event.key === "Backspace" && !text && isCustomPartnerSelected) {
      event.preventDefault();
      setSelectedAgentId(undefined);
      return;
    }
    if (event.key === "Enter" && !event.repeat) {
      event.preventDefault();
      if (voice.listening) voice.stop();
      void dispatch(mod);
    }
  };

  const activeLocalEntry = renderedDrawer?.kind === "local" && localIdx >= 0
    ? renderedDrawer.localEntries[localIdx] ?? null
    : null;
  const partnerLabel = displayAgent?.name ?? tr("伙伴", "Partner");

  const placeholder = conversationOpen
    ? tr("继续和 {name} 对话，或直接交代任务…", "Continue chatting with {name}...", { name: partnerLabel })
    : singleImageAttachment?.source === "screenshot"
      ? tr("问这张截图，或按 Esc 直接粘贴…", "Ask about this screenshot, or press Esc to paste...")
      : attachments.length > 0
        ? tr("发给 {name}，或点击下方快捷处理…", "Send to {name}, or pick a quick action below...", { name: partnerLabel })
        : isCustomPartnerSelected
          ? tr("和 {name} 对话…", "Chat with {name}...", { name: partnerLabel })
          : tr("搜应用、文件，或和 {name} 对话…", "Search apps, files, or chat with {name}...", { name: partnerLabel });

  return (
    <main
      ref={mainRef}
      className="launcher dispatch-bar"
      data-drag-active={dragActive || undefined}
      onKeyDown={handleKeyDown}
      onDragOver={handleHtmlDragOver}
      onDragLeave={handleHtmlDragLeave}
      onDrop={handleHtmlDrop}
    >
      {dragActive && (
        <div className="dispatch-drop-overlay" aria-hidden="true">
          <span>{tr("松手添加到当前指令（支持图片与文件）", "Drop to attach to this prompt (images & files)")}</span>
        </div>
      )}

      {!materialPicker && !pendingPlaybookVars && <div className="dispatch-input-row search-field">
        {isCustomPartnerSelected && displayAgent ? (
          <div key={`chip:${displayAgent.id}`} className="dispatch-target-chip" data-tooltip-reference="">
            <button
              type="button"
              className="dispatch-target-chip-main"
              title={tr("点击切换伙伴", "Click to switch partner")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setManualPickerOpen((v) => !v)}
            >
              <PartnerAvatar agent={displayAgent} size="xs" fallbackLabel={displayAgent.name.slice(0, 1)} />
              <span className="dispatch-target-chip-name">{displayAgent.name}</span>
            </button>
            <Tooltip
              content={defaultAgent
                ? tr("切回默认伙伴「{name}」(Backspace)", "Switch back to default partner {name} (Backspace)", { name: defaultAgent.name })
                : tr("切回默认伙伴 (Backspace)", "Switch back to default partner (Backspace)")}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-target-chip-clear"
                  aria-label={tr("切回默认伙伴", "Switch back to default partner")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setSelectedAgentId(undefined)}
                >
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                    <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
                  </svg>
                </button>
              )}
            />
          </div>
        ) : activeAgents.length > 1 ? (
          <Tooltip
            content={tr("当前对话伙伴「{name}」· 点击切换伙伴，或输入 @", 'Chatting with "{name}" · Click to switch partner, or type @', { name: partnerLabel })}
            placement="down"
            renderAnchor={(props) => (
              <button
                {...props}
                key="avatar-partner"
                type="button"
                className="dispatch-partner-btn"
                data-active={manualPickerOpen || undefined}
                aria-label={tr("切换对话伙伴", "Switch partner")}
                aria-haspopup="listbox"
                aria-expanded={manualPickerOpen}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setManualPickerOpen((v) => !v)}
              >
                <PartnerAvatar
                  agent={displayAgent}
                  size="sm"
                  fallbackLabel={displayAgent?.name?.slice(0, 1) ?? "K"}
                />
              </button>
            )}
          />
        ) : (
          <Tooltip
            content={partnerLabel}
            placement="down"
            renderAnchor={(props) => (
              <span
                {...props}
                key="avatar-partner"
                className="dispatch-partner-btn"
                aria-hidden="true"
              >
                <PartnerAvatar
                  agent={displayAgent}
                  size="sm"
                  fallbackLabel={displayAgent?.name?.slice(0, 1) ?? "K"}
                />
              </span>
            )}
          />
        )}

        <input
          ref={inputRef}
          className="dispatch-input"
          value={text}
          readOnly={busy || !!materialPicker}
          aria-label={tr("搜索应用、文件，或直接和伙伴对话", "Search apps, files, or chat with a partner")}
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onCompositionStart={launcherIme.onCompositionStart}
          onCompositionEnd={launcherIme.onCompositionEnd}
          onBlur={launcherIme.onBlur}
          onPaste={handlePaste}
          onChange={(e) => {
            setText(e.target.value);
            if (manualPickerOpen) setManualPickerOpen(false);
            if (feedback) setFeedback(null);
          }}
        />

        <div className="dispatch-input-actions" data-tooltip-reference="">
          {isEmptyInput && !conversationOpen && (overview?.organizations?.length ?? 0) > 1 && (() => {
            const activeOrg = overview?.organizations?.find((o) => o.id === overview?.activeOrgId) ?? overview?.organizations?.[0];
            return activeOrg ? (
              <button
                type="button"
                className="dispatch-peek-ghost-btn"
                title={tr("当前工作区「{name}」（点击切换）", "Current workspace · {name} (click to switch)", { name: activeOrg.name })}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleCycleOrganization(); }}
              >
                <span>{activeOrg.name}</span>
              </button>
            ) : null;
          })()}
          {isEmptyInput && !conversationOpen && (activeRuns > 0 || pendingApprovals > 0) && (
            <Tooltip
              content={[
                pendingApprovals > 0 ? tr("{count} 项待审批", "{count} pending approval", { count: pendingApprovals }) : "",
                activeRuns > 0 ? tr("{count} 个运行中", "{count} running", { count: activeRuns }) : "",
                tr("点击查看", "Click to view"),
              ].filter(Boolean).join(" · ")}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-live-pill is-compact"
                  data-urgent={pendingApprovals > 0 || undefined}
                  aria-label={pendingApprovals > 0
                    ? tr("{count} 项待审批", "{count} pending approval", { count: pendingApprovals })
                    : tr("{count} 个运行中", "{count} running", { count: activeRuns })}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    void openDesk({ section: pendingApprovals > 0 ? "inbox" : "tasks" });
                  }}
                >
                  <span className="dispatch-live-dot" aria-hidden="true" />
                  <span>{pendingApprovals > 0 ? pendingApprovals : activeRuns}</span>
                </button>
              )}
            />
          )}
          {isTauri() && frontmostCtx && attachments.length < MAX_ATTACHMENTS && !conversationOpen && !pendingPlaybookVars && !materialPicker && (
            <Tooltip
              content={frontmostCtx.appName
                ? tr("引用 {name} 内容或截图", "Reference {name} or capture screenshot", { name: frontmostCtx.appName })
                : tr("引用当前窗口或截图", "Reference window or capture screenshot")}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-icon-btn"
                  data-active={referencesOpen || undefined}
                  aria-label={tr("引用当前窗口或截图", "Reference window or capture screenshot")}
                  aria-expanded={referencesOpen}
                  disabled={busy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setManualPickerOpen(false);
                    setReferencesOpen((v) => !v);
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="2.2" y="2.6" width="11.6" height="8.2" rx="1.9" />
                    <path d="M5.6 13.4h4.8M8 10.8v2.6" />
                  </svg>
                </button>
              )}
            />
          )}
          {voice.supported && <Tooltip content={voice.listening ? tr("点击停止语音输入（Esc 取消还原）", "Click to stop voice input (Esc to cancel)") : tr("语音输入：轻点锁定 · 长按说话", "Voice input: click to lock · hold to speak")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="dispatch-icon-btn"
              data-listening={voice.listening || undefined}
              aria-label={voice.listening ? tr("停止语音输入", "Stop voice input") : tr("开始语音输入", "Start voice input")}
              aria-pressed={voice.listening}
              disabled={busy || Boolean(pendingPlaybookVars) || voice.isTranscribing}
              onMouseDown={(e) => e.preventDefault()}
              {...launcherMicProps}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="5.8" y="2.2" width="4.4" height="7.2" rx="2.2" />
                <path d="M3.5 7.8a4.5 4.5 0 0 0 9 0M8 12.3v1.8M5.8 14.1h4.4" />
              </svg>
            </button>
          )} />}
          {isEmptyInput && !conversationOpen ? (
            <Tooltip
              content={tr("打开指挥台 ({shortcut})", "Open Workspace ({shortcut})", { shortcut: mac ? "⌘↵" : "Ctrl+↵" })}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-icon-btn"
                  aria-label={tr("打开指挥台", "Open Workspace")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { void handleContinueInDesk(); }}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
                    <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
                  </svg>
                </button>
              )}
            />
          ) : (
            <Tooltip
              content={isEmptyInput
                ? tr("回车在指挥台打开对话", "Enter to open conversation in Workspace")
                : tr("回车发给 {name} · {shortcut} 发送并在指挥台打开", "Enter to send to {name} · {shortcut} send & open in Workspace", { name: partnerLabel, shortcut: mac ? "⌘↵" : "Ctrl+↵" })}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-send-btn"
                  data-ready={!isEmptyInput || undefined}
                  disabled={busy || reviewing || !!materialPicker}
                  aria-label={
                    isEmptyInput
                      ? tr("打开指挥台对话", "Open conversation in Workspace")
                      : tr("发送给 {name}", "Send to {name}", { name: partnerLabel })
                  }
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (voice.listening) voice.stop();
                    void dispatch(false);
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 12.5V3.5M4.4 7.1 8 3.5l3.6 3.6" />
                  </svg>
                </button>
              )}
            />
          )}
        </div>
      </div>}

      <DesktopVoiceBar voice={voice} compact />

      {!materialPicker && !pendingPlaybookVars && !conversationOpen && !previewAttachment && !pickerOpen && !playbooksDrawerOpen
        && !isCleanScreenshotMode && !draftOrgChanged && !instantLocalResult && <>
        {referencesOpen && !localDrawerOpen && !reviewing && <DesktopReferences key={referenceSession} launcher context={frontmostCtx} existing={attachments}
          remaining={MAX_ATTACHMENTS - attachments.length} disabled={busy} onResize={setReferenceHeight}
          onDismiss={() => {
            setReferencesOpen(false);
            requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
          }}
          onAttach={async (files, native) => {
            const loaded = await Promise.all(files.map(file => fileToAttachment(file, "drop")));
            appendAttachments(attachments, [...loaded, ...native.map(droppedToAttachment)]);
            setReferencesOpen(false);
            inputRef.current?.focus({ preventScroll: true });
          }} />}
        {overview && !busy && !localDrawerOpen && !slashMatch && !isCustomPartnerSelected
          && (searchHistory || attachments.length > 0 || text.trim().length > 1) && (
          <CapabilitySuggestion
            key={JSON.stringify([referenceSession, overview.activeOrgId, ...attachments.map(a => a.id)])}
            origin="launcher" projectId={matchedDesktopProject?.project.id}
            historyMode={searchHistory ? "search":undefined}
            onHistoryClose={()=>setSearchHistory(false)}
            onReference={async (items,addition)=>{
              const selected=await Promise.all(items.map(async item=>{
                const existing=attachments.find(a=>a.id===item.id);
                if(existing) return existing;
                if(!item.file) throw new Error(tr("无法引用，请重新选择材料。","Select the materials again."));
                return fileToAttachment(item.file,"drop");
              }));
              if (attachmentState.current.attachments!==attachments) throw new Error(tr("材料已变化，请重新选择。","Materials changed. Select again."));
              setAttachments(selected);
              if(addition) setText(current=>[current,addition].filter(Boolean).join("\n\n"));
            }}
            question={text} items={attachments} tools={selectToolsForLauncher(overview.tools ?? [], {
              appId: frontmostCtx?.appId, appName: frontmostCtx?.appName, pageUrl: frontmostCtx?.pageUrl,
            })}
            agents={activeAgents}
            appName={frontmostCtx?.appName} appId={frontmostCtx?.appId} url={frontmostCtx?.pageUrl ?? undefined}
            returnOrgId={overview.activeOrgId ?? undefined}
            onAgent={agent => {
              setSelectedAgentId(agent.id);
              inputRef.current?.focus({ preventScroll: true });
            }}
            onResize={setSuggestionHeight} onVisible={setSuggesting} onReview={setReviewing}
            onMore={materialTools.length > 1 ? () => setMaterialPicker({}) : undefined}
            onClose={() => inputRef.current?.focus({ preventScroll: true })}
          />
        )}
      </>}

      {/* 0-Token Instant Local Result Strip (Math / Timestamp / Color / JSON / Clipboard) */}
      {!materialPicker && instantLocalResult && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "6px 14px",
            borderTop: "1px solid var(--keyline-border, rgba(128,128,128,0.14))",
            background: "rgba(99, 102, 241, 0.06)",
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
            <span
              style={{
                flexShrink: 0,
                padding: "1px 6px",
                borderRadius: 999,
                fontSize: 10.5,
                fontWeight: 600,
                background: "rgba(99, 102, 241, 0.16)",
                color: "var(--keyline-accent, #6366f1)",
              }}
            >
              {instantLocalResult.source === "clipboard"
                ? tr("剪贴板 · {badge}", "Clipboard · {badge}", { badge: instantLocalResult.item.badge })
                : tr("本地直算 · {badge}", "Instant · {badge}", { badge: instantLocalResult.item.badge })}
            </span>
            {instantLocalResult.item.swatch && (
              <span
                aria-hidden="true"
                style={{
                  width: 14,
                  height: 14,
                  borderRadius: 4,
                  flexShrink: 0,
                  background: instantLocalResult.item.swatch,
                  border: "1px solid rgba(128,128,128,0.35)",
                }}
              />
            )}
            <span
              style={{
                fontWeight: 600,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
              title={instantLocalResult.item.title}
            >
              {instantLocalResult.item.title}
            </span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {((instantLocalResult.item.kind === "json" && Boolean(jsonTriggerTool))
              || (instantLocalResult.item.kind === "url" && Boolean(qrGenTriggerTool))) && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleOpenInstantTool(); }}
              >
                {instantLocalResult.item.kind === "json" ? tr("JSON 工具 ↗", "JSON Tool ↗") : tr("生成二维码 ↗", "QR Code ↗")}
              </button>
            )}
            {instantLocalResult.item.copyText && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleCopyInstantResult(); }}
              >
                {instantCopied ? tr("✓ 已复制", "✓ Copied") : (instantLocalResult.item.copyLabel || tr("复制结果", "Copy result"))}
              </button>
            )}
            {instantLocalResult.source === "clipboard" && clipboardPreview && (
              <Tooltip content={tr("忽略此剪贴板预览", "Dismiss clipboard preview")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-shot-rm"
                  aria-label={tr("忽略此剪贴板预览", "Dismiss clipboard preview")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setDismissedClipboardSeq(clipboardPreview.sequence)}
                >
                  ×
                </button>
              )} />
            )}
          </div>
        </div>
      )}

      {/* Matched Desktop Project Quick Actions */}
      {!materialPicker && matchedProjectQuickStrip && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "6px 14px",
            borderTop: "1px solid var(--keyline-border, rgba(128,128,128,0.14))",
            background: "color-mix(in srgb, var(--keyline-surface-control, rgba(128,128,128,0.08)) 68%, transparent)",
            fontSize: 12,
          }}
        >
          <div
            style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 0 }}
            title={tr(
              "当前窗口已自动匹配项目「{name}」（{reason}）",
              'Auto-matched project "{name}" for active window ({reason})',
              { name: matchedProjectQuickStrip.project.name, reason: matchedProjectQuickStrip.reason },
            )}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: matchedProjectQuickStrip.project.color,
                flexShrink: 0,
              }}
              aria-hidden="true"
            />
            <span style={{ fontWeight: 600, color: "var(--keyline-text-primary)" }}>
              {matchedProjectQuickStrip.project.name}
            </span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, overflow: "hidden" }}>
            {matchedProjectQuickStrip.playbookCount > 0 && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setText("/");
                  setPlaybookIdx(0);
                  requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
                }}
              >
                {tr(
                  "/ {count} 条指令",
                  matchedProjectQuickStrip.playbookCount === 1 ? "/ {count} action" : "/ {count} actions",
                  { count: matchedProjectQuickStrip.playbookCount },
                )}
              </button>
            )}
          </div>
        </div>
      )}

      {materialPicker && (
        <ToolMaterialPicker
          items={materialItems}
          tools={materialTools}
          toolId={materialPicker.toolId}
          projectId={matchedDesktopProject?.project.id}
          question={text}
          returnOrgId={overview?.activeOrgId ?? undefined}
          onResize={setMaterialHeight}
          onCancel={closeMaterialPicker}
          onDone={() => { setFeedback(null); closeMaterialPicker(); }}
          note={draftOrgChanged
            ? tr("工作区已切换，请返回原工作区或取消。", "Workspace changed. Return to the original workspace or cancel.")
            : materialPicker.pending && feedback?.tone === "error" ? feedback.text : undefined}
          attach={materialPicker.pending && !draftOrgChanged ? {
            max: MAX_ATTACHMENTS - attachments.length,
            submit: async (selected, signal) => {
              const paths = selected.flatMap(i => i.path ? [i.path] : []);
              const added = paths.length
                ? (await invoke<DroppedFilePayload[]>("read_dropped_files", { paths })).map(droppedToAttachment)
                : await Promise.all(selected.map(i => fileToAttachment(i.file!, "drop")));
              signal.throwIfAborted();
              if (added.length !== selected.length) throw new Error(tr("未能读取所有文件。", "Unable to read all files."));
              setAttachments([...attachments, ...added]);
              setFeedback(null);
            },
          } : undefined}
        />
      )}
      {/* Unified Minimal Screenshot / Attachment Strip */}
      {!materialPicker && !reviewing && attachments.length > 0 && (
        <div className="dispatch-attach-region" data-clean-shot={isCleanScreenshotMode || undefined}>
          {singleImageAttachment ? (
            <div className="dispatch-shot-strip">
              <div
                className="dispatch-shot-pill"
                data-preview-active={previewAttachmentId === singleImageAttachment.id || undefined}
                title={singleImageAttachment.source === "screenshot"
                  ? tr("点击预览截图 · 截图已写入剪贴板 · 按 Backspace 移除", "Click to preview screenshot · Copied to clipboard · Backspace to remove")
                  : tr("点击预览 {name} · 按 Backspace 移除", "Click to preview {name} · Backspace to remove", { name: singleImageAttachment.name })}
              >
                <button
                  type="button"
                  className="dispatch-shot-preview-btn"
                  aria-label={singleImageAttachment.source === "screenshot"
                    ? tr("预览截图", "Preview screenshot")
                    : tr("预览{name}", "Preview {name}", { name: singleImageAttachment.name })}
                  aria-pressed={previewAttachmentId === singleImageAttachment.id}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPreviewAttachmentId((curr) => (curr === singleImageAttachment.id ? null : singleImageAttachment.id));
                  }}
                >
                  <span className="dispatch-shot-thumb">
                    {singleImageAttachment.previewUrl
                      ? <img src={singleImageAttachment.previewUrl} alt="" draggable={false} />
                      : <span>{tr("图", "IMG")}</span>}
                  </span>
                  <span className="dispatch-shot-label">
                    {singleImageAttachment.source === "screenshot" ? tr("截图", "Screenshot") : tr("图片", "Image")}
                  </span>
                </button>
                <Tooltip content={tr("移除图片 (Backspace)", "Remove image (Backspace)")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="dispatch-shot-rm"
                    aria-label={tr("移除图片", "Remove image")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPreviewAttachmentId(null);
                      setAttachments([]);
                      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
                    }}
                  >
                    ×
                  </button>
                )} />
              </div>

              {attachmentChips.length > 0 && (
                <>
                  <span className="dispatch-shot-sep" aria-hidden="true" />
                  <div className="dispatch-zero-chips is-inline" role="toolbar" aria-label={tr("快捷直办", "Quick actions")}>
                    {attachmentChips.map((chip, idx) => (
                      <button
                        key={chip.id}
                        type="button"
                        className="dispatch-zero-chip"
                        disabled={busy}
                        title={`${chip.label} (${mac ? `⌘${idx + 1}` : `Ctrl+${idx + 1}`})`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { void triggerAttachmentChip(chip); }}
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {isCleanScreenshotMode && (
                <span className="dispatch-shot-copied" aria-hidden="true">{tr("已复制", "Copied")}</span>
              )}
            </div>
          ) : (
            <>
              <div className="dispatch-files-strip" role="list" aria-label={tr("已附带文件", "Attached files")}>
                {attachments.map((att) => {
                  const attKind = detectArtifactPreviewKind({ name: att.name, mimeType: att.mime });
                  const isPreviewing = previewAttachmentId === att.id;
                  return (
                    <div
                      key={att.id}
                      className="dispatch-file-chip"
                      data-preview-active={isPreviewing || undefined}
                      role="listitem"
                    >
                      <button
                        type="button"
                        className="dispatch-file-chip-main"
                        title={tr("点击预览 {name}", "Click to preview {name}", { name: att.name })}
                        aria-label={tr("预览 {name}", "Preview {name}", { name: att.name })}
                        aria-pressed={isPreviewing}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setPreviewAttachmentId((curr) => (curr === att.id ? null : att.id));
                        }}
                      >
                        {att.previewUrl ? (
                          <img className="dispatch-file-chip-thumb" src={att.previewUrl} alt="" draggable={false} />
                        ) : (
                          <span className="dispatch-file-chip-glyph" aria-hidden="true">
                            <FileTypeIcon kind={attKind} />
                          </span>
                        )}
                        <span className="dispatch-file-chip-name">{att.name}</span>
                        <span className="dispatch-file-chip-size">{formatBytesCompact(att.size)}</span>
                      </button>
                      <Tooltip content={tr("移除附件", "Remove attachment")} placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="dispatch-file-chip-rm"
                          aria-label={tr("移除 {name}", "Remove {name}", { name: att.name })}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewAttachmentId((curr) => (curr === att.id ? null : curr));
                            setAttachments((prev) => prev.filter((item) => item.id !== att.id));
                          }}
                        >
                          ×
                        </button>
                      )} />
                    </div>
                  );
                })}
              </div>
              {attachmentChips.length > 0 && (
                <div className="dispatch-zero-chips" role="toolbar" aria-label={tr("快捷直办", "Quick actions")}>
                  {attachmentChips.map((chip, idx) => (
                    <button
                      key={chip.id}
                      type="button"
                      className="dispatch-zero-chip"
                      disabled={busy}
                      title={`${chip.label} (${mac ? `⌘${idx + 1}` : `Ctrl+${idx + 1}`})`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { void triggerAttachmentChip(chip); }}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Inline Attachment Preview Drawer */}
      {previewAttachment && (
        <section className="dispatch-attach-preview" aria-label={tr("预览附件 {name}", "Preview attachment {name}", { name: previewAttachment.name })}>
          <DraftAttachmentPreview
            compact
            target={{
              id: previewAttachment.id,
              nativeId: previewAttachment.nativeId,
              contextId: previewAttachment.contextId,
              name: previewAttachment.name,
              type: previewAttachment.mime,
              size: previewAttachment.size,
              base64: previewAttachment.base64,
              previewUrl: previewAttachment.previewUrl,
              textExcerpt: previewAttachment.textExcerpt,
              truncated: previewAttachment.truncated,
            }}
            onClose={() => {
              setPreviewAttachmentId(null);
              requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
            }}
            onOpenLink={(url) => {
              void invoke("agent_open_link", { url }).catch(() => {});
            }}
          />
        </section>
      )}

      {/* Inline Playbook Variable Fill Drawer */}
      {!materialPicker && pendingPlaybookVars && !previewAttachment && (
        <form className="dispatch-playbook-vars" onSubmit={handlePlaybookVarsSubmit}>
          <div className="dispatch-playbook-vars-head">
            <span className="dispatch-playbook-vars-title">
              {playbookSlashLabel(pendingPlaybookVars.playbook)} · {pendingPlaybookVars.playbook.title}
            </span>
            <button
              type="button"
              className="dispatch-peek-link"
              onClick={() => {
                setPendingPlaybookVars(null);
                requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
              }}
            >
              {tr("取消 (Esc)", "Cancel (Esc)")}
            </button>
          </div>
          <div className="dispatch-playbook-vars-fields">
            {pendingPlaybookVars.vars.map((v, idx) => (
              <label key={v} className="dispatch-playbook-var-row">
                <span>{v}</span>
                <input
                  type="text"
                  ref={input => { variableInputs.current[idx] = input; }}
                  autoFocus={idx === 0}
                  value={Object.hasOwn(pendingPlaybookVars.values, v) ? pendingPlaybookVars.values[v] : ""}
                  disabled={busy}
                  required
                  placeholder={tr("输入 {name}…", "Enter {name}...", { name: v })}
                  onCompositionStart={launcherIme.onCompositionStart}
                  onCompositionEnd={launcherIme.onCompositionEnd}
                  onBlur={launcherIme.onBlur}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    if (launcherIme.shouldIgnoreKeyDown(e)) {
                      e.preventDefault();
                      e.stopPropagation();
                      return;
                    }
                    if (e.repeat || idx < pendingPlaybookVars.vars.length - 1) {
                      e.preventDefault();
                      if (!e.repeat) variableInputs.current[idx + 1]?.focus();
                    }
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPendingPlaybookVars((prev) => (prev
                      ? { ...prev, values: { ...prev.values, [v]: val } }
                      : null));
                  }}
                />
              </label>
            ))}
          </div>
          <div className="dispatch-playbook-vars-foot">
            <span role="status">
              {missingVars.length > 0
                ? tr("还需填写 {n} 项", "{n} left to fill", { n: missingVars.length })
                : displayAgent?.name}
            </span>
            <button type="submit" disabled={busy || !!missingVars.length} className="dispatch-peek-primary-btn">
              {pendingPlaybookVars.playbook.defaultMode === "task"
                ? tr("启动任务 ↵", "Start task ↵")
                : tr("发送消息 ↵", "Send message ↵")}
            </button>
          </div>
        </form>
      )}

      {/* Seamless Persisted Partner Conversation Canvas */}
      {conversationOpen && (
        <section
          ref={peekBodyRef}
          className="dispatch-peek-canvas"
          aria-label={tr("与 {name} 的对话", "Conversation with {name}", { name: partnerLabel })}
        >
          <div ref={peekInnerRef} className="dispatch-peek-inner">
            <div className="dispatch-chat-header">
              <span className="dispatch-chat-partner">
                <PartnerAvatar agent={displayAgent} size="xs" fallbackLabel={partnerLabel.slice(0, 1)} />
                <span>{partnerLabel}</span>
              </span>
              {isChatRunning ? (
                <span className="dispatch-chat-badge">
                  <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                  <span>
                    {runningTurn?.activeToolLabel
                      ? runningTurn.activeToolLabel
                      : tr("正在回复…", "Replying...")}
                  </span>
                </span>
              ) : hasUnreadChannelReply(activeChannel) ? (
                <span className="dispatch-chat-badge">
                  <span className="dispatch-unread-dot" aria-hidden="true" />
                  <span>{tr("未读回复", "Unread")}</span>
                </span>
              ) : null}
            </div>

            {displayTurns.map((turn) => {
              const replyText = turn.assistantMessage?.text ?? "";
              const isTurnRunning = turn.status === "running";
              const isStreaming = isTurnRunning && Boolean(replyText);
              return (
                <div key={turn.runId} className="dispatch-chat-turn">
                  {turn.userMessage?.text?.trim() && (
                    <div className="dispatch-chat-user">{turn.userMessage.text.trim()}</div>
                  )}
                  {isTurnRunning && !replyText ? (
                    <div className="dispatch-peek-loading" role="status">
                      <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                      <span>
                        {turn.activeToolLabel
                          ? tr("正在使用 {tool}…", "Running {tool}...", { tool: turn.activeToolLabel })
                          : tr("正在思考…", "Thinking...")}
                      </span>
                    </div>
                  ) : turn.status === "failed" && !replyText ? (
                    <div className="dispatch-peek-error">
                      {turn.error || tr("回复失败，请重试。", "Reply failed. Please try again.")}
                    </div>
                  ) : (
                    <>
                      {replyText && (
                        <div className="dispatch-peek-md" data-streaming={isStreaming || undefined}>
                          <LauncherChatMarkdown
                            output={replyText}
                            streaming={isStreaming}
                            onOpenLink={handleOpenChatLink}
                          />
                          {isStreaming && <span className="dispatch-peek-cursor" aria-hidden="true" />}
                        </div>
                      )}
                      {turn.error && replyText && (
                        <div className="dispatch-peek-error">{turn.error}</div>
                      )}
                    </>
                  )}
                </div>
              );
            })}

            {optimisticTurn && (
              <div className="dispatch-chat-turn">
                {optimisticTurn.userText && (
                  <div className="dispatch-chat-user">{optimisticTurn.userText}</div>
                )}
                {optimisticTurn.error ? (
                  <div className="dispatch-peek-error">{optimisticTurn.error}</div>
                ) : (
                  <div className="dispatch-peek-loading" role="status">
                    <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                    <span>{tr("正在思考…", "Thinking...")}</span>
                  </div>
                )}
              </div>
            )}

            {!optimisticTurn && displayTurns.length === 0 && (activeChannelLiveRun || activeMatterLiveRun) && (
              <div className="dispatch-peek-loading" role="status">
                <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                <span>{tr("正在回复…", "Replying...")}</span>
              </div>
            )}

            {activeMatterId && pendingMatterDecisions.length > 0 && (
              <div className="dispatch-peek-loading" role="status" style={{ justifyContent: "space-between", width: "100%" }}>
                <span>
                  {tr(
                    "有 {count} 项待确认事项，请在工作台拍板后继续",
                    "{count} pending decision(s) waiting in Workspace",
                    { count: pendingMatterDecisions.length },
                  )}
                </span>
                <button
                  type="button"
                  className="dispatch-peek-ghost-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { void handleContinueInDesk(); }}
                >
                  {tr("前往确认 →", "Review →")}
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Animated Popover Drawer: Partners / Playbooks / Unified Local Desktop + Tools */}
      {!materialPicker && renderedDrawer && !conversationOpen && !pendingPlaybookVars && !previewAttachment && (
        <div
          className="dispatch-popover-list"
          data-state={renderedDrawer.state}
          role="listbox"
          aria-label={
            renderedDrawer.kind === "partners"
              ? tr("选择伙伴", "Select partner")
              : renderedDrawer.kind === "playbooks"
                ? tr("常用流程", "Quick Actions")
                : renderedDrawer.hasDesktopHits
                  ? tr("本机直达与工具", "Apps, files & micro-tools")
                  : tr("匹配的小工具", "Matching micro-tools")
          }
        >
          <div className="dispatch-list-heading">
            <span>
              {renderedDrawer.kind === "partners"
                ? tr("选择伙伴", "Select Partner")
                : renderedDrawer.kind === "playbooks"
                  ? (matchedDesktopProject
                      ? tr("快捷指令 · 已优先展示 {name}", "Quick Actions · Prioritizing {name}", { name: matchedDesktopProject.project.name })
                      : tr("快捷指令", "Quick Actions"))
                  : renderedDrawer.hasDesktopHits
                    ? tr("本机直达", "Local Search")
                    : tr("小工具直达", "Micro-Tools")}
            </span>
            <span className="dispatch-list-hint">
              {renderedDrawer.kind === "partners"
                ? tr("↑↓ 选择 · ↵ 确认", "↑↓ Select · ↵ Confirm")
                : renderedDrawer.kind === "playbooks"
                  ? tr("↑↓ 选择 · ↵ 执行", "↑↓ Select · ↵ Run")
                  : activeLocalEntry?.kind === "file"
                    ? tr("↵ 打开 · {shortcut} 定位", "↵ Open · {shortcut} Reveal", { shortcut: mac ? "⌘↵" : "Ctrl+↵" })
                    : renderedDrawer.strongPrimaryMatch && localIdx === 0
                      ? tr("↵ 立即打开 · Tab 交给伙伴", "↵ Open · Tab Hand to Partner")
                      : tr("↓ 选择 · ↵ 打开 · 默认 ↵ 交给伙伴", "↓ Select · ↵ Open · Default ↵ Hand to Partner")}
            </span>
          </div>

          <div className="dispatch-list-items">
            <div
              className="dispatch-list-highlight"
              data-visible={highlight.visible || undefined}
              data-animate={highlight.animate || undefined}
              style={{
                transform: `translate3d(0, ${highlight.top}px, 0)`,
                height: `${highlight.height}px`,
              }}
              aria-hidden="true"
            />

            {renderedDrawer.kind === "partners"
              ? renderedDrawer.mentions.map((opt, idx) => (
                  <button
                    key={opt.id}
                    ref={(el) => { rowRefs.current[idx] = el; }}
                    type="button"
                    role="option"
                    aria-selected={renderedDrawer.state === "open" && idx === mentionIdx}
                    className="dispatch-list-row"
                    onMouseMove={(e) => handleRowPointerMove(e, idx, "partners")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pickMention(opt)}
                  >
                    <PartnerAvatar agent={opt.agent} size="xs" fallbackLabel={opt.title.slice(0, 1)} />
                    <span className="dispatch-list-copy">
                      <span className="dispatch-list-title">{opt.title}</span>
                      {opt.subtitle && <span className="dispatch-list-sub">{opt.subtitle}</span>}
                    </span>
                    {opt.unread && <span className="dispatch-list-unread-dot" aria-hidden="true" />}
                    <span className="dispatch-list-badge">{opt.badge}</span>
                  </button>
                ))
              : renderedDrawer.kind === "playbooks"
                ? renderedDrawer.playbooks.map((pb, idx) => {
                    const pbProj = pb.projectId ? projectsById.get(pb.projectId) : undefined;
                    return (
                      <button
                        key={pb.id}
                        ref={(el) => { rowRefs.current[idx] = el; }}
                        type="button"
                        role="option"
                        aria-selected={renderedDrawer.state === "open" && idx === playbookIdx}
                        className="dispatch-list-row"
                        onMouseMove={(e) => handleRowPointerMove(e, idx, "playbooks")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => executePlaybook(pb, slashMatch?.trailing ?? "", false)}
                      >
                        <span className="dispatch-tool-icon" aria-hidden="true">/</span>
                        <span className="dispatch-list-copy">
                          <span className="dispatch-list-title">{pb.title}</span>
                          <span className="dispatch-list-sub" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                            {pbProj && (
                              <>
                                <span style={{ width: 6, height: 6, borderRadius: "50%", background: pbProj.color, flexShrink: 0 }} aria-hidden="true" />
                                <span>{pbProj.name} · </span>
                              </>
                            )}
                            <span>{pb.description || pb.promptTemplate?.slice(0, 64)}</span>
                          </span>
                        </span>
                        <span className="dispatch-list-badge">{playbookSlashLabel(pb)}</span>
                      </button>
                    );
                  })
                : renderedDrawer.localEntries.map((entry, idx) => {
                    const selected = renderedDrawer.state === "open" && idx === localIdx;
                    if (entry.kind === "app") {
                      const eng = entry.app.englishName || entry.app.alias || "";
                      const showEng = eng && eng.toLowerCase() !== entry.app.name.toLowerCase();
                      const subtitle = [showEng ? eng : "", entry.app.location ?? ""].filter(Boolean).join(" · ");
                      return (
                        <button
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-local-icon is-app" aria-hidden="true">
                            {entry.app.icon ? (
                              <img src={entry.app.icon} alt="" draggable={false} />
                            ) : (
                              <span>{entry.app.name.slice(0, 1).toUpperCase()}</span>
                            )}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{entry.app.name}</span>
                            {subtitle && <span className="dispatch-list-sub">{subtitle}</span>}
                          </span>
                          {selected && entry.strong ? (
                            <kbd className="dispatch-kbd" aria-hidden="true">↵</kbd>
                          ) : (
                            <span className="dispatch-list-badge">{tr("应用", "App")}</span>
                          )}
                        </button>
                      );
                    }
                    if (entry.kind === "system") {
                      return (
                        <button
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-local-icon is-system" aria-hidden="true">
                            {renderSystemActionIcon(entry.action.iconKind)}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{entry.action.title}</span>
                            <span className="dispatch-list-sub">{entry.action.subtitle}</span>
                          </span>
                          {selected && entry.strong ? (
                            <kbd className="dispatch-kbd" aria-hidden="true">↵</kbd>
                          ) : (
                            <span className="dispatch-list-badge">{entry.action.badge}</span>
                          )}
                        </button>
                      );
                    }
                    if (entry.kind === "file") {
                      const extLabel = entry.file.isDir
                        ? "DIR"
                        : (entry.file.ext ? entry.file.ext.slice(0, 4).toUpperCase() : "");
                      return (
                        <div
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-local-icon is-file" data-dir={entry.file.isDir || undefined} aria-hidden="true">
                            {entry.file.isDir ? (
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M2.2 4.5a1.2 1.2 0 0 1 1.2-1.2h3l1.4 1.4h4.8a1.2 1.2 0 0 1 1.2 1.2v5.8a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2Z" />
                              </svg>
                            ) : extLabel ? (
                              <span className="dispatch-file-ext-tag">{extLabel}</span>
                            ) : (
                              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M4 2.4h5.4L12.6 5.6v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
                                <path d="M9.4 2.4v3.2h3.2" />
                              </svg>
                            )}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{entry.file.name}</span>
                            <span className="dispatch-list-sub" title={entry.file.path}>
                              {entry.file.parentLabel}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="dispatch-tool-pin-btn"
                            title={mac
                              ? tr("在访达中显示 (⌘↵)", "Reveal in Finder (⌘↵)")
                              : tr("在资源管理器中定位 (Ctrl+↵)", "Reveal in Explorer (Ctrl+↵)")}
                            onClick={(e) => {
                              e.stopPropagation();
                              void executeLocalEntry(entry, true);
                            }}
                          >
                            {mac ? tr("访达", "Finder") : tr("定位", "Reveal")}
                          </button>
                          <span className="dispatch-list-badge">
                            {entry.file.isDir ? tr("文件夹", "Folder") : (extLabel || tr("文件", "File"))}
                          </span>
                        </div>
                      );
                    }
                    if (entry.kind === "tool") {
                      const tool = entry.tool;
                      return (
                        <div
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-tool-icon" aria-hidden="true">
                            {tool.sourceKind === "agent_authored" ? "✦" : tool.sourceKind === "community_package" ? "◈" : "⌘"}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{tool.title}</span>
                            <span className="dispatch-list-sub">
                              {tool.description || tool.slug}
                            </span>
                          </span>
                          {toolSupportsA2UIPanel(tool) && (
                            <button
                              type="button"
                              className="dispatch-tool-pin-btn"
                              title={tr("弹出置顶独立窗 ({shortcut})", "Pop out pinned window ({shortcut})", { shortcut: mac ? "⌘↵" : "Ctrl+↵" })}
                              onClick={(e) => {
                                e.stopPropagation();
                                void popOutToolWindow(tool);
                              }}
                            >
                              {tr("独立窗", "Pop Out")}
                            </button>
                          )}
                          <span className="dispatch-list-badge">
                            {tool.sourceKind === "builtin"
                              ? tr("内置工具", "Built-in")
                              : tool.sourceKind === "agent_authored"
                                ? tr("自定义工具", "Custom")
                                : tr("小工具", "Micro-Tool")}
                          </span>
                        </div>
                      );
                    }
                    return (
                      <button
                        key={entry.id}
                        ref={(el) => { rowRefs.current[idx] = el; }}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className="dispatch-list-row is-ai-fallback"
                        onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { void executeLocalEntry(entry, false); }}
                      >
                        <PartnerAvatar
                          agent={displayAgent}
                          size="xs"
                          fallbackLabel={displayAgent?.name?.slice(0, 1) ?? "K"}
                        />
                        <span className="dispatch-list-copy">
                          <span className="dispatch-list-title">
                            {tr("发给 {name}：「{query}」", 'Send to {name}: "{query}"', { name: partnerLabel, query: entry.query })}
                          </span>
                          <span className="dispatch-list-sub">
                            {tr("与伙伴对话 · 需要执行时伙伴会自动创建后台任务", "Chat with partner · creates background tasks automatically when needed")}
                          </span>
                        </span>
                        <kbd className="dispatch-kbd" aria-hidden="true">
                          {selected || localIdx === -1 ? "↵" : "Tab"}
                        </kbd>
                      </button>
                    );
                  })}
          </div>
        </div>
      )}

      {showFooter && (
      <footer className="dispatch-footer launcher-status-bar">
        {conversationOpen ? (
          <>
            <div className="dispatch-footer-left dispatch-peek-bar-actions">
              {isChatRunning ? (
                <>
                  <span className="dispatch-peek-status-label">
                    <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                    {tr("回复中 · 按 Esc 可先切走", "Replying · Esc to hide")}
                  </span>
                  <button
                    type="button"
                    className="dispatch-peek-ghost-btn is-danger"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => { void handleStopTurn(); }}
                  >
                    {tr("停止", "Stop")}
                  </button>
                </>
              ) : (
                <>
                  {latestAssistantText && (
                    <button
                      type="button"
                      className="dispatch-peek-ghost-btn"
                      data-done={(copiedRunId && copiedRunId === (latestTurn?.runId ?? "latest")) || undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        if (activeChannelId) markChannelViewed(activeChannelId, viewedWatermark ?? Date.now());
                        void invoke("copy_text", { text: latestAssistantText })
                          .then(() => setCopiedRunId(latestTurn?.runId ?? "latest"))
                          .catch(() => {});
                      }}
                    >
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        {copiedRunId && copiedRunId === (latestTurn?.runId ?? "latest") ? (
                          <path d="M3.5 8.5 6.5 11.5 12.5 5" />
                        ) : (
                          <>
                            <rect x="5.2" y="5.2" width="7.8" height="8.2" rx="1.6" />
                            <path d="M10.5 5.2V3.8A1.4 1.4 0 0 0 9.1 2.4H4.2A1.4 1.4 0 0 0 2.8 3.8v5.4a1.4 1.4 0 0 0 1.4 1.4h1" />
                          </>
                        )}
                      </svg>
                      <span>{copiedRunId && copiedRunId === (latestTurn?.runId ?? "latest") ? tr("已复制", "Copied") : tr("复制", "Copy")}</span>
                    </button>
                  )}
                  {!activeMatterId && latestTurn && !replyHasTaskLink(latestAssistantText) && (
                    <button
                      type="button"
                      className="dispatch-peek-ghost-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      disabled={busy}
                      onClick={() => { void handleDispatchTurnAsTask(); }}
                    >
                      <span>{tr("转后台任务", "Send to Task")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="dispatch-peek-ghost-btn"
                    title={tr("收起并标为已读 (Esc)", "Dismiss and mark read (Esc)")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => collapseConversation(true)}
                  >
                    {tr("收起", "Dismiss")}
                  </button>
                </>
              )}
            </div>
            <div className="dispatch-footer-right">
              {feedback && (
                <span className="dispatch-feedback" data-tone={feedback.tone} role="status" title={feedback.text}>
                  {feedback.text}
                </span>
              )}
              {conversationTarget.otherUnreadPartners[0] && (
                <button
                  type="button"
                  className="dispatch-unread-pill"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const nextUnread = conversationTarget.otherUnreadPartners[0]!;
                    if (activeChannelId && !isChatRunning) {
                      markChannelViewed(activeChannelId, viewedWatermark ?? Date.now());
                    }
                    setSelectedAgentId(nextUnread.agent.id);
                    setConversationDismissed(false);
                    setConversationOpenedExplicitly(true);
                  }}
                >
                  <span className="dispatch-unread-dot" aria-hidden="true" />
                  <span>{tr("{name} 有新回复", "{name} replied", { name: conversationTarget.otherUnreadPartners[0].agent.name })}</span>
                </button>
              )}
              <button
                type="button"
                className="dispatch-desk-btn is-peek-continue"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleContinueInDesk(); }}
              >
                <span>{tr("在工作台继续", "Continue in Workspace")}</span>
                <kbd className="dispatch-kbd" aria-hidden="true">{mac ? "⌘↵" : "Ctrl↵"}</kbd>
              </button>
            </div>
          </>
        ) : (
        <>
        <div className="dispatch-footer-left">
          {feedback && (feedback.permissionKind || detectSystemPermissionFromMessage(feedback.text)) ? (
            <PermissionPromptBanner
              variant="compact"
              kind={(feedback.permissionKind ?? detectSystemPermissionFromMessage(feedback.text))!}
              onDismiss={() => {
                setFeedback(null);
                voice.clearError();
              }}
            />
          ) : feedback ? (
            <span key={feedback.text} className="dispatch-feedback" data-tone={feedback.tone} role="status">
              <span className="dispatch-feedback-dot" aria-hidden="true" />
              {feedback.text}
            </span>
          ) : unreadShortcut ? (
            <button
              type="button"
              className="dispatch-unread-pill"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSelectedAgentId(unreadShortcut.agent.id === defaultAgent?.id ? undefined : unreadShortcut.agent.id);
                setConversationDismissed(false);
                setConversationOpenedExplicitly(true);
              }}
            >
              <span className="dispatch-unread-dot" aria-hidden="true" />
              <span>{tr("{name} 有新回复", "{name} replied", { name: unreadShortcut.agent.name })}</span>
            </button>
          ) : !hasNoAgents && (overview?.providers?.length ?? 0) > 0 ? (
            <ComposerRuntimePicker
              providers={overview?.providers ?? []}
              value={launcherRuntimeOverride}
              space={matchedDesktopProject?.project ?? null}
              partner={displayAgent ?? defaultAgent ?? null}
              scopeLabel={tr("本次闪派", "this quick dispatch")}
              popoverPlacement="up"
              disabled={busy}
              onChange={(next) => setLauncherRuntimeOverride(next)}
              onResetToDefault={() => setLauncherRuntimeOverride(null)}
            />
          ) : null}
        </div>

        <div className="dispatch-footer-right">
          {hasNoAgents && (
            <button
              type="button"
              className="dispatch-live-pill"
              data-urgent="true"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { void openDesk({ section: "tasks" }); }}
            >
              <span>{tr("尚未创建伙伴 · 点击前往引导 →", "No partners yet · Start setup →")}</span>
            </button>
          )}
        </div>
        </>
        )}
      </footer>
      )}
    </main>
  );
}
