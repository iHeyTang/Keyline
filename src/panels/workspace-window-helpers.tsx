import { workspaceStorageKey } from "./draft-cache.ts";
import type { WorkspaceComputerMenu } from "../shared/workstation-presentation";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  AbnormalExitRecoveryRecord,
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveSpacePeerCall,
  ActiveWakeupWatchSummary,
  ActivityFeedItem,
  AgentProfile,
  ApprovalRequest,
  BackgroundTask,
  Channel,
  ExtensionHandoff,
  FolderWatcher,
  GitHubWatcher,
  InboxItem,
  LiveRunSummary,
  MailboxMessage,
  MatterDocument,
  MatterSummary,
  Organization,
  PlatformEndpoint,
  QuickAction,
  RuntimeProviderRecord,
  SignalFlowRule,
  Snapshot,
  TaskProject,
  TaskSchedule,
  ToolRegistryRecord,
  UpdateStateSnapshot,
} from "../../packages/agent/protocol.ts";
import type {
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ExternalChannelLink,
  PartnerConnectorRecord,
} from "../../packages/agent/connectors/types.ts";
import type { ExternalOriginScopeKind } from "../shared/external-message-origin";
import { makeExtensionMonogramSvg } from "../shared/connector-extension-ui";
import { tr, getIntlLocale } from "../shared/i18n";
import type { DraftUpdate } from "./AgentComposer";
import type { AgentDraft, AgentDraftAttachment } from "./agent-draft";
import type { SettingsPageId } from "./PaperclipViews";
import { PLATFORM_LOGOS } from "../plugins/connector-catalog";

export type DeskSection = "lobby" | "chat" | "tasks" | "tools" | "browser" | "automations" | "marketplace" | "settings";

export interface AgentWorkspaceProps {
  computerMenu?: WorkspaceComputerMenu;
  workstationOffline?: boolean;
  workstationNotice?: string;
  embedded?: boolean;
  initialChannelId?: string;
  initialAgentId?: string;
  initialTaskId?: string;
  initialSettingsPage?: SettingsPageId;
  draft?: AgentDraft;
  onDraftChange?: DraftUpdate;
  searchSubmission?: AgentDraft;
  onTakeSearchSubmission?: (submission: AgentDraft) => void;
  onBack?: () => void;
  onOpenExtension?: (handoff: ExtensionHandoff, recordId?: string) => Promise<void> | void;
}

export interface WorkspaceBundle {
  organizations?: Organization[];
  activeOrgId?: string | null;
  channels: Channel[];
  sideChatChannels?: Channel[];
  agents: AgentProfile[];
  secretaryAgentId?: string;
  providers: RuntimeProviderRecord[];
  approvals: ApprovalRequest[];
  mailbox: MailboxMessage[];
  matters?: MatterSummary[];
  projects?: TaskProject[];
  allTasks?: BackgroundTask[];
  schedules?: TaskSchedule[];
  watchers?: FolderWatcher[];
  githubWatchers?: GitHubWatcher[];
  signalFlows?: SignalFlowRule[];
  connectors?: PartnerConnectorRecord[];
  connectorPlatforms?: ConnectorPlatformMeta[];
  endpoints?: PlatformEndpoint[];
  externalChannelLinks?: ExternalChannelLink[];
  tools?: ToolRegistryRecord[];
  activity?: ActivityFeedItem[];
  documents?: MatterDocument[];
  quickActions?: QuickAction[];
  inbox?: InboxItem[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  liveRuns?: LiveRunSummary[];
  activeAsyncCommands?: ActiveAsyncCommandSummary[];
  activeAsyncSubagents?: ActiveAsyncSubagentSummary[];
  activeWakeupWatches?: ActiveWakeupWatchSummary[];
  activeSpacePeerCalls?: ActiveSpacePeerCall[];
  abnormalExitRecovery?: AbnormalExitRecoveryRecord | null;
  updateState?: UpdateStateSnapshot | null;
  snapshot: Snapshot;
}

export interface WorkspaceOpenTarget {
  section?: DeskSection | "inbox" | "browser" | "team" | "dashboard" | "capabilities";
  settingsPage?: SettingsPageId;
  openRuntimeInstallModal?: boolean;
  channelId?: string;
  sideChatChannelId?: string;
  agentId?: string;
  taskId?: string;
  approvalId?: string;
  toolId?: string;
  internalUrl?: string;
  browserTabId?: string;
  draftText?: string;
  replyTo?: import("../../packages/agent/protocol").MessageReference;
  toolHandoffId?: string;
  installContinuation?: import("../shared/install-continuation.ts").InstallContinuation;
  toolReturn?: boolean;
  historySource?: {taskId:string;updatedAt:number};
  toolSchedule?: { toolId: string; input: Record<string, unknown> };
  returnOrgId?: string;
  toolNewTask?: { projectId?: string };
  sendImmediately?: boolean;
  attachments?: { id: string; name: string; type?: string; contextId?: string; base64?: string; artifactId?: string; size?:number; workRelation?:import("./agent-draft").AgentDraftAttachment["workRelation"] }[];
}

export const DEFAULT_CHANNEL = "channel:general";
export const DEFAULT_SECRETARY_CHANNEL_ID = DEFAULT_CHANNEL;
export const LAST_CHANNEL_KEY = "keyline.agent.v2.lastTopicId";
export const LAST_SECTION_KEY = "keyline.paperclip.section";
export const clockFormatter = {
  format(value?: number | Date): string {
    return new Intl.DateTimeFormat(getIntlLocale(), { hour: "2-digit", minute: "2-digit", hour12: false }).format(value);
  },
};

export function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export function errorText(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : tr("操作失败，请重试。", "Operation failed. Please try again.");
}

export function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

export async function stageFileViaTauriChunks(file: File): Promise<{
  contextId: string;
  id: string;
  name: string;
  type: string;
  size: number;
}> {
  if (file.size <= 0) throw new Error(tr("不能添加空文件。", "Cannot attach an empty file."));
  const name = file.name || "attachment";
  const mime = file.type || "application/octet-stream";
  const uploadId = await invoke<string>("agent_upload_begin", { name, mime });
  try {
    for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK_BYTES) {
      const end = Math.min(file.size, offset + UPLOAD_CHUNK_BYTES);
      const chunk = await file.slice(offset, end).arrayBuffer();
      await invoke("agent_upload_chunk", chunk, {
        headers: { "x-upload-id": uploadId },
      });
    }
    return await invoke<{
      contextId: string;
      id: string;
      name: string;
      type: string;
      size: number;
    }>("agent_upload_finish", { uploadId });
  } catch (error) {
    await invoke("agent_upload_abort", { uploadId }).catch(() => {});
    throw error;
  }
}

export async function encodeDraftAttachments(attachments: AgentDraftAttachment[]) {
  const encoded: (
    | { contextId: string; id: string }
    | { artifactId: string }
    | { name: string; mime: string; base64: string }
  )[] = [];
  for (const item of attachments) {
    if (item.artifactId) {
      encoded.push({ artifactId: item.artifactId });
    } else if (item.contextId) {
      encoded.push({ contextId: item.contextId, id: item.id });
    } else if (item.file) {
      if (item.file.size <= 0) throw new Error(tr("不能添加空文件。", "Cannot attach an empty file."));
      if (isTauri()) {
        const staged = await stageFileViaTauriChunks(item.file);
        encoded.push({ contextId: staged.contextId, id: staged.id });
      } else {
        const base64 = toBase64(await item.file.arrayBuffer());
        encoded.push({
          name: item.name || item.file.name,
          mime: item.type || item.file.type || "application/octet-stream",
          base64,
        });
      }
    }
  }
  return encoded;
}

export function readStoredChannel() {
  try { return localStorage.getItem(workspaceStorageKey(LAST_CHANNEL_KEY)) || DEFAULT_CHANNEL; } catch { return DEFAULT_CHANNEL; }
}

export function deriveTaskTitleFromText(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^([#>*\-+]+|\d+[.)、])\s*/, "").trim())
    .find(Boolean);
  if (!firstLine) return tr("新任务", "New Task");
  const normalized = firstLine.replace(/\s+/g, " ").trim();
  const sentence = normalized.split(/[。！？!?；;]/)[0]?.trim() ?? "";
  const candidate = sentence.length >= 4 && sentence.length <= 36 ? sentence : normalized;
  if (candidate.length <= 38) return candidate;
  return `${candidate.slice(0, 37).trimEnd()}…`;
}

export function normalizeSection(raw?: string | null): DeskSection {
  if (raw === "lobby") return "lobby";
  if (raw === "inbox" || raw === "tasks") return "tasks";
  if (raw === "automations" || raw === "automation" || raw === "schedules") return "automations";
  if (raw === "marketplace" || raw === "market" || raw === "templates" || raw === "discover") return "marketplace";
  if (raw === "chat" || raw === "tools" || raw === "browser" || raw === "settings") {
    return raw;
  }
  if (raw === "team") return "chat";
  return "tasks";
}

export function readStoredSection(): DeskSection {
  try {
    const resolved = normalizeSection(localStorage.getItem(workspaceStorageKey(LAST_SECTION_KEY)));
    // External messages are an occasional-glance view inside Tasks; always land on Tasks at startup.
    return resolved === "chat" ? "tasks" : resolved;
  } catch { /* ignore */ }
  return "tasks";
}

export function starterPromptsFor(agent?: AgentProfile): string[] {
  switch (agent?.slug.toLowerCase()) {
    case "coder":
      return [
        tr("帮我排查一段报错日志的根本原因", "Help me diagnose the root cause of an error log"),
        tr("重构这段代码并补充关键边界测试", "Refactor this code and add key edge-case tests"),
        tr("对比两个实现方案的优缺点与取舍", "Compare the trade-offs of two implementation approaches"),
      ];
    case "ppt":
      return [
        tr("把这份内容整理成 10 页演示文稿大纲", "Turn this content into a 10-slide presentation outline"),
        tr("提炼一页高管汇报的核心结论与视觉建议", "Distill an executive summary slide with visual recommendations"),
        tr("为产品发布策划结构化幻灯片脚本", "Plan a structured slide deck script for a product launch"),
      ];
    case "video":
      return [
        tr("写一份 60 秒产品亮点口播脚本", "Write a 60-second voiceover script highlighting product features"),
        tr("把这段文字拆成镜头分镜与画面说明", "Break this text into a storyboard with visual shot descriptions"),
        tr("润色并整理这批视频字幕文案", "Polish and organize these video subtitle captions"),
      ];
    case "reviewer":
      return [
        tr("对这份方案做一次严格的质量审校", "Conduct a rigorous quality review of this proposal"),
        tr("检查这段实现是否存在遗漏和边界隐患", "Check this implementation for gaps and edge-case risks"),
        tr("列出按优先级排序的修改建议清单", "List prioritized revision recommendations"),
      ];
    case "coordinator":
      return [
        tr("把这个复杂目标拆解成可落地的推进计划", "Break this complex goal into an actionable execution plan"),
        tr("梳理本周关键里程碑与角色分工", "Map out this week's key milestones and role assignments"),
        tr("识别项目里的依赖阻塞并给出应对方案", "Identify project dependency blockers and propose mitigations"),
      ];
    default:
      return [
        tr("帮我整理今天的工作重点与待办事项", "Organize today's key priorities and to-dos"),
        tr("把一段零散笔记提炼成清晰的结构化总结", "Distill scattered notes into a clear structured summary"),
        tr("介绍一下你可以帮我处理哪些日常任务", "Tell me what daily tasks you can help me handle"),
      ];
  }
}

export { PLATFORM_LOGOS as CONNECTOR_PLATFORM_LOGO_URLS };

export function ExternalPlatformIcon({
  platformKey,
  scopeKind,
  size = 14,
  iconUrl,
}: {
  platformKey: ConnectorPlatform | "external";
  scopeKind: ExternalOriginScopeKind;
  size?: number;
  iconUrl?: string;
}) {
  if (platformKey !== "external") {
    const logoSrc = iconUrl || PLATFORM_LOGOS[platformKey] || makeExtensionMonogramSvg(platformKey);
    return (
      <img
        src={logoSrc}
        alt=""
        width={size}
        height={size}
        className="pp-partner-ext-logo"
        draggable={false}
        aria-hidden="true"
      />
    );
  }
  return <ExternalOriginGlyph scopeKind={scopeKind} />;
}

export function ExternalOriginGlyph({ scopeKind }: { scopeKind: ExternalOriginScopeKind }) {
  if (scopeKind === "group") {
    return (
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="6" cy="5.5" r="2.2" />
        <path d="M2.2 13c.4-2.1 1.9-3.3 3.8-3.3s3.4 1.2 3.8 3.3" />
        <circle cx="11.2" cy="6.2" r="1.7" />
        <path d="M10.8 10c1.4.2 2.5 1.1 2.9 2.7" />
      </svg>
    );
  }
  if (scopeKind === "relay") {
    return (
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 8h9.5M8.8 4.8 12 8l-3.2 3.2" />
      </svg>
    );
  }
  if (scopeKind === "quick_dispatch") {
    return (
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9.2 1.8 3.6 9h4.2l-1 5.2L12.4 7H8.2l1-5.2Z" />
      </svg>
    );
  }
  if (scopeKind === "forum") {
    return (
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6.2 2.8 4.8 13.2M11.2 2.8 9.8 13.2M3 6.2h10.2M2.4 10h10.2" />
      </svg>
    );
  }
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.2a1.7 1.7 0 0 1 1.7-1.7h6.6A1.7 1.7 0 0 1 13 4.2v4.9a1.7 1.7 0 0 1-1.7 1.7H7.2L4.2 13.3v-2.5H4.7A1.7 1.7 0 0 1 3 9.1V4.2Z" />
    </svg>
  );
}

export function NavIcon({ kind }: { kind: Exclude<DeskSection, "settings"> }) {
  switch (kind) {
    case "lobby":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 3.2c3.87 0 7 2.86 7 6.4 0 3.53-3.13 6.4-7 6.4-1.08 0-2.1-.22-3.01-.62L3.5 16.5l1.06-2.93A6.07 6.07 0 0 1 3 9.6c0-3.54 3.13-6.4 7-6.4Z" />
          <path d="M7.5 9.6h.01M10 9.6h.01M12.5 9.6h.01" strokeWidth="2.1" />
        </svg>
      );
    case "chat":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.4 5.2A2.2 2.2 0 0 1 5.6 3h8.8a2.2 2.2 0 0 1 2.2 2.2v6.4a2.2 2.2 0 0 1-2.2 2.2H8.6l-3.6 3V13.8h-.2a2.2 2.2 0 0 1-1.4-2V5.2Z" />
        </svg>
      );
    case "tasks":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3.2" y="3.2" width="13.6" height="13.6" rx="3" />
          <path d="M6.8 10.1 9 12.3l4.4-4.6" />
        </svg>
      );
    case "tools":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="5.8" height="5.8" rx="1.4" />
          <rect x="11.2" y="3" width="5.8" height="5.8" rx="1.4" />
          <rect x="3" y="11.2" width="5.8" height="5.8" rx="1.4" />
          <path d="M14.1 11.4v5.2M11.5 14h5.2" />
        </svg>
      );
    case "browser":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="10" r="6.8" />
          <path d="M3.4 10h13.2M10 3.2c1.85 1.85 2.85 4.2 2.85 6.8S11.85 14.95 10 16.8C8.15 14.95 7.15 12.6 7.15 10S8.15 5.05 10 3.2Z" />
        </svg>
      );
    case "automations":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M15.8 10A5.8 5.8 0 1 1 14 5.8L16 7.7" />
          <path d="M16 4v3.7h-3.7" />
        </svg>
      );
    case "marketplace":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 2.8 11.9 7.6 16.8 9.5 11.9 11.4 10 16.2 8.1 11.4 3.2 9.5 8.1 7.6 10 2.8Z" />
        </svg>
      );
  }
}
