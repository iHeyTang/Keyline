import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  AbnormalExitRecoveryRecord,
  ActiveAsyncCommandSummary,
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
import dingtalkLogoUrl from "./assets/connectors/dingtalk.png";
import feishuLogoUrl from "./assets/connectors/feishu.svg";
import githubLogoUrl from "./assets/connectors/github.svg";
import redditLogoUrl from "./assets/connectors/reddit.svg";
import wechatLogoUrl from "./assets/connectors/wechat.svg";
import wecomLogoUrl from "./assets/connectors/wecom.svg";

export type DeskSection = "chat" | "tasks" | "tools" | "automations" | "marketplace" | "settings";

export interface AgentWorkspaceProps {
  embedded?: boolean;
  initialChannelId?: string;
  initialAgentId?: string;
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
  activeWakeupWatches?: ActiveWakeupWatchSummary[];
  abnormalExitRecovery?: AbnormalExitRecoveryRecord | null;
  updateState?: UpdateStateSnapshot | null;
  snapshot: Snapshot;
}

export interface WorkspaceOpenTarget {
  section?: DeskSection | "inbox" | "browser" | "team" | "dashboard" | "capabilities";
  settingsPage?: SettingsPageId;
  openRuntimeInstallModal?: boolean;
  channelId?: string;
  agentId?: string;
  taskId?: string;
  approvalId?: string;
  toolId?: string;
  internalUrl?: string;
  browserTabId?: string;
  draftText?: string;
  sendImmediately?: boolean;
  attachments?: { id: string; name: string; type?: string; contextId?: string; base64?: string }[];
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
  try { return localStorage.getItem(LAST_CHANNEL_KEY) || DEFAULT_CHANNEL; } catch { return DEFAULT_CHANNEL; }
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
  if (raw === "inbox" || raw === "tasks") return "tasks";
  if (raw === "automations" || raw === "automation" || raw === "schedules") return "automations";
  if (raw === "marketplace" || raw === "market" || raw === "templates" || raw === "discover") return "marketplace";
  if (raw === "chat" || raw === "tools" || raw === "settings") {
    return raw;
  }
  if (raw === "team" || raw === "browser") return "chat";
  return "tasks";
}

export function readStoredSection(): DeskSection {
  try {
    return normalizeSection(localStorage.getItem(LAST_SECTION_KEY));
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

export const WEBHOOK_LOGO_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="6" fill="#4F46E5"/><path d="M12 6a2.3 2.3 0 1 0 0 4.6A2.3 2.3 0 0 0 12 6Zm0 4.6v2.1m0 0-3.4 3.6m3.4-3.6 3.4 3.6M7.2 15.8a1.9 1.9 0 1 0 2.6.6m7-0.6a1.9 1.9 0 1 1-2.6.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
)}`;

function makeMonogramSvg(bg: string, letter: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="${bg}"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif" font-size="12" font-weight="700">${letter}</text></svg>`,
  )}`;
}

export const SLACK_LOGO_DATA_URL = makeMonogramSvg("#4A154B", "S");
export const TELEGRAM_LOGO_DATA_URL = makeMonogramSvg("#229ED9", "T");
export const EMAIL_LOGO_DATA_URL = makeMonogramSvg("#2563EB", "@");
export const CALDAV_LOGO_DATA_URL = makeMonogramSvg("#059669", "C");
export const NOTION_LOGO_DATA_URL = makeMonogramSvg("#111827", "N");
export const LINEAR_LOGO_DATA_URL = makeMonogramSvg("#5E6AD2", "L");

export const CONNECTOR_PLATFORM_LOGO_URLS: Record<string, string> = {
  feishu: feishuLogoUrl,
  dingtalk: dingtalkLogoUrl,
  wechat: wechatLogoUrl,
  "ext:agent-wechat": wechatLogoUrl,
  "ext:keyline-connector-agent-wechat": wechatLogoUrl,
  wecom: wecomLogoUrl,
  github: githubLogoUrl,
  webhook: WEBHOOK_LOGO_DATA_URL,
  "ext:slack": SLACK_LOGO_DATA_URL,
  "ext:keyline-connector-slack": SLACK_LOGO_DATA_URL,
  "ext:telegram": TELEGRAM_LOGO_DATA_URL,
  "ext:keyline-connector-telegram": TELEGRAM_LOGO_DATA_URL,
  "ext:email": EMAIL_LOGO_DATA_URL,
  "ext:keyline-connector-email": EMAIL_LOGO_DATA_URL,
  "ext:caldav": CALDAV_LOGO_DATA_URL,
  "ext:keyline-connector-caldav": CALDAV_LOGO_DATA_URL,
  "ext:notion": NOTION_LOGO_DATA_URL,
  "ext:keyline-connector-notion": NOTION_LOGO_DATA_URL,
  "ext:linear": LINEAR_LOGO_DATA_URL,
  "ext:keyline-connector-linear": LINEAR_LOGO_DATA_URL,
  "ext:reddit": redditLogoUrl,
  "ext:keyline-connector-reddit": redditLogoUrl,
};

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
    const logoSrc = iconUrl || CONNECTOR_PLATFORM_LOGO_URLS[platformKey] || makeExtensionMonogramSvg(platformKey);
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
    case "chat":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="5.2" r="2.3" />
          <circle cx="4.8" cy="14.2" r="2" />
          <circle cx="15.2" cy="14.2" r="2" />
          <path d="M10 7.5v2.6m0 0H4.8v2.1m5.2-2.1h5.2v2.1" />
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
