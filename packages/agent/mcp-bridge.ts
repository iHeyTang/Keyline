import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { computeScheduleStartsAt, resolveValidTimeZone } from "./automation-draft.ts";
import {
  inferDecisionQuestionKind,
  isDecisionQuestionKind,
  isDecisionReversibility,
  normalizeStructuredDecisionOptions,
} from "./autonomy-protocol.ts";
import { normalizeHandoffBriefInput } from "./handoff-brief.ts";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  MOFLI_VALID_EYES,
  MOFLI_VALID_MATERIALS,
  MOFLI_VALID_SHAPE_IDS,
  MOFLI_VALID_SKIN_IDS,
  MOFLI_VALID_TEMPERAMENTS,
  normalizePartnerAppearanceSpec,
  type PartnerAppearanceSpec,
  type PartnerPaletteUsage,
} from "./mofli-appearance.ts";
import { normalizeOrgNameMentionsToVariable } from "./org-prompt.ts";
import { runBuiltinToolHeadless } from "./builtin-tools.ts";
import {
  buildProjectWikiTree,
  ensureProjectWikiScaffold,
  readProjectWikiFile,
  resolveProjectWikiRoot,
  searchProjectWikiDirect,
  writeProjectWikiFile,
} from "./project-wiki.ts";
import {
  clearToolDataDir,
  ensureToolSourcesRoot,
  exportMicroToolPackage,
  importMicroToolArchive,
  importMicroToolPackage,
  inspectMicroToolImport,
  MICRO_TOOL_DATA_DIR_NAME,
  MICRO_TOOL_PACKAGES_DIR_NAME,
  removeToolPackageDir,
  resolveToolDataDir,
  runMicroToolSandbox,
  testMicroToolDraft,
  testMicroToolPackageDir,
  validateToolSecretKeyName,
  type MicroToolSecretStore,
} from "./micro-tool-runner.ts";
import {
  isBuiltinAdminOnlySkill,
  renderSkillTemplateVars,
  resolveEffectiveAgentSkills,
} from "./skills.ts";
import { publishVibeMicroTool } from "./vibe-tool-builder.ts";
import {
  DEFAULT_SECRETARY_AGENT_ID, MAX_UPLOAD_BYTES, boundText, errorMessage,
  type AgentMcpPolicy, type AgentProfile, type AgentProfileInput, type ApprovalActionKind, type ApprovalDecisionResult,
  type BrowserTakeoverReason, type ChannelRole,
  type ConnectorReplyMode, type ConnectorTrustScope, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type ExternalChannelLink, type HostToolResult,
  type KltoolImportPreview, type MatterDocumentFormat, type MatterDocumentKind, type MatterDocumentStatus,
  type McpServerTransport, type PartnerCapabilityKey, type QuickActionAcceptsInput, type QuickActionKind, type QuickActionRunMode,
  type QuickActionTransform, type RelayRuntimeContext, type ReviewVerdict, type ScheduleWorkflowMode,
  type SecretInputFieldSpec, type SecretInputTarget,
  type TaskScheduleCadence, type ToolDefinition, type ToolRegistryRecord, type ToolScopeMode,
} from "./protocol.ts";
import type { ControlledBrowserManager } from "./browser/browser-manager.ts";
import type { BrowserNavigateAction, BrowserScrollDirection } from "./browser/types.ts";
import type { SameGroupPeerInfo } from "./connectors/connector-manager.ts";
import { platformDisplayName } from "./connectors/outbound-renderer.ts";
import type {
  ConnectorPlatform,
  ConnectorSecretPayload,
  ConnectorVerifyResult,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
} from "./connectors/types.ts";
import { buildSkillMarkdown, discoverLocalFilesystemSkills } from "./skills.ts";
import type { AgentStore } from "./store.ts";
import { selectBestOwnerLocally } from "./task-router.ts";
import type { PartnerCapabilityProfile } from "./partner-capabilities.ts";
import {
  resolveForgettableMemoryScopes,
  resolveReadableMemoryScopes,
  resolveWritableMemoryScope,
} from "./unified-memory.ts";
import {
  ensureMatterSharedDir, inferMimeType, listSharedWorkspaceFiles, materializeArtifactToDir,
  resolveAgentRuntimeSkillsDir, syncAgentRuntimeSkills,
} from "./workspace-isolation.ts";

export interface McpRunGrant {
  token: string;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  rootTaskId?: string;
  role: ChannelRole;
  agent: AgentProfile;
  taskDir: string;
  cwd: string;
  sharedDir?: string;
  externalTrustScope?: ConnectorTrustScope;
  externalLink?: ExternalChannelLink;
  externalInboundMessageId?: string;
  externalInboundInThread?: boolean;
  externalSupportsThreads?: boolean;
  relayContext?: RelayRuntimeContext;
  sameGroupPeers?: SameGroupPeerInfo[];
  rootHumanMessageId?: string;
}

export interface McpBridgeCallbacks {
  hostCall: (method: string, args: object) => Promise<unknown>;
  onTaskCreated: (taskId: string, channelId: string) => void;
  onMailSent: (mailId: string, channelId: string, toAgentId?: string, autoWake?: boolean) => void;
  onSubmitReview: (args: {
    taskId: string;
    reviewerAgentId: string;
    verdict: Exclude<ReviewVerdict, "pending">;
    summary: string;
    issues: string[];
  }) => unknown;
  requestApproval: (input: {
    channelId: string;
    taskId?: string;
    runId: string;
    agentId: string;
    actionKind: ApprovalActionKind;
    title: string;
    detail: Record<string, unknown>;
  }) => Promise<"approved" | "rejected">;
  requestDecisionCard?: (
    input: {
      channelId: string;
      taskId?: string;
      rootTaskId?: string;
      runId: string;
      agentId: string;
      title: string;
      summary: string;
      options: DecisionOption[];
      detail: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ) => Promise<ApprovalDecisionResult>;
  requestSecretInput?: (
    input: {
      channelId: string;
      taskId?: string;
      rootTaskId?: string;
      runId: string;
      agentId: string;
      title: string;
      summary: string;
      options: DecisionOption[];
      detail: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ) => Promise<ApprovalDecisionResult>;
  requestCapabilityGrant?: (
    input: {
      channelId: string;
      taskId?: string;
      rootTaskId?: string;
      runId: string;
      agentId: string;
      title: string;
      summary: string;
      options: DecisionOption[];
      detail: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ) => Promise<ApprovalDecisionResult>;
  onCapabilityGranted?: (event: {
    runId: string;
    channelId: string;
    taskId?: string;
    rootTaskId?: string;
    agentId: string;
    capability: PartnerCapabilityKey;
    capabilityLabel: string;
    unlockedTools: string[];
    needsSessionRefresh: boolean;
    nextStep?: string;
  }) => void;
  toolSecretStore?: MicroToolSecretStore;
  onEscalateToBoss?: (params: {
    rootTaskId: string;
    taskId?: string;
    ownerAgentId: string;
    title: string;
    summary: string;
    attempted?: string[];
    options?: DecisionOption[];
    questionKind?: DecisionQuestionKind;
    recommendation?: string;
    reversibility?: DecisionReversibility;
    preferenceKey?: string;
  }) => unknown;
  onMatterChanged?: (channelId: string) => void;
  onSubtaskSkipped?: (taskId: string, channelId: string, reason: string) => void;
  listRunningAgentCounts: () => Record<string, number>;
  getPartnerCapabilities?: (agents: readonly AgentProfile[]) => Record<string, PartnerCapabilityProfile>;
  onExecuteGroupRelay?: (params: {
    fromAgentId: string;
    fromChannelId: string;
    toAgentId: string;
    message: string;
    handoffSummary?: string;
    activeRelay?: RelayRuntimeContext;
    rootHumanMessageId?: string;
  }) => Promise<unknown>;
  onSetExternalReplyMode?: (params: {
    runId: string;
    channelId: string;
    mode: ConnectorReplyMode;
    reason?: string;
  }) => void;
  onConnectorQrBegin?: (params: { platform: "feishu" | "dingtalk" | "wechat"; feishuRegion?: "feishu" | "lark" }) => Promise<unknown>;
  onConnectorQrPoll?: (params: { sessionId: string; agentId: string; label?: string }) => Promise<unknown>;
  onConnectorUpsert?: (input: PartnerConnectorUpsertInput) => Promise<PartnerConnectorRecord>;
  onConnectorTest?: (params: {
    bindingId?: string;
    endpointId?: string;
    platform?: ConnectorPlatform;
    config?: Record<string, unknown>;
    secrets?: ConnectorSecretPayload;
    externalAppId?: string;
  }) => Promise<ConnectorVerifyResult>;
  onConnectorDelete?: (bindingId: string) => Promise<{ ok: boolean }>;
  onConnectorSyncChats?: (params: { agentId?: string; endpointId?: string }) => Promise<{ discoveredCount: number; changedCount: number }>;
  onConnectorUpdateBinding?: (params: {
    bindingId: string;
    enabled?: boolean;
    modes?: string[];
    scope?: Record<string, unknown>;
    outboundPolicy?: string;
    relayPolicy?: Record<string, unknown>;
    triagePolicy?: Record<string, unknown>;
  }) => Promise<unknown>;
  onFeishuWorkspaceStatus?: (params: { agentId?: string; endpointId?: string }) => Promise<unknown>;
  onFeishuDocRead?: (params: {
    agentId?: string;
    endpointId?: string;
    urlOrToken: string;
    kind?: "auto" | "docx" | "doc" | "wiki" | "sheet" | "bitable" | "file" | "folder";
    authMode?: "auto" | "user" | "bot";
    maxChars?: number;
    tableId?: string;
    viewId?: string;
    sheetId?: string;
    range?: string;
    pageSize?: number;
    maxRecords?: number;
    pageToken?: string;
    fieldNames?: string[];
    filter?: Record<string, unknown>;
    sort?: Array<{ field_name: string; desc?: boolean }>;
    allowUserIdentity?: boolean;
  }) => Promise<unknown>;
  onFeishuDocSearch?: (params: {
    agentId?: string;
    endpointId?: string;
    query: string;
    docsTypes?: string[];
    count?: number;
    offset?: number;
  }) => Promise<unknown>;
  onFeishuWikiList?: (params: {
    agentId?: string;
    endpointId?: string;
    spaceId?: string;
    parentNodeToken?: string;
    pageSize?: number;
    authMode?: "auto" | "user" | "bot";
  }) => Promise<unknown>;
  onFeishuDriveList?: (params: {
    agentId?: string;
    endpointId?: string;
    folderToken?: string;
    pageSize?: number;
    authMode?: "auto" | "user" | "bot";
  }) => Promise<unknown>;
  onFeishuOAuthBegin?: (params: {
    agentId?: string;
    endpointId?: string;
    scopes?: string[];
    includeDefaultDocScopes?: boolean;
  }) => Promise<unknown>;
  onFeishuOAuthPoll?: (params: { sessionId: string }) => Promise<unknown>;
  onFeishuBridgeSync?: (params: {
    agentId: string;
    target: "lark_cli" | "lark_mcp" | "both";
    endpointId?: string;
    profileName?: string;
    bindToAgentId?: string;
  }) => Promise<unknown>;
  onGitHubStatus?: (params: { endpointId?: string }) => Promise<unknown>;
  onGitHubRepoList?: (params: { endpointId?: string; query?: string; perPage?: number; page?: number }) => Promise<unknown>;
  onGitHubIssueList?: (params: {
    endpointId?: string;
    repo: string;
    state?: "open" | "closed" | "all";
    labels?: string[];
    perPage?: number;
    includePullRequests?: boolean;
  }) => Promise<unknown>;
  onGitHubIssueRead?: (params: {
    endpointId?: string;
    repo: string;
    issueNumber: number;
    includeComments?: boolean;
    maxComments?: number;
  }) => Promise<unknown>;
  onGitHubPrRead?: (params: {
    endpointId?: string;
    repo: string;
    pullNumber: number;
    includeFiles?: boolean;
    maxFiles?: number;
  }) => Promise<unknown>;
  onGitHubIssueSearch?: (params: {
    endpointId?: string;
    query: string;
    repo?: string;
    perPage?: number;
  }) => Promise<unknown>;
  onGitHubIssueComment?: (params: {
    endpointId?: string;
    repo: string;
    issueNumber: number;
    body: string;
  }) => Promise<unknown>;
  onGitHubIssueCreate?: (params: {
    endpointId?: string;
    repo: string;
    title: string;
    body?: string;
    labels?: string[];
  }) => Promise<unknown>;
  onGitHubWatchersChanged?: () => void;
  onGitHubWatcherPollNow?: (watcherId: string) => Promise<{ triggered: number; seeded: boolean; error?: string }>;
  browser?: ControlledBrowserManager;
  getRunAbortSignal?: (runId: string) => AbortSignal | undefined;
  onToolChanged?: (toolId: string) => void;
  onScheduleTriggered?: () => void;
  onWatchersChanged?: () => void;
  onWatcherScanNow?: (watcherId: string) => number;
  onMcpServerTest?: (params: Record<string, unknown>) => Promise<{
    ok: boolean;
    latencyMs: number;
    tools: { name: string; description?: string }[];
    message: string;
  }>;
  onMcpServerDelete?: (id: string) => Promise<{ deleted: boolean }>;
}

interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

const MCP_READ_ONLY_TOOLS = new Set([
  "team_list_agents",
  "team_get_task",
  "team_read_mail",
  "artifact_list",
  "artifact_read",
  "shared_workspace_list",
  "matter_doc_list",
  "matter_doc_read",
  "memory_search",
  "partner_list_channel_threads",
  "partner_search_channel_history",
  "keyline_list_tools",
  "keyline_inspect_tool_package",
  "schedule_list",
  "watcher_list",
  "quick_action_list",
  "project_list",
  "project_wiki_list",
  "project_wiki_read",
  "project_wiki_search",
  "skill_list",
  "skill_read",
  "mcp_server_list",
  "mcp_server_test",
  "connector_list",
  "connector_list_chats",
  "connector_test",
  "feishu_workspace_status",
  "feishu_doc_read",
  "feishu_doc_search",
  "feishu_wiki_list",
  "feishu_drive_list",
  "feishu_oauth_begin",
  "feishu_oauth_poll",
  "github_connections_status",
  "github_repo_list",
  "github_issue_list",
  "github_issue_read",
  "github_pr_read",
  "github_issue_search",
  "github_watcher_list",
  "external_group_set_reply_mode",
  "browser_list_tabs",
  "browser_snapshot",
  "browser_screenshot",
  "browser_diagnostics",
]);

const MCP_OPEN_WORLD_TOOLS = new Set([
  "external_group_relay",
  "keyline_run_tool",
  "browser_open",
  "browser_switch_tab",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_navigate",
  "browser_request_takeover",
  "browser_close",
]);

function annotateKeylineMcpTool(tool: McpToolDescriptor): McpToolDescriptor {
  if (tool.annotations) return tool;
  if (MCP_READ_ONLY_TOOLS.has(tool.name)) {
    return {
      ...tool,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    };
  }
  return {
    ...tool,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: MCP_OPEN_WORLD_TOOLS.has(tool.name),
    },
  };
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_KLTOOL_ARCHIVE_BYTES = 32 * 1024 * 1024;

function isPathInside(root: string, candidate: string): boolean {
  try {
    const resolvedRoot = realpathSync(root);
    const resolvedTarget = realpathSync(candidate);
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep);
  } catch {
    return false;
  }
}

function resolveGrantPath(grant: McpRunGrant, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return resolve(grant.cwd, trimmed);
}

function resolveToolPackageSource(
  grant: McpRunGrant,
  args: Record<string, unknown>,
): { kind: "directory"; sourceDir: string; displayPath: string } | { kind: "archive"; data: Buffer; displayPath?: string } {
  if (typeof args.sourceDir === "string" && args.sourceDir.trim()) {
    const resolvedDir = resolveGrantPath(grant, args.sourceDir);
    if (!existsSync(resolvedDir)) {
      throw new Error(`找不到指定的微工具文件夹：${resolvedDir}`);
    }
    return { kind: "directory", sourceDir: resolvedDir, displayPath: resolvedDir };
  }
  if (typeof args.archivePath === "string" && args.archivePath.trim()) {
    const resolvedFile = resolveGrantPath(grant, args.archivePath);
    if (!existsSync(resolvedFile)) {
      throw new Error(`找不到指定的 .kltool 插件包文件：${resolvedFile}`);
    }
    const stat = statSync(resolvedFile);
    if (!stat.isFile()) {
      throw new Error(`指定路径不是有效的插件包文件：${resolvedFile}`);
    }
    if (stat.size <= 0 || stat.size > MAX_KLTOOL_ARCHIVE_BYTES) {
      throw new Error(".kltool 文件为空或超出 32 MiB 大小限制。");
    }
    return { kind: "archive", data: readFileSync(resolvedFile), displayPath: resolvedFile };
  }
  if (typeof args.archiveBase64 === "string" && args.archiveBase64.trim()) {
    const data = Buffer.from(args.archiveBase64.trim(), "base64");
    if (data.length === 0 || data.length > MAX_KLTOOL_ARCHIVE_BYTES) {
      throw new Error(".kltool 包内容为空或超出 32 MiB 大小限制。");
    }
    return { kind: "archive", data };
  }
  throw new Error("请提供 sourceDir（本地插件目录）、archivePath（.kltool 文件路径）或 archiveBase64。");
}

function requiresToolImportApproval(
  preview: KltoolImportPreview,
  existing: ToolRegistryRecord | undefined,
  agentId: string,
): boolean {
  if (preview.riskLevel === "elevated") return true;
  if ((preview.exec?.scripts?.length ?? 0) > 0 || (preview.exec?.commands?.length ?? 0) > 0) return true;
  if (preview.isUpgrade && existing && existing.authorAgentId !== agentId) return true;
  return false;
}

function formatToolImportApprovalReason(preview: KltoolImportPreview): string {
  const parts: string[] = [];
  parts.push(
    preview.isUpgrade
      ? `升级现有工具（v${preview.existingVersion ?? "?"} → v${preview.version}）`
      : `全新安装工具（v${preview.version}）`,
  );
  if (preview.permissions.length > 0) {
    parts.push(`申请权限：${preview.permissions.join("、")}`);
  } else {
    parts.push("申请权限：标准沙盒");
  }
  if (preview.exec?.scripts?.length) {
    parts.push(`包内脚本白名单：${preview.exec.scripts.join("、")}`);
  }
  if (preview.exec?.commands?.length) {
    parts.push(`外部命令白名单：${preview.exec.commands.join("、")}`);
  }
  parts.push(`包内文件：${preview.fileCount} 个${preview.checksumVerified ? " · SHA-256 校验通过" : ""}`);
  return parts.join("；");
}

function buildToolCardSnippet(tool: Pick<ToolRegistryRecord, "id" | "slug" | "title" | "description" | "version">, actionLabel = "打开工具") {
  const toolUrl = `keyline://tool/${tool.id}`;
  const card = {
    type: "action",
    title: tool.title,
    ...(tool.description ? { description: tool.description } : {}),
    badge: `v${tool.version}`,
    actions: [
      { label: actionLabel, href: toolUrl, tone: "primary" },
    ],
  };
  const cardSnippet = `\`\`\`keyline-card\n${JSON.stringify(card)}\n\`\`\``;
  return { toolUrl, cardSnippet };
}

function parseTimeOfDay(raw?: string): { hour: number; minute: number } | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return undefined;
  }
  return { hour, minute };
}

function resolveBridgeScript(): string {
  const besideRunner = resolve(fileURLToPath(new URL("./mcp-stdio-bridge.mjs", import.meta.url)));
  if (existsSync(besideRunner)) return besideRunner;
  const bundled = resolve(process.cwd(), "src-tauri", "runtime-dist", "mcp-stdio-bridge.mjs");
  if (existsSync(bundled)) return bundled;
  const sibling = resolve(fileURLToPath(new URL("../../runtime/mcp-stdio-bridge.mjs", import.meta.url)));
  if (existsSync(sibling)) return sibling;
  return besideRunner;
}

export class LocalMcpBridge {
  private readonly store: AgentStore;
  private readonly callbacks: McpBridgeCallbacks;
  private readonly grants = new Map<string, McpRunGrant>();
  private server?: Server;
  private port?: number;
  private starting?: Promise<string>;

  constructor(store: AgentStore, callbacks: McpBridgeCallbacks) {
    this.store = store;
    this.callbacks = callbacks;
  }

  async ensureStarted(): Promise<string> {
    if (this.port) return `http://127.0.0.1:${this.port}/mcp`;
    if (this.starting) return this.starting;
    this.starting = new Promise<string>((resolveUrl, reject) => {
      const server = createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("无法绑定本地 MCP 服务端口。"));
          return;
        }
        this.server = server;
        this.port = address.port;
        resolveUrl(`http://127.0.0.1:${address.port}/mcp`);
      });
    });
    return this.starting;
  }

  async issueToken(input: Omit<McpRunGrant, "token">) {
    const url = await this.ensureStarted();
    const token = randomBytes(24).toString("hex");
    this.grants.set(token, { ...input, token });
    const bridgeScript = resolveBridgeScript();
    return {
      url,
      token,
      stdioBridgeCommand: process.execPath,
      stdioBridgeArgs: [bridgeScript],
    };
  }

  revokeToken(token: string) {
    this.grants.delete(token);
  }

  revokeRun(runId: string) {
    for (const [token, grant] of this.grants) {
      if (grant.runId === runId) this.grants.delete(token);
    }
  }

  refreshRunGrantAgent(runId: string, agent: AgentProfile) {
    for (const grant of this.grants.values()) {
      if (grant.runId === runId) {
        grant.agent = agent;
      }
    }
  }

  async close() {
    this.grants.clear();
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    this.starting = undefined;
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST" || (req.url && req.url !== "/mcp")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const auth = req.headers.authorization ?? "";
    const match = /^Bearer\s+([a-f0-9]{32,128})$/i.exec(auth.trim());
    const grant = match ? this.grants.get(match[1]!) : undefined;
    if (!grant) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > MAX_BODY_BYTES) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          return;
        }
        chunks.push(buf);
      }
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid request stream" }));
      return;
    }

    let packet: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      packet = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    const { id, method, params = {} } = packet;
    if (method === "notifications/initialized" || id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    try {
      const result = await this.handleRpc(grant, String(method ?? ""), params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: errorMessage(error) },
      }));
    }
  }

  private toolsForGrant(grant: McpRunGrant): McpToolDescriptor[] {
    const policy = grant.agent.mcpPolicy;
    const tools: McpToolDescriptor[] = [];

    if (policy.team) {
      tools.push(
        {
          name: "team_list_agents",
          description: "List agents in the current channel/team with their roleTitle, specialties, bound skills, external MCP servers, IM connectors, runtime engine health/rate-limit status, and active load.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: "team_create_task",
          description: "Create a collaborative task in this channel, assign an agent and optional reviewer, and declare upstream dependencies.",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string" },
              text: { type: "string" },
              assigneeAgentId: { type: "string" },
              reviewerAgentId: { type: "string" },
              dependsOnTaskIds: { type: "array", items: { type: "string" } },
              workspaceMode: { type: "string", enum: ["shared", "isolated_dir", "git_worktree"] },
              priority: { type: "integer" },
            },
            required: ["title", "text"],
            additionalProperties: false,
          },
        },
        {
          name: "team_get_task",
          description: "Get task status, dependencies, review history, and result artifacts.",
          inputSchema: {
            type: "object",
            properties: { taskId: { type: "string" } },
            required: ["taskId"],
            additionalProperties: false,
          },
        },
        {
          name: "team_send_mail",
          description: "Send an asynchronous message (question, answer, handoff, delegate, status) to another agent or broadcast in the channel.",
          inputSchema: {
            type: "object",
            properties: {
              toAgentId: { type: "string" },
              taskId: { type: "string" },
              kind: { type: "string", enum: ["delegate", "question", "answer", "handoff", "review_request", "status"] },
              subject: { type: "string" },
              body: { type: "string" },
              artifactIds: { type: "array", items: { type: "string" } },
              hopCount: { type: "integer" },
              autoWake: { type: "boolean" },
            },
            required: ["kind", "subject", "body"],
            additionalProperties: false,
          },
        },
        {
          name: "team_read_mail",
          description: "Read mailbox messages addressed to this agent in the current channel.",
          inputSchema: {
            type: "object",
            properties: {
              unreadOnly: { type: "boolean" },
              markRead: { type: "boolean" },
              limit: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "team_handoff",
          description: "Perform an explicit structured handoff of context and artifacts to another specialist agent, logged on the Matter timeline.",
          inputSchema: {
            type: "object",
            properties: {
              toAgentId: { type: "string" },
              taskId: { type: "string" },
              rootTaskId: { type: "string" },
              subject: { type: "string" },
              summary: { type: "string" },
              nextAction: { type: "string" },
              artifactIds: { type: "array", items: { type: "string" } },
              autoWake: { type: "boolean" },
            },
            required: ["toAgentId", "subject", "summary"],
            additionalProperties: false,
          },
        },
        {
          name: "team_plan_subtasks",
          description: "Split the current Matter into ordered/parallel subtasks with explicit DAG dependencies (dependsOnKeys) and collaborator assignments.",
          inputSchema: {
            type: "object",
            properties: {
              rootTaskId: { type: "string" },
              bossSummary: { type: "string" },
              steps: {
                type: "array",
                minItems: 1,
                maxItems: 16,
                items: {
                  type: "object",
                  properties: {
                    key: { type: "string" },
                    title: { type: "string" },
                    text: { type: "string" },
                    assigneeAgentId: { type: "string" },
                    reviewerAgentId: { type: "string" },
                    dependsOnKeys: { type: "array", items: { type: "string" } },
                    priority: { type: "integer" },
                  },
                  required: ["key", "title", "text"],
                  additionalProperties: false,
                },
              },
            },
            required: ["steps"],
            additionalProperties: false,
          },
        },
        {
          name: "team_retry_subtask",
          description: "Owner recovery tool: retry a blocked or failed subtask with improved instructions, or reassign it to another specialist.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              feedback: { type: "string" },
              reassignToAgentId: { type: "string" },
              bossSummary: { type: "string" },
            },
            required: ["taskId", "feedback"],
            additionalProperties: false,
          },
        },
        {
          name: "team_skip_subtask",
          description: "Owner recovery/cleanup tool: mark a non-running failed, interrupted, stopped, or obsolete subtask as skipped/closed (e.g. when superseded by a newer subtask or handled directly by the Lead Owner), unblocking any downstream DAG dependencies.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              reason: { type: "string" },
            },
            required: ["taskId", "reason"],
            additionalProperties: false,
          },
        },
      );
      if (grant.role === "reviewer" || grant.role === "leader") {
        tools.push({
          name: "team_submit_review",
          description: "Submit a formal review verdict (approved, changes_requested, or escalated) for a task under review.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              verdict: { type: "string", enum: ["approved", "changes_requested", "escalated"] },
              summary: { type: "string" },
              issues: { type: "array", items: { type: "string" } },
            },
            required: ["taskId", "verdict", "summary"],
            additionalProperties: false,
          },
        });
      }
    }

    if (policy.team || grant.rootTaskId) {
      tools.push({
        name: "team_escalate_to_boss",
        description: "Escalate a blocked Matter or major irreversible trade-off to the Boss with 1 clean structured Decision Card. Follow the upward-management hierarchy: prefer `questionKind='judgment'` (Yes/No on 1 clear recommendation), then `questionKind='choice'` (2-3 crisp options with 1 `recommended: true`), and rarely `'input'`. Include `preferenceKey` & option `preferenceRule` when reusable so the Boss can tick '记住此偏好' once. IMPORTANT: After calling this tool, briefly summarize what needs confirmation and FINISH your turn immediately — Keyline will automatically wake you once the Boss clicks.",
        inputSchema: {
          type: "object",
          properties: {
            rootTaskId: { type: "string" },
            taskId: { type: "string" },
            title: { type: "string", description: "Concise decision headline (<= 60 chars)." },
            summary: { type: "string", description: "Brief context and why human sign-off is needed." },
            questionKind: {
              type: "string",
              enum: ["judgment", "choice", "input"],
              description: "Prefer 'judgment' (Yes/No on your recommended plan), then 'choice' (2-3 options with 1 recommended), rarely 'input'.",
            },
            recommendation: {
              type: "string",
              description: "1 crisp sentence stating your recommended option and why.",
            },
            reversibility: {
              type: "string",
              enum: ["two_way", "one_way"],
              description: "Whether the action is reversible ('two_way') or irreversible/high-impact ('one_way').",
            },
            preferenceKey: {
              type: "string",
              description: "Optional stable snake_case memory key (e.g. 'pref_pr_split_style') if this choice can be remembered for future tasks.",
            },
            attempted: { type: "array", items: { type: "string" } },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string", description: "Concise button text (<= 14 chars; put longer explanation in description)." },
                  description: { type: "string", description: "1-line trade-off or impact note shown visibly on the card." },
                  tone: { type: "string", enum: ["primary", "default", "destructive"] },
                  recommended: { type: "boolean", description: "Set true on the single option you recommend." },
                  preferenceRule: { type: "string", description: "Optional durable rule sentence saved to memory if the Boss selects '记住此偏好'." },
                },
                required: ["id", "label"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "summary"],
          additionalProperties: false,
        },
      });
    }

    if (!grant.rootTaskId && (grant.externalTrustScope ?? "owner") === "owner") {
      tools.push({
        name: "boss_ask_decision",
        description: "Pop 1 lightweight structured Decision Card (prefer Judgment Yes/No, then Choice with 1 recommended option) directly above the user's chat composer when you truly encounter an irreversible action or real trade-off that cannot be resolved from files/memory. Blocks until the user clicks an option and returns their choice immediately in this turn. Do NOT use for trivial Q&A or reversible small defaults (just proceed with sensible defaults and state your assumption in 1 sentence).",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Concise decision headline (<= 60 chars)." },
            summary: { type: "string", description: "Short context explaining the decision point." },
            questionKind: {
              type: "string",
              enum: ["judgment", "choice", "input"],
              description: "Prefer 'judgment' (Yes/No), then 'choice' (2-3 options with 1 recommended).",
            },
            recommendation: {
              type: "string",
              description: "1 crisp sentence explaining which option you recommend and why.",
            },
            reversibility: {
              type: "string",
              enum: ["two_way", "one_way"],
            },
            preferenceKey: {
              type: "string",
              description: "Optional snake_case key if the user's choice is a reusable preference.",
            },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string", description: "Concise button text (<= 14 chars; put longer explanation in description)." },
                  description: { type: "string" },
                  tone: { type: "string", enum: ["primary", "default", "destructive"] },
                  recommended: { type: "boolean" },
                  preferenceRule: { type: "string" },
                },
                required: ["id", "label"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "summary"],
          additionalProperties: false,
        },
      });
    }

    if ((grant.externalTrustScope ?? "owner") === "owner") {
      tools.push({
        name: "boss_request_secret",
        description: [
          "Pop Keyline's native password-masked Blind Secret Input card directly above the user's composer so the user can enter a confidential token, API key, password, or credential WITHOUT exposing it in chat history or LLM context.",
          "Keyline's Rust desktop host writes the submitted secret directly to OS Keychain and returns ONLY `{ status: 'saved', configured: true, savedFieldIds }` (zero secret bytes ever enter the model context, SQLite, or logs).",
          "ALWAYS call this tool whenever the user needs to enter a secret. NEVER open Terminal.app, NEVER create .command/shell/osascript/swift prompt scripts, NEVER run interactive `security add-generic-password`, NEVER tell the user to manually open Keychain Access, and NEVER ask them to paste secrets in chat.",
          "Supports 4 targets: `tool_secret` (preferred for Keyline micro-tools with `secrets` permission reading `ctx.secrets`), `keychain_generic` (for legacy tools/CLIs reading a named OS Keychain service + account, e.g. service='Mofli Deskpet Stats', account='deskpet-stats'), `mcp_secret` (external MCP server env/header secrets), and `connector_secret` (connector credentials).",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Concise headline (<= 60 chars), e.g. '配置 Mofli 官网下载统计令牌'." },
            summary: { type: "string", description: "1-2 clear sentences explaining what this secret is for and where the user can copy it from." },
            targetKind: {
              type: "string",
              enum: ["tool_secret", "keychain_generic", "mcp_secret", "connector_secret"],
              description: "Destination where Keyline Desktop writes the secret directly into OS Keychain.",
            },
            toolId: { type: "string", description: "Required when targetKind='tool_secret': installed micro-tool ID or slug." },
            projectId: { type: "string", description: "Optional TaskProject ID for `project_bound` micro-tools." },
            service: { type: "string", description: "Required when targetKind='keychain_generic': OS Keychain item/service name." },
            account: { type: "string", description: "Required when targetKind='keychain_generic': OS Keychain account name." },
            mcpServerId: { type: "string", description: "Required when targetKind='mcp_secret': registered MCP server ID or name." },
            endpointId: { type: "string", description: "Required when targetKind='connector_secret': connector endpoint ID or binding ID." },
            fields: {
              type: "array",
              description: "1 to 8 password-masked input fields shown in the approval dock (use 1 field for `keychain_generic`).",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "Stable field key (e.g. 'stats_token', 'OPENAI_API_KEY', 'appSecret')." },
                  label: { type: "string", description: "Human-readable field label shown above the password box." },
                  placeholder: { type: "string", description: "Optional placeholder hint (never include real secret values)." },
                  hint: { type: "string", description: "Optional 1-line helper text." },
                  required: { type: "boolean", description: "Default true." },
                  targetKey: { type: "string", description: "Optional storage key name (defaults to `id`)." },
                  mcpFieldKind: { type: "string", enum: ["env", "header"], description: "Only for targetKind='mcp_secret' (default 'env')." },
                },
                required: ["id", "label"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "summary", "targetKind", "fields"],
          additionalProperties: false,
        },
      });
      tools.push({
        name: "boss_request_capability",
        description: [
          "Request the owner's one-click approval to enable a missing Keyline host capability on this partner (`extensions`, `partner_admin`, `team`, or `memory_write`) whenever the owner's request requires tools not currently enabled for this partner.",
          "Pops a native Keyline approval card (approvable in BOTH Keyline Desktop and Feishu/IM owner chats). Once approved, Keyline persists the permission immediately and automatically refreshes the session with the newly unlocked tools to finish the owner's request.",
          "ALWAYS call this FIRST when you lack `extensions` (Keyline micro-tool dev/install/run) or other required host capabilities. NEVER silently downgrade a requested Keyline micro-tool into a standalone HTML page, external script, or ZIP archive, and NEVER blame Feishu/channel type for a disabled partner permission.",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            capability: {
              type: "string",
              enum: ["extensions", "partner_admin", "team", "memory_write"],
              description: "The missing Keyline host capability to request: 'extensions' (micro-tools & extensions), 'partner_admin' (partners, connectors, skills, external MCP), 'team' (cross-partner collaboration), or 'memory_write' (long-term memory writes).",
            },
            reason: {
              type: "string",
              description: "1-2 clear, plain-language sentences explaining what the owner asked for and why enabling this capability is required.",
            },
            nextStep: {
              type: "string",
              description: "Optional concise description of what you will immediately do once the owner clicks approve (e.g. '为你开发并原生安装「我的待办台账」Keyline 小工具').",
            },
            toolId: {
              type: "string",
              description: "Optional micro-tool ID or slug when `capability='extensions'` is already enabled on the partner but a specific tool is blocked by the partner's extensionIds whitelist.",
            },
          },
          required: ["capability", "reason"],
          additionalProperties: false,
        },
      });
    }

    if (!grant.taskId) {
      tools.push({
        name: "matter_create",
        description: "Start 1 tracked background Task/Matter when the user asks for substantive, multi-step, long-running, or deliverable-producing work (e.g. generating/editing video or audio, writing/refactoring code, deep research, batch processing, or multi-partner collaboration). Defaults ownerAgentId to yourself unless another partner is clearly better suited. Do NOT call for quick Q&A.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Concise task title shown on the Task card." },
            brief: { type: "string", description: "Complete, self-contained instructions, context, and expected deliverables." },
            ownerAgentId: { type: "string", description: "Optional lead owner agent ID; omit to assign yourself (or auto-route when acting as coordinator)." },
            projectId: { type: "string", description: "Optional TaskProject ID from the active projects list if this task belongs to a specific project/space." },
            collaboratorAgentIds: { type: "array", items: { type: "string" } },
            bossSummary: { type: "string", description: "1-line calm status summary shown on the inline task card." },
          },
          required: ["title", "brief"],
          additionalProperties: false,
        },
      });
    }

    if (policy.artifacts) {
      tools.push(
        {
          name: "artifact_list",
          description: "List artifacts produced in the current channel, across the entire current Matter (including sibling subtasks), or by a specific task.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              rootTaskId: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "artifact_read",
          description: "Read UTF-8 text contents from an artifact by ID.",
          inputSchema: {
            type: "object",
            properties: {
              artifactId: { type: "string" },
              offset: { type: "integer" },
              length: { type: "integer" },
            },
            required: ["artifactId"],
            additionalProperties: false,
          },
        },
        {
          name: "artifact_materialize",
          description: "Save any authorized artifact (including binary ZIP, PDF, images, or sibling-task deliverables) directly into your local workspace (cwd, inputs, or shared Matter folder) so you can inspect, unzip, or verify it without asking the user to manually download files.",
          inputSchema: {
            type: "object",
            properties: {
              artifactId: { type: "string" },
              destPath: { type: "string", description: "Optional relative destination path inside the chosen scope (defaults to artifact filename)." },
              scope: { type: "string", enum: ["cwd", "inputs", "shared"], description: "Target directory: 'cwd' (default), 'inputs', or 'shared' (shared across all subtasks in the Matter)." },
            },
            required: ["artifactId"],
            additionalProperties: false,
          },
        },
        {
          name: "shared_workspace_list",
          description: "List files currently stored in the Matter's shared exchange workspace directory across all collaborating agents.",
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: "artifact_publish",
          description: "Publish a file created inside the task workspace, outputs directory, or shared Matter directory as a shared Keyline artifact.",
          inputSchema: {
            type: "object",
            properties: {
              path: { type: "string" },
              name: { type: "string" },
              mimeType: { type: "string" },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
        {
          name: "matter_doc_list",
          description: "List versioned Markdown documents (Plan, review.md, spec.md, etc.) attached to the current channel or Matter.",
          inputSchema: {
            type: "object",
            properties: {
              rootTaskId: { type: "string" },
              kind: { type: "string", enum: ["plan", "review", "spec", "doc"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "matter_doc_read",
          description: "Read the full content and revision metadata of a Plan or Matter document by documentId or docKey.",
          inputSchema: {
            type: "object",
            properties: {
              documentId: { type: "string" },
              docKey: { type: "string" },
              rootTaskId: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "matter_doc_write",
          description: "Create or update a versioned Markdown document (e.g. docKey='plan' with kind='plan' for the sidebar Plan, or docKey='review.md' with kind='review') that immediately surfaces in the Boss's chat stream and right-hand Document Sidebar.",
          inputSchema: {
            type: "object",
            properties: {
              docKey: { type: "string", description: "Stable document key such as 'plan', 'review.md', or 'spec.md'." },
              title: { type: "string" },
              kind: { type: "string", enum: ["plan", "review", "spec", "doc"] },
              format: { type: "string", enum: ["markdown", "text", "json"] },
              content: { type: "string" },
              status: {
                type: "string",
                enum: ["draft", "proposed", "approved", "changes_requested", "archived"],
                description: "Approval statuses ('proposed', 'approved', 'changes_requested') apply only to kind='plan'; omit status for review/spec/doc documents.",
              },
              summary: { type: "string", description: "Short revision change note." },
              baseRevision: { type: "integer", description: "Optional optimistic concurrency revision check." },
              rootTaskId: { type: "string" },
            },
            required: ["docKey", "title", "content"],
            additionalProperties: false,
          },
        },
      );
    }

    if (grant.rootTaskId) {
      tools.push({
        name: "matter_report_handoff",
        description: "Report a self-contained closing/handoff brief right before finishing your Matter turn so the Boss can verify key outcomes and act in 1 click without scrolling up.",
        inputSchema: {
          type: "object",
          properties: {
            rootTaskId: { type: "string", description: "Optional top-level Matter ID (defaults to current Matter)." },
            currentState: { type: "string", description: "One crisp, complete conclusion sentence stating what succeeded or what is blocked (<= 80 chars)." },
            readiness: {
              type: "string",
              enum: ["ready_to_close", "needs_next_step", "blocked"],
              description: "Whether the Boss can safely close this task now, or should trigger a follow-up step.",
            },
            readinessReason: { type: "string", description: "Optional short action/blocker note ONLY when blocked or needing specific input (do NOT repeat currentState)." },
            highlights: {
              type: "array",
              description: "2-4 crisp structured facts, verification results, deliverables, or blockers (versions, commits, test outcomes, remaining items) so the Boss can verify everything at a glance.",
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "Short 2-8 char label (e.g. '源码核对', '单测结果', '待完成')." },
                  value: { type: "string", description: "Concrete key fact, result, or blocker (<= 80 chars)." },
                  status: { type: "string", enum: ["done", "pending", "warn", "info"] },
                  href: { type: "string", description: "Optional clickable keyline:// or https:// link for this item." },
                },
                required: ["label", "value"],
                additionalProperties: false,
              },
            },
            nextActions: {
              type: "array",
              description: "0-3 genuinely useful one-click actions (do NOT invent filler buttons; use kind='open_link' + href whenever the next step is opening a Keyline partner session, tool, artifact, or URL).",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string", description: "Short action button label (<= 20 chars)." },
                  description: { type: "string" },
                  kind: { type: "string", enum: ["followup", "review", "open_link", "close", "wait"] },
                  prompt: { type: "string", description: "Self-contained follow-up instruction sent when clicked (for followup/review)." },
                  href: { type: "string", description: "Target keyline:// deeplink or https:// URL when kind='open_link'." },
                  targetAgentId: { type: "string" },
                  tone: { type: "string", enum: ["primary", "default"] },
                },
                required: ["label", "kind"],
                additionalProperties: false,
              },
            },
            riskFlags: {
              type: "array",
              items: { type: "string" },
              description: "Optional short risk/uncertainty warnings the Boss truly needs to verify before closing.",
            },
          },
          required: ["currentState", "readiness"],
          additionalProperties: false,
        },
      });
    }

    if (policy.memoryRead) {
      tools.push({
        name: "memory_search",
        description: "Search Keyline long-term memory across global, agent-private, and channel scopes.",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          additionalProperties: false,
        },
      });
    }

    const trustScope = grant.externalTrustScope ?? "owner";
    if (policy.memoryWrite && trustScope === "owner") {
      tools.push(
        {
          name: "memory_propose",
          description: "Save or update a reusable user preference, project path, workflow habit, or durable fact in Keyline's unified cross-engine / cross-channel memory (global, agent-private, or channel scope). Reusing an existing key updates it in place.",
          inputSchema: {
            type: "object",
            properties: {
              scope: { type: "string", enum: ["agent", "channel", "global"] },
              key: { type: "string" },
              value: { type: "string" },
            },
            required: ["key", "value"],
            additionalProperties: false,
          },
        },
        {
          name: "memory_forget",
          description: "Delete/forget an outdated or user-retracted entry from Keyline's unified long-term memory.",
          inputSchema: {
            type: "object",
            properties: {
              scope: { type: "string", enum: ["agent", "channel", "global"] },
              key: { type: "string" },
            },
            required: ["key"],
            additionalProperties: false,
          },
        },
      );
    }

    const hasExternalScope = Boolean(grant.externalLink)
      || this.store.connectors.listBindingsForAgent(grant.agentId).length > 0
      || this.store.connectors.listChannelLinksForAgent(grant.agentId).length > 0;
    if (hasExternalScope) {
      tools.push(
        {
          name: "partner_list_channel_threads",
          description: "List this partner's independent conversations across Keyline desktop and connected external platforms (Feishu, DingTalk, WeChat, WeCom, Reddit, Webhook).",
          inputSchema: {
            type: "object",
            properties: {
              platform: { type: "string", enum: ["desktop", "feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "partner_search_channel_history",
          description: "Search this partner's chat history across its independent platform conversations when needed. Cross-channel lookups from external group chats require owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Keyword or phrase to search for; leave empty for most recent turns." },
              platform: { type: "string", enum: ["desktop", "feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              channelId: { type: "string", description: "Optional specific channelId from partner_list_channel_threads." },
              includeOtherChannels: { type: "boolean", description: "Set true to search channels other than the current conversation." },
              limit: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
      );
    }

    if (grant.externalLink?.sourceKind === "group" && grant.externalInboundMessageId && this.callbacks.onSetExternalReplyMode) {
      tools.push({
        name: "external_group_set_reply_mode",
        description: grant.externalSupportsThreads
          ? "Choose how this turn's final reply should be posted in the external group chat: 'reply_message' directly quote-replies to the triggering message on the main group timeline; 'reply_in_thread' opens or continues a topic/thread attached to the triggering message (best for long/detailed answers or deep discussions so the main group stays clean); 'new_topic' posts a brand-new standalone top-level message/topic directly to the group without quoting the triggering message."
          : "Choose how this turn's final reply should be posted in the external group chat: 'reply_message' replies directly to the triggering message; 'new_topic' posts a standalone new message/topic directly to the group without binding to the triggering message.",
        inputSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: grant.externalSupportsThreads
                ? ["reply_message", "reply_in_thread", "new_topic"]
                : ["reply_message", "new_topic"],
              description: "How this turn's final reply should be delivered in the group chat.",
            },
            reason: {
              type: "string",
              description: "Optional brief reason for choosing this reply delivery style.",
            },
          },
          required: ["mode"],
          additionalProperties: false,
        },
      });
    }

    const relayPeers = (grant.sameGroupPeers ?? []).filter((p) => p.canRelayInGroup);
    const hasRelayBudget = grant.relayContext ? grant.relayContext.remainingHops > 0 : true;
    if (grant.externalLink?.sourceKind === "group" && relayPeers.length > 0 && hasRelayBudget && this.callbacks.onExecuteGroupRelay) {
      tools.push({
        name: "external_group_relay",
        description: "Explicitly hand off to another Keyline partner who is in the SAME external group chat by posting an @mention relay message. Bounded by gateway hop limit to prevent loops; prefer team_create_task / team_handoff for silent internal collaboration.",
        inputSchema: {
          type: "object",
          properties: {
            toAgentId: { type: "string", description: "Target peer partner agentId from the same-group peer list." },
            message: { type: "string", description: "Visible message to post in the external group chat when @mentioning the peer partner." },
            handoffSummary: { type: "string", description: "Optional concise context summary passed internally to the peer partner." },
          },
          required: ["toAgentId", "message"],
          additionalProperties: false,
        },
      });
    }

    if (policy.extensions) {
      tools.push(
        {
          name: "keyline_list_tools",
          description: "List Keyline Dual-Use Micro-Tools (builtin extensions, community packages, and agent-authored tools) allowed for this agent, including their JSON Schema inputs. By default returns global tools plus tools belonging to the current task's project (excluding other/archived projects); pass includeAllProjects=true or projectId to override.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              sourceKind: { type: "string", enum: ["builtin", "agent_authored", "community_package", "community_mcp"] },
              projectId: { type: "string", description: "Optional project ID to inspect tools scoped to a specific project; pass 'global' for global-only tools." },
              includeAllProjects: { type: "boolean", description: "When true, include tools from all projects (default false)." },
              includeDisabled: { type: "boolean", description: "When true, also include disabled tools (default false)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "keyline_run_tool",
          description: "Execute a registered Keyline 0-Token Micro-Tool (builtin JSON/Diff/QR or sandboxed user/agent micro-tool) by toolId or slug with structured JSON input.",
          inputSchema: {
            type: "object",
            properties: {
              toolId: { type: "string" },
              input: { type: "object" },
              projectId: { type: "string", description: "Optional TaskProject ID for project_bound tools; defaults to the current task's project." },
            },
            required: ["toolId"],
            additionalProperties: false,
          },
        },
        {
          name: "keyline_inspect_tool_package",
          description: "Inspect and validate a multi-file Keyline micro-tool directory or `.kltool` ZIP/JSON package before installing it. Returns manifest metadata, declared permissions, exec script/command whitelists, SHA-256 verification status, upgrade detection, and riskLevel. Never drive the desktop UI or Finder dialogs to inspect or import tools.",
          inputSchema: {
            type: "object",
            properties: {
              sourceDir: { type: "string", description: "Local directory path containing manifest.json and tool files (absolute, ~/..., or relative to current workspace)." },
              archivePath: { type: "string", description: "Local file path to a .kltool (ZIP v2) or .kltool.json (v1) package." },
              archiveBase64: { type: "string", description: "Optional base64-encoded .kltool archive bytes (prefer sourceDir or archivePath for larger packages)." },
            },
            additionalProperties: false,
          },
        },
      );
      if (trustScope === "owner") {
        tools.push(
          {
            name: "keyline_test_micro_tool",
            description: "Test a Keyline 0-Token Micro-Tool inside Node --permission sandbox with an isolated temporary data directory before saving/installing. Enforces that A2UI `init`/`render` is strictly synchronous (never async / never returns a Promise). Supports BOTH: (1) multi-file package directories via `sourceDir` (including `process:exec` whitelisted scripts/commands, `a2ui` and `schema` modes), and (2) single-file inline drafts via `slug` + `title` + `code`.",
            inputSchema: {
              type: "object",
              properties: {
                sourceDir: { type: "string", description: "Local directory path of a multi-file micro-tool package containing manifest.json (prefer Keyline's global `sourcesRootDir/<slug>`). When provided, `slug`/`title`/`code` are read from the directory." },
                mode: { type: "string", enum: ["auto", "schema", "a2ui"], description: "Optional test mode for `sourceDir` packages: 'auto' (follows manifest.ui), 'a2ui' (tests init/render + optional testAction), or 'schema' (tests headless run(input, ctx))." },
                slug: { type: "string", description: "Lowercase identifier for inline single-file draft testing, e.g. 'csv-to-markdown'" },
                title: { type: "string", description: "Title for inline single-file draft testing" },
                description: { type: "string" },
                ui: { type: "string", enum: ["schema", "a2ui"] },
                inputSchema: { type: "object" },
                permissions: {
                  type: "array",
                  items: { type: "string", enum: ["storage", "secrets", "fs:read", "fs:write", "net:read", "net:write", "clipboard:write", "env:read"] },
                },
                code: { type: "string", description: "ESM JavaScript source for inline single-file command.mjs testing" },
                input: { type: "object", description: "Sample JSON input passed to run(input, ctx) or init(input, ctx)" },
                testAction: {
                  type: "object",
                  description: "Optional A2UI userAction to verify onAction(action, state, ctx) when testing an A2UI panel",
                  properties: {
                    actionName: { type: "string" },
                    sourceComponentId: { type: "string" },
                    dataModel: { type: "object" },
                    context: { type: "object" },
                  },
                  required: ["actionName"],
                },
                timeoutMs: { type: "integer", description: "Optional execution timeout in milliseconds (1000..60000)." },
                waitForUpdateMs: { type: "integer", description: "Optional milliseconds (0..10000) to wait after A2UI init/testAction to collect asynchronous `ctx.update(...)` pushed updates." },
                projectId: { type: "string", description: "Optional project ID whose project context (ctx.project / KEYLINE_PROJECT_CWD) should be injected during sandbox testing; defaults to the current task's project when applicable." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "keyline_save_micro_tool",
            description: [
              "Save or update a verified single-file Keyline 0-Token Micro-Tool (also persists its source files to Keyline's global unified `micro-tool-sources/<slug>/`) so it appears immediately in Keyline's Tools workspace or the target Project's Toolbox.",
              "Read built-in skill `keyline-micro-tools` (its `SKILL.md` or `skill_read(id=\"keyline-micro-tools\")`) first for the full spec, and always run `keyline_test_micro_tool` to verify zero errors. For multi-file packages or tools requiring `process:exec` / `exec.scripts` / `exec.commands`, author the package inside `sourcesRootDir/<slug>/` and install it via `keyline_inspect_tool_package` + `keyline_import_tool_package` instead.",
              "Prefer `ui: \"a2ui\"` for interactive tools (keep layouts minimal and clean: 1-2 primary buttons, zero clutter). Export a strictly synchronous `export function init(input, ctx)` (never `async`, never returning a Promise — render local cache via synchronous `ctx.storage.get(...)` or a clear loading skeleton immediately, then fetch async data in the background and push updates via `ctx.update(...)`) and `onAction(action, state, ctx)` returning `{ rootId, components, dataModel, effects? }` or `{ messages, effects? }`.",
              "For simple one-shot calculators/converters, `ui: \"schema\"` with `export default async function run(input, ctx) { return { output }; }` is also supported.",
            ].join(" "),
            inputSchema: {
              type: "object",
              properties: {
                slug: { type: "string", description: "Stable lowercase slug (re-saving with the same slug updates the tool in place)" },
                title: { type: "string", description: "Short clear tool title" },
                description: { type: "string", description: "One-line purpose summary" },
                ui: { type: "string", enum: ["schema", "a2ui"] },
                inputSchema: { type: "object" },
                permissions: {
                  type: "array",
                  items: { type: "string", enum: ["storage", "secrets", "fs:read", "fs:write", "net:read", "net:write", "clipboard:write", "env:read"] },
                },
                code: { type: "string", description: "Self-contained ESM JavaScript source for command.mjs (Node 22 built-ins only, zero external npm packages)" },
                scopeMode: { type: "string", enum: ["global", "project", "project_bound"], description: "Scope mode: 'global' (everyday utility), 'project' (dedicated to projectId), or 'project_bound' (reusable across all projects with per-project isolated dataDir & ctx.project)." },
                projectId: { type: "string", description: "Optional TaskProject ID to scope this micro-tool exclusively to that project's Toolbox; omit or pass empty string for global/project_bound." },
                showInLauncher: { type: "boolean", default: true },
              },
              required: ["slug", "title", "code"],
              additionalProperties: false,
            },
          },
          {
            name: "keyline_import_tool_package",
            description: "Install or upgrade a multi-file Keyline micro-tool directory (authored in Keyline's global `sourcesRootDir/<slug>/` or an explicitly specified directory) or `.kltool` ZIP/JSON plugin package directly into Keyline's Tools workspace or a specific Project's Toolbox. Supports `process:exec` with `exec.scripts` / `exec.commands` whitelists, custom icons, and multi-file assets. Automatically triggers Keyline's native owner approval card when elevated permissions (`process:exec`, `fs:write`, `net:write`) or third-party upgrades are detected. Returns `toolUrl` (`keyline://tool/<id>`) and a ready-to-render `cardSnippet`. ALWAYS use this instead of driving Keyline UI or Finder dialogs.",
            inputSchema: {
              type: "object",
              properties: {
                sourceDir: { type: "string", description: "Local directory path containing manifest.json and tool files (absolute, ~/..., or relative to current workspace)." },
                archivePath: { type: "string", description: "Local file path to a .kltool (ZIP v2) or .kltool.json (v1) package." },
                archiveBase64: { type: "string", description: "Optional base64-encoded .kltool archive bytes (prefer sourceDir or archivePath)." },
                sourceKind: { type: "string", enum: ["agent_authored", "community_package"], description: "Optional source classification; defaults to 'agent_authored' for local directories and 'community_package' for archives." },
                scopeMode: { type: "string", enum: ["global", "project", "project_bound"], description: "Optional scope mode: 'global', 'project' (requires projectId), or 'project_bound' (all projects with per-project isolated data)." },
                projectId: { type: "string", description: "Optional TaskProject ID to bind this tool to that project's Toolbox; pass empty string to move to global." },
                showInLauncher: { type: "boolean", description: "Optional override for Launcher visibility." },
                enableForSelf: { type: "boolean", description: "When true (default), ensure this partner's tool whitelist includes the newly installed tool if not already '*'." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "keyline_export_tool_package",
            description: "Export an installed non-builtin Keyline micro-tool into a verifiable `.kltool` ZIP v2 archive with SHA-256 checksums. Writes to `outputPath` if provided, otherwise saves as a run artifact and returns `artifactId` + `previewLink`.",
            inputSchema: {
              type: "object",
              properties: {
                toolId: { type: "string", description: "Installed tool ID or slug." },
                outputPath: { type: "string", description: "Optional destination path (file or directory) to write the .kltool archive." },
              },
              required: ["toolId"],
              additionalProperties: false,
            },
          },
          {
            name: "keyline_manage_tool",
            description: "Enable, disable, toggle Launcher visibility, reassign scope (global / single project / project_bound across all projects), or delete an installed Keyline micro-tool. Deleting a tool requires owner approval.",
            inputSchema: {
              type: "object",
              properties: {
                toolId: { type: "string", description: "Tool ID or slug." },
                action: { type: "string", enum: ["enable", "disable", "set_launcher", "set_project", "set_scope", "delete"] },
                showInLauncher: { type: "boolean", description: "Required when action='set_launcher'." },
                scopeMode: { type: "string", enum: ["global", "project", "project_bound"], description: "Required when action='set_scope'." },
                projectId: { type: "string", description: "When action='set_project' or action='set_scope' with scopeMode='project', target project ID or empty string to move to global." },
                purgeData: { type: "boolean", description: "When action='delete', also purge the tool's managed data directory (default false)." },
              },
              required: ["toolId", "action"],
              additionalProperties: false,
            },
          },
        );
      }
    }

    if (policy.team || policy.extensions || policy.partnerAdmin) {
      tools.push(
        {
          name: "mcp_server_list",
          description: "List reusable external MCP servers registered in Keyline's shared MCP catalog.",
          inputSchema: {
            type: "object",
            properties: {
              enabledOnly: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "mcp_server_test",
          description: "Test connectivity and discover available tools for a registered external MCP server (by id) or an ad-hoc stdio/http configuration.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing registered MCP server ID to test." },
              transport: { type: "string", enum: ["stdio", "streamable_http", "sse"] },
              command: { type: "string" },
              args: { type: "array", items: { type: "string" } },
              url: { type: "string" },
              env: { type: "object", additionalProperties: { type: "string" } },
              headers: { type: "object", additionalProperties: { type: "string" } },
            },
            additionalProperties: false,
          },
        },
      );
    }

    // Skill discovery & self-service installation tools available to every partner
    tools.push(
      {
        name: "skill_list",
        description: "List shared skills in Keyline's skill catalog (including GitHub/SkillHub upstream status and update availability), and optionally discover local filesystem skills.",
        inputSchema: {
          type: "object",
          properties: {
            includeLocal: { type: "boolean", description: "When true, also scan local user skill directories." },
          },
          additionalProperties: false,
        },
      },
      {
        name: "skill_read",
        description: "Read the full SKILL.md instructions or a bundled reference/script file (e.g. `references/manifest-and-runtime.md`) of any enabled Keyline built-in or shared skill.",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "Skill identifier (e.g. 'keyline-micro-tools', 'keyline-partner-admin', 'keyline-connectors', 'keyline-browser', 'keyline-ui-cards')." },
            filePath: { type: "string", description: "Optional relative file path inside the skill package (defaults to 'SKILL.md')." },
            offset: { type: "integer", description: "Optional character offset for paginated reads (default 0)." },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
      {
        name: "skill_search_remote",
        description: "Search SkillHub (skillhub.cn) skills by keyword, or browse skills inside a GitHub/Git repository URL.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search keyword for SkillHub, SkillHub URL/@namespace/slug, or GitHub/Git repo URL (e.g. '代码审查', '@ake/dev-god', 'anthropics/skills')." },
            limit: { type: "integer", description: "Max results for keyword search (default 10, max 25)." },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
    );

    if (trustScope === "owner") {
      tools.push(
        {
          name: "skill_install",
          description: "Install a full Agent Skill directory package into Keyline from SkillHub (slug, @namespace/slug, or skillhub.cn URL), GitHub/Git URL, or local directory. Automatically records upstream provenance for future update tracking, binds to this partner by default, and refreshes the partner's managed read-only runtime skills directory immediately. Prefer this tool whenever the user asks to install a skill (including SkillHub install prompts) instead of running external shell install scripts.",
          inputSchema: {
            type: "object",
            properties: {
              target: { type: "string", description: "SkillHub slug ('dev-god'), '@namespace/slug' ('@ake/dev-god'), skillhub.cn URL, GitHub/Git URL ('https://github.com/owner/repo/tree/main/skills/foo'), or local directory path." },
              source: { type: "string", enum: ["auto", "skillhub", "git", "local"], description: "Source hint; defaults to 'auto'." },
              subpath: { type: "string", description: "Optional subdirectory inside a Git repo." },
              ref: { type: "string", description: "Optional Git branch or tag." },
              bindToSelf: { type: "boolean", description: "Automatically bind the installed skill to the current partner (default true)." },
              agentId: { type: "string", description: "Optional target partner ID to bind (requires partnerAdmin when targeting another partner)." },
              replace: { type: "boolean", description: "Overwrite if already installed (default true)." },
            },
            required: ["target"],
            additionalProperties: false,
          },
        },
        {
          name: "skill_bind",
          description: "Enable or disable an installed Keyline skill for this partner (or another partner if partnerAdmin) and immediately refresh the partner's managed read-only runtime skills directory.",
          inputSchema: {
            type: "object",
            properties: {
              skillId: { type: "string", description: "Installed Keyline skill ID." },
              enabled: { type: "boolean", description: "True to bind/enable (default true), false to unbind." },
              agentId: { type: "string", description: "Optional target partner ID (requires partnerAdmin when targeting another partner)." },
            },
            required: ["skillId"],
            additionalProperties: false,
          },
        },
        {
          name: "skill_check_updates",
          description: "Check upstream GitHub and SkillHub sources for all tracked Keyline skills and report which skills have newer versions available.",
          inputSchema: {
            type: "object",
            properties: {
              ids: { type: "array", items: { type: "string" }, description: "Optional list of specific skill IDs to check." },
              force: { type: "boolean", description: "Bypass cooldown and check immediately (default true)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "skill_sync",
          description: "Sync one skill (by id) or all outdated skills (syncAll=true) to their latest GitHub/SkillHub upstream versions and refresh bound partner workspaces.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Specific skill ID to update." },
              syncAll: { type: "boolean", description: "Update all outdated skills that have no conflicting local edits." },
              forceOverwriteLocal: { type: "boolean", description: "Overwrite local modifications when updating a single skill (default false)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "schedule_list",
          description: "List Keyline scheduled automations (both AI partner schedules and 0-Token micro-tool schedules) in the current organization.",
          inputSchema: {
            type: "object",
            properties: {
              enabledOnly: { type: "boolean" },
              toolId: { type: "string", description: "Optional filter by bound micro-tool ID or slug." },
              projectId: { type: "string", description: "Optional filter by project ID." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "schedule_upsert",
          description: "Create or update a Keyline scheduled automation natively (supports AI prompts, playbooks, and 0-Token micro-tool runs with optional external chat notifications). Provide either `startsAt` (epoch ms) or `timeOfDay` ('HH:mm') + `cadence`.",
          inputSchema: {
            type: "object",
            properties: {
              scheduleId: { type: "string", description: "Existing schedule ID to update; omit to create a new schedule." },
              title: { type: "string", description: "Short clear schedule name." },
              text: { type: "string", description: "Prompt or summary executed on each trigger (optional when toolId or playbookId is provided)." },
              cadence: { type: "string", enum: ["once", "hourly", "daily", "weekdays", "weekly"] },
              timeOfDay: { type: "string", description: "Local trigger time in 'HH:mm' format (e.g. '09:00'). Used to compute startsAt when startsAt is omitted." },
              weekdays: { type: "array", items: { type: "integer" }, description: "Optional weekday list (0=Sun..6=Sat) when cadence='weekly'." },
              startsAt: { type: "integer", description: "Optional explicit first trigger timestamp in epoch milliseconds." },
              timeZone: { type: "string", description: "IANA time zone (defaults to local machine time zone)." },
              targetAgentId: { type: "string", description: "Optional partner ID to execute AI runs; defaults to current partner." },
              projectId: { type: "string", description: "Optional project ID." },
              playbookId: { type: "string", description: "Optional quick-action playbook ID." },
              toolId: { type: "string", description: "Optional Keyline micro-tool ID or slug for 0-Token scheduled execution." },
              toolInput: { type: "object", description: "Optional structured JSON input passed to the micro-tool on each run." },
              workflowMode: { type: "string", enum: ["single", "team_pipeline"] },
              requireApprovalOnWrite: { type: "boolean", description: "Require owner approval before write operations in background runs (default true)." },
              onlyNotifyOnChange: { type: "boolean", description: "Only push notification when output changes compared to the previous run." },
              notifyConnectorBindingId: { type: "string", description: "Optional connector binding ID to deliver run results to an external chat." },
              notifyExternalChatId: { type: "string", description: "Optional target external chat/group ID for delivery." },
            },
            required: ["title", "cadence"],
            additionalProperties: false,
          },
        },
        {
          name: "schedule_manage",
          description: "Enable, disable, trigger immediately (`run_now`), inspect run history (`history`), or delete a Keyline scheduled automation. Deleting a schedule requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              scheduleId: { type: "string" },
              action: { type: "string", enum: ["enable", "disable", "run_now", "delete", "history"] },
              limit: { type: "integer", description: "Max history records when action='history' (default 16)." },
            },
            required: ["scheduleId", "action"],
            additionalProperties: false,
          },
        },
        {
          name: "watcher_list",
          description: "List Keyline folder watcher automations in the current organization.",
          inputSchema: {
            type: "object",
            properties: {
              enabledOnly: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "watcher_upsert",
          description: "Create or update a Keyline folder watcher that monitors a local directory for new/changed files and triggers a micro-tool or partner prompt automatically.",
          inputSchema: {
            type: "object",
            properties: {
              watcherId: { type: "string", description: "Existing watcher ID to update; omit to create." },
              title: { type: "string" },
              folderPath: { type: "string", description: "Local directory path to watch (absolute, ~/..., or relative to current workspace)." },
              extensions: { type: "array", items: { type: "string" }, description: "Optional file extensions filter (e.g. ['.pdf', '.md'])." },
              recursive: { type: "boolean" },
              globPattern: { type: "string" },
              promptTemplate: { type: "string", description: "Prompt template executed on matching files (optional when toolId or playbookId is provided)." },
              toolId: { type: "string", description: "Optional Keyline micro-tool ID or slug to run on matched files." },
              playbookId: { type: "string" },
              targetAgentId: { type: "string" },
              projectId: { type: "string" },
              notifyConnectorBindingId: { type: "string" },
              notifyExternalChatId: { type: "string" },
            },
            required: ["title", "folderPath"],
            additionalProperties: false,
          },
        },
        {
          name: "watcher_manage",
          description: "Enable, disable, scan immediately (`scan_now`), or delete a Keyline folder watcher. Deleting a watcher requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              watcherId: { type: "string" },
              action: { type: "string", enum: ["enable", "disable", "scan_now", "delete"] },
            },
            required: ["watcherId", "action"],
            additionalProperties: false,
          },
        },
        {
          name: "quick_action_list",
          description: "List Keyline Launcher quick actions and Playbooks (slash commands, extension shortcuts, and text transforms).",
          inputSchema: {
            type: "object",
            properties: {
              surface: { type: "string", enum: ["launcher", "context"] },
              kind: { type: "string", enum: ["agent_prompt", "extension", "transform_copy"] },
              projectId: { type: "string", description: "Optional project ID filter; pass 'global' for global-only shortcuts." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "quick_action_upsert",
          description: "Create or update a Keyline Launcher quick action or Playbook (e.g. a slash prompt template or a shortcut launching an installed micro-tool).",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing quick action ID to update; omit to create." },
              projectId: { type: "string", description: "Optional TaskProject ID to bind this shortcut to that project's Toolbox; omit or pass empty string for global." },
              title: { type: "string" },
              description: { type: "string" },
              kind: { type: "string", enum: ["agent_prompt", "extension", "transform_copy"] },
              slashSlug: { type: "string", description: "Optional slash command slug without leading '/'." },
              defaultMode: { type: "string", enum: ["chat", "task"] },
              agentId: { type: "string", description: "Target partner ID for agent_prompt playbooks." },
              promptTemplate: { type: "string", description: "Prompt template for agent_prompt playbooks." },
              autoSend: { type: "boolean" },
              extensionId: { type: "string", description: "Tool/extension ID for kind='extension'." },
              openInWindow: { type: "boolean" },
              transform: { type: "string", enum: ["strip_formatting", "json_format", "json_minify", "url_decode", "url_encode"] },
              showInLauncher: { type: "boolean" },
              showInContext: { type: "boolean" },
              acceptsInput: { type: "string", enum: ["any", "text", "image", "file", "folder", "none"] },
              matchApps: { type: "array", items: { type: "string" }, description: "Optional app names/aliases or bundle IDs (e.g. ['飞书', 'Cursor']) limiting where this shortcut auto-surfaces." },
              matchUrlPatterns: { type: "array", items: { type: "string" }, description: "Optional URL/domain substrings (e.g. ['github.com', 'feishu.cn']) limiting where this shortcut auto-surfaces." },
              pinned: { type: "boolean" },
            },
            required: ["title", "kind"],
            additionalProperties: false,
          },
        },
        {
          name: "quick_action_delete",
          description: "Delete a custom Keyline quick action / Playbook. Requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
            },
            required: ["id"],
            additionalProperties: false,
          },
        },
        {
          name: "project_list",
          description: "List Task Projects / workspaces in the current Keyline organization.",
          inputSchema: {
            type: "object",
            properties: {
              includeArchived: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "project_upsert",
          description: "Create or update a Keyline Task Project / workspace in the current organization. When updating an existing project by id (e.g. assigning defaultAgentId), name is optional.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing project ID to update; omit to create." },
              name: { type: "string", description: "Required when creating a new project; optional when updating an existing project by id." },
              description: { type: "string" },
              color: { type: "string" },
              defaultCwd: { type: "string", description: "Optional default repository/directory path for tasks in this project." },
              wikiDir: { type: "string", description: "Optional custom directory for the project's AGENTS.md & Wiki files (omit to use Keyline's clean managed folder)." },
              contextUrls: { type: "array", items: { type: "string" }, description: "Optional website URLs/domains (e.g. ['github.com/org/superun']) used to auto-detect this project in Flash/Launcher." },
              defaultAgentId: { type: "string", description: "Optional default owner partner ID for this project." },
              archived: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
      );
    }

    if (policy.artifacts || policy.team || policy.partnerAdmin) {
      tools.push(
        {
          name: "project_wiki_list",
          description: "List a Keyline project's AGENTS.md, Wiki markdown files, repo AGENTS.md, and reference paths. Omit projectId inside a project task to inspect the current project.",
          inputSchema: {
            type: "object",
            properties: {
              projectId: { type: "string", description: "Project ID (optional when running inside a task belonging to a project)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "project_wiki_read",
          description: "Read a markdown/text document from a project's Wiki (e.g. 'AGENTS.md' or 'wiki/architecture.md') or its repo AGENTS.md (rootKey='repo').",
          inputSchema: {
            type: "object",
            properties: {
              projectId: { type: "string", description: "Project ID (optional when running inside a project task)." },
              relativePath: { type: "string", description: "Relative file path inside the project Wiki, e.g. 'AGENTS.md' or 'wiki/architecture.md'." },
              rootKey: { type: "string", description: "Root key: 'wiki' (default), 'repo', or 'ref:<index>'." },
            },
            required: ["relativePath"],
            additionalProperties: false,
          },
        },
        {
          name: "project_wiki_search",
          description: "Search across a project's AGENTS.md and Wiki markdown documents (or all projects in the current org if projectId is omitted).",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Keywords or phrase to search." },
              projectId: { type: "string", description: "Optional project ID to restrict search scope." },
              limit: { type: "number", description: "Max hits (1-20, default 8)." },
            },
            required: ["query"],
            additionalProperties: false,
          },
        },
      );
      if (trustScope === "owner") {
        tools.push({
          name: "project_wiki_write",
          description: "Create or update a markdown file in a project's Wiki (such as 'AGENTS.md' or 'wiki/architecture.md'). Never pollutes the project's Git repo unless the user explicitly bound wikiDir to it.",
          inputSchema: {
            type: "object",
            properties: {
              projectId: { type: "string", description: "Project ID (optional when running inside a project task)." },
              relativePath: { type: "string", description: "Relative path inside project Wiki, e.g. 'AGENTS.md' or 'wiki/decisions/001-sidebar.md'." },
              content: { type: "string", description: "Full UTF-8 Markdown content to write." },
            },
            required: ["relativePath", "content"],
            additionalProperties: false,
          },
        });
      }
    }

    if (policy.partnerAdmin) {
      tools.push(
        {
          name: "skill_upsert",
          description: "Create, update, or import a reusable shared Agent Skill folder package (SKILL.md + optional scripts/, references/, assets/) in Keyline's skill catalog so any partner can bind it via skillIds. Pass sourceDir to import a complete local skill folder, or pass id + description + instructions (+ optional files map) to create/update a skill package. Follow progressive disclosure: write a clear trigger-oriented description for L1 discovery, keep SKILL.md concise (core SOP & red lines), and put long specs/templates/scripts in references/, assets/, or scripts/.",
          inputSchema: {
            type: "object",
            properties: {
              sourceDir: { type: "string", description: "Optional absolute path to a local skill directory containing SKILL.md (and scripts/references/assets) to import as a full package." },
              id: { type: "string", description: "Lowercase kebab-case skill ID (e.g. 'motion-video-director'). Required when sourceDir is omitted." },
              name: { type: "string", description: "Human-readable skill title." },
              description: { type: "string", description: "Concise 1-2 sentence description of when and how to use this skill. Required when sourceDir is omitted." },
              instructions: { type: "string", description: "Full Markdown instructions (SOP, commands, templates, acceptance checklist). Required when sourceDir is omitted." },
              files: { type: "object", additionalProperties: { type: "string" }, description: "Optional map of relative supporting files (e.g. {'scripts/run.sh': '...', 'references/spec.md': '...'}) to write into the skill package folder." },
              replace: { type: "boolean", description: "Overwrite existing custom skill with same ID (default true)." },
            },
            additionalProperties: false,
          },
        },
        ...(trustScope === "owner" ? [{
          name: "skill_manage",
          description: "Enable, disable, or remove a skill in Keyline's shared skill catalog and refresh bound partner workspaces. Removing a skill requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Installed skill ID." },
              action: { type: "string", enum: ["enable", "disable", "remove"] },
            },
            required: ["id", "action"],
            additionalProperties: false,
          },
        }] : []),
        {
          name: "mcp_server_upsert",
          description: "Register or update a reusable external MCP server (stdio or streamable_http/sse) in Keyline's shared MCP catalog so any partner can bind it via mcpServerIds.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Lowercase identifier (a-z0-9_-, cannot be 'keyline')." },
              name: { type: "string" },
              transport: { type: "string", enum: ["stdio", "streamable_http", "sse"] },
              command: { type: "string", description: "Executable command (required for stdio)." },
              args: { type: "array", items: { type: "string" }, description: "CLI arguments (for stdio)." },
              url: { type: "string", description: "HTTP(S) endpoint URL (required for streamable_http or sse)." },
              env: { type: "object", additionalProperties: { type: "string" }, description: "Environment variables (for stdio)." },
              headers: { type: "object", additionalProperties: { type: "string" }, description: "HTTP request headers (for streamable_http or sse)." },
              enabled: { type: "boolean" },
            },
            required: ["name", "transport"],
            additionalProperties: false,
          },
        },
        ...(trustScope === "owner" ? [{
          name: "mcp_server_delete",
          description: "Delete a registered external MCP server from Keyline's shared catalog and clear its stored secrets. Requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Registered MCP server ID." },
            },
            required: ["id"],
            additionalProperties: false,
          },
        }] : []),
        {
          name: "team_upsert_agent",
          description: "Create or update a partner in the current organization, designing or updating their Mofli visual appearance (color, tactile material, skin, accessories) and binding shared skillIds, Keyline extensionIds, shared external mcpServerIds, capability flags, runtime engine, and optional workspace seedFiles. When updating an existing partner by id, omitted fields preserve their existing values.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing partner ID to update (supports safe partial updates — omitted fields keep their existing values); omit to create a new partner." },
              name: { type: "string", description: "Partner display name (required when creating a new partner; optional when updating by id)." },
              roleTitle: { type: "string" },
              description: { type: "string", description: "Concise responsibility summary (required when creating a new partner; optional when updating by id)." },
              systemPrompt: {
                type: "string",
                description: "Role instructions for this partner (required when creating a new partner; optional when updating by id). NEVER hardcode the organization's literal name (organizations can be renamed); use the dynamic {{org_name}} / {{org_mission}} placeholders or neutral phrasing like '本组织'.",
              },
              appearance: {
                type: "object",
                description: "Design this partner's Mofli visual appearance (color, tactile material, skin, shape, eyes, temperament, accessories). When creating a new partner, intentionally choose a vibrant, role-matched color and tactile material distinct from existing teammates instead of leaving default monochrome matte.",
                properties: {
                  color: {
                    type: "string",
                    description: "Body color ID: bleu(钴蓝), turquoise(青黛), vert(森绿), violet(紫罗兰), orange(暖橙), ambre(琥珀), rouge(朱红), rose(柔粉), brun(栗棕), gris(雾灰), creme(奶白), encre(墨黑), or a #RRGGBB hex.",
                  },
                  material: {
                    type: "string",
                    enum: [...MOFLI_VALID_MATERIALS],
                    description: "Surface tactile material: ceramic(陶瓷), clay(陶泥), vinyl(乙烯), fluffy(毛绒), felt(毛毡), velvet(丝绒), paper(纸感), matte(哑光).",
                  },
                  skin: {
                    type: "string",
                    enum: [...MOFLI_VALID_SKIN_IDS],
                    description: "Character base: mofli-dough(棉花糖), mofli-bean(豆豆), mofli-stone(鹅卵石), bloub-reference(经典团).",
                  },
                  shape: {
                    type: "string",
                    enum: [...MOFLI_VALID_SHAPE_IDS],
                    description: "Optional torso silhouette shape ID.",
                  },
                  preset: {
                    type: "string",
                    description: "Optional starter preset (gentleman, scholar, artist, cool, royal, sprout, angel, dapper-cat, bunny, puppy, wizard, dj, imp, cherub, pirate, chef, baby, kitsune).",
                  },
                  eyes: {
                    type: "string",
                    enum: [...MOFLI_VALID_EYES],
                    description: "Eye style: solid or socket.",
                  },
                  temperament: {
                    type: "string",
                    enum: [...MOFLI_VALID_TEMPERAMENTS],
                    description: "Animation temperament: mellow, spry, steady, or classic.",
                  },
                  accessories: {
                    type: "array",
                    maxItems: 4,
                    items: { type: "string" },
                    description: "1-3 role-matched accessory IDs (e.g. square-glasses, round-glasses, sunglasses, monocle, hat, beret, crown, witch-hat, beanie, cap, sprout, antenna, headphones, cat-ears, fox-ears, scarf, necktie, bow, cape-collar, orbit-stars, cheek-blush).",
                  },
                },
                additionalProperties: false,
              },
              runtimeProviderId: { type: "string", description: "Optional runtime provider ID; defaults to a ready local CLI." },
              model: { type: "string", description: "Optional model override for the chosen runtime provider." },
              skillIds: { type: "array", items: { type: "string" }, description: "Shared skill IDs to bind and sync into the partner workspace." },
              extensionIds: { type: "array", items: { type: "string" }, description: "Allowed Keyline tool/extension IDs or ['*'] for all." },
              mcpServerIds: { type: "array", items: { type: "string" }, description: "Shared external MCP server IDs from mcp_server_list / mcp_server_upsert." },
              team: { type: "boolean", description: "Allow team collaboration tools (default true)." },
              extensions: { type: "boolean", description: "Allow Keyline tool/extension access (default true)." },
              partnerAdmin: { type: "boolean", description: "Grant partner/skill/MCP catalog admin privilege (default false)." },
              memoryMode: { type: "string", enum: ["private_only", "read_global_write_private", "shared_global"] },
              workspacePolicy: { type: "string", enum: ["shared", "isolated_dir", "git_worktree"] },
              defaultCwd: { type: "string" },
              seedFiles: {
                type: "array",
                maxItems: 24,
                description: "Optional template, scaffold, or script files to pre-populate into the partner's persistent workspace directory.",
                items: {
                  type: "object",
                  properties: {
                    relativePath: { type: "string" },
                    content: { type: "string" },
                  },
                  required: ["relativePath", "content"],
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: "connector_list",
          description: "List Keyline's native external platform connectors (Feishu / Lark, DingTalk, WeChat iLink, WeCom Smart Bot, Reddit, Webhook) with binding policies, live connection status, and channel counts. Secrets are redacted. Always use this instead of querying SQLite or inspecting UI.",
          inputSchema: {
            type: "object",
            properties: {
              agentId: { type: "string", description: "Optional filter by partner agentId." },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "connector_qr_begin",
          description: "Start Keyline's native QR device-authorization onboarding flow for WeChat (个人微信 iLink), Feishu / Lark (飞书), or DingTalk (钉钉). Returns sessionId, verificationUri, and a ready-to-render keyline-card (`cardSnippet`) that displays a live scannable QR code with automatic polling directly inside the chat stream. WARNING: For Feishu, this registers a BRAND-NEW bot app — if a Feishu connector ALREADY exists and you only need document/wiki/drive permissions or CLI/MCP linkage, NEVER call connector_qr_begin; call feishu_oauth_begin or feishu_bridge_sync instead. Never drive the desktop UI to show QR codes.",
          inputSchema: {
            type: "object",
            properties: {
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat"] },
              agentId: { type: "string", description: "Target partner agentId to bind after the user scans. Defaults to the current partner if omitted." },
              feishuRegion: { type: "string", enum: ["feishu", "lark"], description: "Only for platform='feishu': 'feishu' (China) or 'lark' (Global)." },
              label: { type: "string", description: "Optional custom display label for this connector." },
            },
            required: ["platform"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_qr_poll",
          description: "Poll an active QR onboarding session (WeChat / Feishu / DingTalk) and automatically save & start the partner connector binding once the user finishes scanning on mobile.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              agentId: { type: "string" },
              label: { type: "string" },
            },
            required: ["sessionId", "agentId"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_upsert",
          description: "Create or update a partner's native external platform connector (WeCom Smart Bot via Bot ID + Secret long connection, WeChat iLink via Bot Token, Feishu, DingTalk, Reddit, Webhook) directly via Keyline's connector manager and start it immediately. Always use this tool instead of clicking desktop settings or touching SQLite.",
          inputSchema: {
            type: "object",
            properties: {
              agentId: { type: "string", description: "Target partner agentId." },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              bindingId: { type: "string", description: "Optional existing bindingId to update in place." },
              endpointId: { type: "string", description: "Optional existing endpointId to update in place." },
              label: { type: "string", description: "Human-friendly connection display name." },
              enabled: { type: "boolean", description: "Whether to start the connector immediately (defaults to true)." },
              externalAppId: { type: "string", description: "Optional platform app/bot identifier (auto-derived from secrets.botId / appId / clientId when omitted)." },
              domain: { type: "string", description: "Optional platform domain/endpoint URL (e.g. 'feishu'/'lark', WeChat iLink base URL, or WeCom WebSocket URL)." },
              robotCode: { type: "string", description: "Optional DingTalk robotCode." },
              webhookFormat: { type: "string", enum: ["generic", "slack", "discord", "wecom"] },
              pollUrl: { type: "string", description: "Optional JSON feed poll URL for webhook platform." },
              subreddits: { type: "array", items: { type: "string" } },
              keywords: { type: "array", items: { type: "string" } },
              pollIntervalSec: { type: "integer" },
              secrets: {
                type: "object",
                description: "Platform credentials stored securely in Keyline keychain (never echoed back).",
                properties: {
                  appId: { type: "string" },
                  appSecret: { type: "string" },
                  clientId: { type: "string" },
                  clientSecret: { type: "string" },
                  robotCode: { type: "string" },
                  botToken: { type: "string" },
                  botId: { type: "string" },
                  botSecret: { type: "string" },
                  webhookUrl: { type: "string" },
                  webhookSecret: { type: "string" },
                  redditClientId: { type: "string" },
                  redditClientSecret: { type: "string" },
                  redditRefreshToken: { type: "string" },
                },
                additionalProperties: false,
              },
              modes: { type: "array", items: { type: "string", enum: ["interactive", "observe_and_digest", "draft_and_approve"] } },
              outboundPolicy: { type: "string", enum: ["read_only", "require_approval", "auto_in_allowlist"] },
              scope: {
                type: "object",
                properties: {
                  allowDm: { type: "boolean" },
                  dmPolicy: { type: "string", enum: ["owner_only", "allowlist", "open"] },
                  ownerCanonicalIds: { type: "array", items: { type: "string" } },
                  allowSenderIds: { type: "array", items: { type: "string" } },
                  groupPolicy: { type: "string", enum: ["disabled", "mention_only", "allowlist", "all_messages"] },
                  groupReplyMode: { type: "string", enum: ["mention_only", "smart_judge"] },
                  typingReaction: { type: "boolean" },
                  allowChatIds: { type: "array", items: { type: "string" } },
                  pollIntervalSec: { type: "integer" },
                },
                additionalProperties: false,
              },
              relayPolicy: {
                type: "object",
                properties: {
                  allowInternalCollab: { type: "boolean" },
                  allowInGroupRelay: { type: "boolean" },
                  maxGroupRelayHops: { type: "integer" },
                },
                additionalProperties: false,
              },
              triagePolicy: {
                type: "object",
                properties: {
                  enabled: { type: "boolean" },
                  notifyOnUrgency: { type: "string", enum: ["P0", "P1", "P2"] },
                  urgentKeywords: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
            required: ["agentId", "platform"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_test",
          description: "Verify connectivity and credentials for an existing connector (by bindingId/endpointId) or candidate credentials before saving.",
          inputSchema: {
            type: "object",
            properties: {
              bindingId: { type: "string" },
              endpointId: { type: "string" },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              domain: { type: "string" },
              externalAppId: { type: "string" },
              secrets: {
                type: "object",
                properties: {
                  appId: { type: "string" },
                  appSecret: { type: "string" },
                  clientId: { type: "string" },
                  clientSecret: { type: "string" },
                  robotCode: { type: "string" },
                  botToken: { type: "string" },
                  botId: { type: "string" },
                  botSecret: { type: "string" },
                  webhookUrl: { type: "string" },
                  webhookSecret: { type: "string" },
                },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: "connector_delete",
          description: "Remove a partner's external platform connector binding and stop its connection cleanly.",
          inputSchema: {
            type: "object",
            properties: {
              bindingId: { type: "string" },
            },
            required: ["bindingId"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_update_binding",
          description: "Update a partner's existing native external connector binding (enable/disable, modes, DM/group scope, allowChatIds, ownerCanonicalIds, outboundPolicy, relayPolicy, triagePolicy) cleanly without touching SQLite or UI.",
          inputSchema: {
            type: "object",
            properties: {
              bindingId: { type: "string" },
              enabled: { type: "boolean" },
              modes: { type: "array", items: { type: "string", enum: ["interactive", "observe_and_digest", "draft_and_approve"] } },
              outboundPolicy: { type: "string", enum: ["read_only", "require_approval", "auto_in_allowlist"] },
              scope: {
                type: "object",
                properties: {
                  allowDm: { type: "boolean" },
                  dmPolicy: { type: "string", enum: ["owner_only", "allowlist", "open"] },
                  ownerCanonicalIds: { type: "array", items: { type: "string" } },
                  allowSenderIds: { type: "array", items: { type: "string" } },
                  groupPolicy: { type: "string", enum: ["disabled", "mention_only", "allowlist", "all_messages"] },
                  groupReplyMode: { type: "string", enum: ["mention_only", "smart_judge"] },
                  typingReaction: { type: "boolean" },
                  allowChatIds: { type: "array", items: { type: "string" } },
                  pollIntervalSec: { type: "integer" },
                },
                additionalProperties: false,
              },
              relayPolicy: {
                type: "object",
                properties: {
                  allowInternalCollab: { type: "boolean" },
                  allowInGroupRelay: { type: "boolean" },
                  maxGroupRelayHops: { type: "integer" },
                },
                additionalProperties: false,
              },
              triagePolicy: {
                type: "object",
                properties: {
                  enabled: { type: "boolean" },
                  notifyOnUrgency: { type: "string", enum: ["P0", "P1", "P2"] },
                  urgentKeywords: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
            required: ["bindingId"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_list_chats",
          description: "Inspect a partner's discovered external chats/groups (externalChatId, channelId, sourceKind, title, trustScope) and recent inbound events to verify connectivity or find group chat IDs. Automatically refreshes joined group lists from platforms that support it (such as Feishu) unless refresh=false.",
          inputSchema: {
            type: "object",
            properties: {
              agentId: { type: "string" },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              refresh: { type: "boolean", description: "Pull latest joined groups from the platform before listing (default: true)." },
              includeRecentEvents: { type: "boolean" },
              limit: { type: "integer" },
            },
            required: ["agentId"],
            additionalProperties: false,
          },
        },
      );
    }

    const feishuEndpoints = this.store.connectors.listEndpoints("feishu");
    const hasAnyFeishuConnector = feishuEndpoints.length > 0;
    const agentHasFeishuBinding = this.store.connectors
      .listPartnerConnectors(grant.agentId)
      .some((r) => r.endpoint.platform === "feishu" && r.binding.enabled);

    if (this.callbacks.onFeishuDocRead && hasAnyFeishuConnector && trustScope === "owner") {
      tools.push(
        {
          name: "feishu_workspace_status",
          description: "Inspect Keyline's existing Feishu / Lark bot connector(s), their App ID, User OAuth authorization status & scopes, and whether lark-cli or official lark-mcp is linked to the existing bot. Always call this before asking about Feishu setup; never ask the user to create a new bot if one is already connected.",
          inputSchema: {
            type: "object",
            properties: {
              endpointId: { type: "string", description: "Optional specific Feishu connector endpointId." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_doc_read",
          description: "Read a Feishu / Lark document, Wiki page, Sheet, or Bitable directly via Feishu OpenAPI using Keyline's existing Feishu connector (auto-prefers User OAuth if authorized, otherwise Bot identity). ALWAYS use this FIRST for feishu.cn / larksuite.com / larkoffice.com doc links instead of browser_open! For Bitables (including Wiki-wrapped Bitables), automatically honors `?table=...&view=...` in the URL (applying view filtering & sorting), auto-paginates up to `maxRecords` (default 500, up to 2000 per call), and returns `meta.tables`, `meta.views`, `meta.total`, `meta.hasMore`, and `meta.nextPageToken` for unlimited pagination via `pageToken`. Also supports `tableId`, `viewId`, `fieldNames`, `filter`, `sort`, and Sheet `sheetId`/`range`. When permissions are missing (99991672 app scope, 99991679/user_oauth_required, or 1770032 doc permission), returns structured guidance with a ready-to-render permission card or OAuth upgrade instruction.",
          inputSchema: {
            type: "object",
            properties: {
              urlOrToken: { type: "string", description: "Full Feishu/Lark URL (e.g. https://xxx.feishu.cn/docx/..., /wiki/..., /sheets/...?sheet=..., /base/...?table=...&view=...) or document/wiki token." },
              kind: { type: "string", enum: ["auto", "docx", "doc", "wiki", "sheet", "bitable", "file", "folder"], description: "Optional explicit resource type; defaults to 'auto'." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId if multiple bots are connected." },
              authMode: { type: "string", enum: ["auto", "user", "bot"], description: "Identity preference: 'auto' (default, prefers owner User OAuth then Bot), 'user', or 'bot'." },
              maxChars: { type: "integer", description: "Optional maximum characters to return (default 30000 for docs, 60000 for bitable/sheet, max 120000)." },
              tableId: { type: "string", description: "Bitable only: explicit table_id (overrides `?table=` in URL)." },
              viewId: { type: "string", description: "Bitable only: explicit view_id to apply that view's filter & sort (overrides `?view=` in URL)." },
              sheetId: { type: "string", description: "Spreadsheet only: explicit sheet_id (overrides `?sheet=` in URL)." },
              range: { type: "string", description: "Spreadsheet only: cell range such as 'A1:Z200' or 'A1:AZ500'." },
              pageSize: { type: "integer", description: "Bitable only: API page size per request (1-500, default 500)." },
              maxRecords: { type: "integer", description: "Bitable only: max records to auto-paginate in one call (1-2000, default 500 for single table)." },
              pageToken: { type: "string", description: "Bitable only: continuation cursor from previous `meta.nextPageToken` to fetch subsequent pages." },
              fieldNames: { type: "array", items: { type: "string" }, description: "Bitable only: optional list of column names to return for compact output on wide tables." },
              filter: { type: "object", description: "Bitable only: optional Feishu records/search filter object `{ conjunction: 'and'|'or', conditions: [...] }`." },
              sort: {
                type: "array",
                description: "Bitable only: optional sort rules `[{ field_name, desc }]`.",
                items: {
                  type: "object",
                  properties: {
                    field_name: { type: "string" },
                    desc: { type: "boolean" },
                  },
                  required: ["field_name"],
                  additionalProperties: false,
                },
              },
            },
            required: ["urlOrToken"],
            additionalProperties: false,
          },
        },
        {
          name: "feishu_doc_search",
          description: "Search Feishu / Lark cloud docs, wikis, sheets, and bitables by keyword via Feishu OpenAPI (uses owner User OAuth on the existing Feishu connector). If User OAuth is not yet authorized, returns guidance to call feishu_oauth_begin.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Search keyword." },
              docsTypes: { type: "array", items: { type: "string" }, description: "Optional filter e.g. ['docx','wiki','sheet','bitable']." },
              count: { type: "integer", description: "Number of results (1-50, default 15)." },
              offset: { type: "integer", description: "Pagination offset (default 0)." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId." },
            },
            required: ["query"],
            additionalProperties: false,
          },
        },
        {
          name: "feishu_wiki_list",
          description: "List Feishu / Lark Wiki spaces (when spaceId is omitted) or child nodes inside a Wiki space using Keyline's existing Feishu connector.",
          inputSchema: {
            type: "object",
            properties: {
              spaceId: { type: "string", description: "Optional Wiki space_id to list nodes inside." },
              parentNodeToken: { type: "string", description: "Optional parent_node_token for nested Wiki browsing." },
              pageSize: { type: "integer", description: "Page size (1-50, default 25)." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId." },
              authMode: { type: "string", enum: ["auto", "user", "bot"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_drive_list",
          description: "List files and folders in Feishu / Lark Drive using Keyline's existing Feishu connector.",
          inputSchema: {
            type: "object",
            properties: {
              folderToken: { type: "string", description: "Optional folder token; omit to list root space." },
              pageSize: { type: "integer", description: "Page size (1-50, default 25)." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId." },
              authMode: { type: "string", enum: ["auto", "user", "bot"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_oauth_begin",
          description: "Initiate Feishu / Lark User OAuth 2.0 Device Flow on the EXISTING Feishu connector's App ID (NEVER creates a new bot!). Returns a ready-to-render `connector_qr` (flow='feishu_user_oauth') keyline-card so the user can scan once in chat to grant read permissions for their personal docs/wikis/drive. If the existing app lacks console scopes, automatically returns an `action` card linking straight to that App ID's Feishu permission page.",
          inputSchema: {
            type: "object",
            properties: {
              endpointId: { type: "string", description: "Optional existing Feishu connector endpointId." },
              scopes: { type: "array", items: { type: "string" }, description: "Optional additional OAuth scopes to request alongside default doc read scopes." },
              includeDefaultDocScopes: { type: "boolean", description: "Include default read-only docs/wiki/drive/search scopes (default true)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_oauth_poll",
          description: "Poll an active Feishu User OAuth device session initiated by feishu_oauth_begin and persist the authorized user token + refresh token into Keyline's keychain.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
            },
            required: ["sessionId"],
            additionalProperties: false,
          },
        },
        {
          name: "feishu_bridge_sync",
          description: "Reuse Keyline's EXISTING Feishu connector credentials (App ID + App Secret from Keychain, without ever exposing the secret or creating a new bot) to sync `~/.lark-cli/config.json` for official `lark-cli` and/or register & bind the official `@larksuiteoapi/lark-mcp` MCP server. Use this whenever the user asks to connect or use Feishu CLI or Feishu MCP instead of asking them to create a new bot.",
          inputSchema: {
            type: "object",
            properties: {
              target: { type: "string", enum: ["lark_cli", "lark_mcp", "both"], description: "What to link with the existing Feishu connector: 'lark_cli', 'lark_mcp', or 'both'." },
              endpointId: { type: "string", description: "Optional existing Feishu connector endpointId." },
              profileName: { type: "string", description: "Optional lark-cli profile name (defaults to 'default' if empty or 'keyline')." },
              bindToAgentId: { type: "string", description: "Optional partner agentId to bind `feishu-lark-mcp` to (defaults to current partner)." },
            },
            required: ["target"],
            additionalProperties: false,
          },
        },
      );
    } else if (this.callbacks.onFeishuDocRead && agentHasFeishuBinding && trustScope !== "owner") {
      // External colleague chats: strictly read-only Bot identity only (never owner's User OAuth)
      tools.push({
        name: "feishu_doc_read",
        description: "Read a Feishu / Lark document, Wiki page, Sheet, or Bitable that has been explicitly shared with this Feishu bot (runs strictly under Bot identity; never accesses the owner's private documents). Supports URL `?table=...&view=...` view filtering and Bitable pagination via `tableId`, `viewId`, `maxRecords`, `pageToken`, and `fieldNames`.",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string", description: "Full Feishu/Lark document or Wiki URL or token." },
            kind: { type: "string", enum: ["auto", "docx", "doc", "wiki", "sheet", "bitable"] },
            maxChars: { type: "integer" },
            tableId: { type: "string" },
            viewId: { type: "string" },
            sheetId: { type: "string" },
            range: { type: "string" },
            pageSize: { type: "integer" },
            maxRecords: { type: "integer" },
            pageToken: { type: "string" },
            fieldNames: { type: "array", items: { type: "string" } },
          },
          required: ["urlOrToken"],
          additionalProperties: false,
        },
      });
    }

    if (this.callbacks.onGitHubStatus && trustScope === "owner") {
      const githubEndpoints = this.store.connectors.listEndpoints("github").filter((ep) => ep.enabled);
      if (githubEndpoints.length > 0) {
        tools.push(
          {
            name: "github_connections_status",
            description: "List Keyline's software-level GitHub account connections (endpointId, label, login, API base URL, scopes). Use endpointId if multiple GitHub accounts are connected.",
            inputSchema: {
              type: "object",
              properties: {
                endpointId: { type: "string", description: "Optional specific GitHub connection endpointId." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "github_repo_list",
            description: "List accessible GitHub repositories for a connected software-level GitHub account.",
            inputSchema: {
              type: "object",
              properties: {
                endpointId: { type: "string" },
                query: { type: "string", description: "Optional substring filter on repo name or description." },
                perPage: { type: "integer" },
                page: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_list",
            description: "List Issues (and optionally Pull Requests) in a GitHub repository (owner/repo) via Keyline's software-level GitHub connection.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format or GitHub URL." },
                state: { type: "string", enum: ["open", "closed", "all"] },
                labels: { type: "array", items: { type: "string" } },
                perPage: { type: "integer" },
                includePullRequests: { type: "boolean", description: "Set false to exclude Pull Requests (default true)." },
                endpointId: { type: "string" },
              },
              required: ["repo"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_read",
            description: "Read full details and comments of a GitHub Issue or Pull Request.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format or GitHub URL." },
                issueNumber: { type: "integer", description: "Issue or PR number." },
                includeComments: { type: "boolean" },
                maxComments: { type: "integer" },
                endpointId: { type: "string" },
              },
              required: ["repo", "issueNumber"],
              additionalProperties: false,
            },
          },
          {
            name: "github_pr_read",
            description: "Read Pull Request metadata, branch refs, and changed files / diff patches.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format or GitHub URL." },
                pullNumber: { type: "integer", description: "Pull Request number." },
                includeFiles: { type: "boolean" },
                maxFiles: { type: "integer" },
                endpointId: { type: "string" },
              },
              required: ["repo", "pullNumber"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_search",
            description: "Search GitHub Issues and Pull Requests by keyword (optionally scoped to a repository).",
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string", description: "GitHub issue search query." },
                repo: { type: "string", description: "Optional owner/repo scope." },
                perPage: { type: "integer" },
                endpointId: { type: "string" },
              },
              required: ["query"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_comment",
            description: "Post a Markdown comment on a GitHub Issue or Pull Request using Keyline's software-level GitHub connection. Automatically records posted comment IDs to prevent watcher self-echo loops; requires user approval unless running inside an auto_reply GitHub watcher.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format." },
                issueNumber: { type: "integer", description: "Issue or PR number." },
                body: { type: "string", description: "Markdown comment content." },
                endpointId: { type: "string" },
              },
              required: ["repo", "issueNumber", "body"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_create",
            description: "Create a new GitHub Issue in a repository (requires user approval).",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format." },
                title: { type: "string", description: "Issue title." },
                body: { type: "string", description: "Optional Markdown body." },
                labels: { type: "array", items: { type: "string" } },
                endpointId: { type: "string" },
              },
              required: ["repo", "title"],
              additionalProperties: false,
            },
          },
          {
            name: "github_watcher_list",
            description: "List GitHub repository event watchers configured in Keyline's Automation Center.",
            inputSchema: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
        );
      }
    }

    if (this.callbacks.browser && trustScope === "owner") {
      tools.push(
        {
          name: "browser_open",
          description: "Open a webpage inside Keyline's embedded multi-tab browser (prefer Keyline's embedded browser tools over desktop Computer Use for webpage operations). NOTE: For Feishu/Lark docs/wikis when a Feishu connector exists, ALWAYS try `feishu_doc_read` and its permission/OAuth guidance BEFORE falling back to browser_open. Automatically isolates tabs per task and agent so concurrent tasks/agents never overwrite each other. Returns tabId, url, title, and isNewTab.",
          inputSchema: {
            type: "object",
            properties: {
              url: { type: "string", description: "Target HTTP(S) URL to open." },
              tabId: { type: "string", description: "Optional existing tabId owned by your task/agent to navigate in place." },
              newTab: { type: "boolean", description: "Set true to open an additional tab owned by your task/agent alongside existing ones." },
            },
            required: ["url"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_list_tabs",
          description: "List all embedded browser tabs owned by your current task and agent (with tabId, url, title, isActive, controlState).",
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: "browser_switch_tab",
          description: "Switch your task/agent's default active browser tab to another tabId owned by you.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Target tabId returned by browser_open or browser_list_tabs." },
            },
            required: ["tabId"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_snapshot",
          description: "Read a webpage's compact text excerpt and indexed interactive elements (ref='e1', 'e2', ... with tag, role, label, type, value, href). Call this before browser_click or browser_type.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              maxElements: { type: "integer", description: "Maximum interactive elements to index (default 80, max 200)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_click",
          description: "Click an interactive element on your webpage tab by its snapshot ref (e.g. 'e12') or CSS selector.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              ref: { type: "string", description: "Element ref returned by browser_snapshot (e.g. 'e12')." },
              selector: { type: "string", description: "Optional CSS selector fallback when ref is unavailable." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_type",
          description: "Type text into an input, textarea, select, or contenteditable element by ref or CSS selector (compatible with React/Vue inputs).",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              ref: { type: "string", description: "Element ref returned by browser_snapshot." },
              selector: { type: "string", description: "Optional CSS selector fallback." },
              text: { type: "string", description: "Text to type." },
              clear: { type: "boolean", description: "Replace existing value before typing (default true)." },
              submit: { type: "boolean", description: "Press Enter / submit parent form after typing (default false)." },
            },
            required: ["text"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_scroll",
          description: "Scroll your webpage tab up, down, to top, or to bottom.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              direction: { type: "string", enum: ["down", "up", "top", "bottom"] },
              amountPx: { type: "integer", description: "Pixels to scroll for up/down (default 640)." },
            },
            required: ["direction"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_navigate",
          description: "Navigate your webpage tab to a new URL, go back/forward in history, or reload the current page.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              action: { type: "string", enum: ["url", "back", "forward", "reload"] },
              url: { type: "string", description: "Required when action is 'url'." },
            },
            required: ["action"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_screenshot",
          description: "Capture a PNG screenshot of your webpage tab and optionally publish it as a conversation artifact so the user can view it inline.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              saveAsArtifact: { type: "boolean", description: "Save PNG as a Keyline conversation artifact (default true)." },
              name: { type: "string", description: "Optional PNG filename (default 'browser-screenshot.png')." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_diagnostics",
          description: "Inspect captured console.error / console.warn messages, uncaught page exceptions, and failed fetch/XHR network requests (>=400) from a webpage tab for web debugging.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              includeWarnings: { type: "boolean", description: "Include console.warn entries in addition to errors (default false)." },
              limit: { type: "integer", description: "Max diagnostic entries to return (1-60, default 30)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_request_takeover",
          description: "Pause web automation on this tab and invite the human user to take over directly inside Keyline's embedded browser (for login/QR scan, CAPTCHA, payment, final submit confirmation, or manual steps). Reveals this tab inside Keyline and surfaces a resume decision card on Desktop & Mobile IM. Returns once the user hands control back or cancels.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              reason: { type: "string", enum: ["login", "captcha", "payment", "confirm_submit", "manual_step"] },
              summary: { type: "string", description: "Clear 1-2 sentence instruction telling the user what to do before clicking '已完成，交还伙伴继续'." },
            },
            required: ["reason", "summary"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_close",
          description: "Close your task/agent's browser tab cleanly (never affects other tasks or user tabs).",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId to close; defaults to your task/agent's active tab." },
            },
            additionalProperties: false,
          },
        },
      );
    }

    const seenNames = new Set<string>();
    const deduped: McpToolDescriptor[] = [];
    for (const tool of tools) {
      if (seenNames.has(tool.name)) continue;
      seenNames.add(tool.name);
      deduped.push(annotateKeylineMcpTool(tool));
    }
    return deduped;
  }

  private async handleRpc(grant: McpRunGrant, method: string, params: Record<string, unknown>) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "keyline-local-mcp", version: "0.4.0" },
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: this.toolsForGrant(grant) };
      case "tools/call": {
        const name = String(params.name ?? "");
        const grantTools = this.toolsForGrant(grant);
        const allowed = grantTools.some((tool) => tool.name === name)
          || (name === "secretary_create_matter" && grantTools.some((tool) => tool.name === "matter_create"));
        if (!allowed) throw new Error(`当前伙伴无权调用 MCP 工具：${name}`);
        const args = (params.arguments && typeof params.arguments === "object"
          ? params.arguments : {}) as Record<string, unknown>;
        const payload = await this.executeTool(grant, name, args);
        return { content: [{ type: "text", text: JSON.stringify(payload) }] };
      }
      default:
        throw new Error(`Unsupported MCP method: ${method}`);
    }
  }

  private skillTemplateVars(): Record<string, string> {
    return {
      micro_tool_sources_dir: ensureToolSourcesRoot(this.store.dataDir),
      micro_tool_packages_dir: join(this.store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME),
      micro_tool_data_dir: join(this.store.dataDir, MICRO_TOOL_DATA_DIR_NAME),
    };
  }

  private syncPartnerSkills(partner: AgentProfile) {
    const effective = resolveEffectiveAgentSkills(this.store.skills.list(), partner);
    const runtimeSkillsDir = resolveAgentRuntimeSkillsDir(this.store.dataDir, partner.id);
    return syncAgentRuntimeSkills(runtimeSkillsDir, effective, {
      templateVars: this.skillTemplateVars(),
      readOnly: true,
    });
  }

  private async executeTool(grant: McpRunGrant, name: string, args: Record<string, unknown>): Promise<unknown> {
    const ws = this.store.workspace;

    switch (name) {
      case "team_list_agents": {
        const channel = ws.getChannel(grant.channelId);
        const loads = this.callbacks.listRunningAgentCounts();
        const rawEntries = channel.kind === "team" && channel.members?.length
          ? channel.members.map((member) => ({ profile: ws.getAgent(member.agentId), role: member.role }))
          : ws.listAgents(false, grant.agent.orgId).map((profile) => ({ profile, role: "worker" }));
        const capabilities = this.callbacks.getPartnerCapabilities?.(rawEntries.map((item) => item.profile)) ?? {};
        const formatAgentRow = (profile: AgentProfile, role: string) => {
          const effectiveMofli = profile.avatar?.mofli ?? designDistinctPartnerAppearance({
            id: profile.id,
            name: profile.name,
            roleTitle: profile.roleTitle,
            description: profile.description,
            isSecretary: profile.isSecretary,
          }).mofli;
          const appearance = describePartnerAppearance(effectiveMofli);
          const cap = capabilities[profile.id];
          return {
            id: profile.id, slug: profile.slug, name: profile.name,
            ...(profile.roleTitle ? { roleTitle: profile.roleTitle } : {}),
            description: profile.description, role,
            isSecretary: Boolean(profile.isSecretary),
            canManagePartners: Boolean(profile.mcpPolicy?.partnerAdmin),
            ...(cap?.skills.length ? { skills: cap.skills } : {}),
            ...(cap?.mcpServers.length ? { mcpServers: cap.mcpServers } : {}),
            ...(cap?.connectors.length ? { connectors: cap.connectors } : {}),
            ...(cap?.defaultCwd ? { defaultCwd: cap.defaultCwd } : {}),
            workspacePolicy: profile.workspacePolicy,
            ...(cap?.runtimeHealth ? { runtime: cap.runtimeHealth } : {}),
            ...(appearance ? { appearance: appearance.summary, color: appearance.colorId ?? appearance.colorHex, material: appearance.material } : {}),
            activeRuns: loads[profile.id] ?? 0, maxConcurrency: profile.maxConcurrency,
            chatLink: `keyline://agent/${profile.id}`,
            configLink: `keyline://agent/${profile.id}/config`,
          };
        };
        return rawEntries.map(({ profile, role }) => formatAgentRow(profile, role));
      }

      case "team_create_task": {
        const title = String(args.title ?? "").trim();
        const text = String(args.text ?? "").trim();
        if (!title || !text) throw new Error("任务标题和内容不能为空。");
        const channel = ws.getChannel(grant.channelId);
        const assigneeAgentId = typeof args.assigneeAgentId === "string" && args.assigneeAgentId.trim()
          ? args.assigneeAgentId.trim() : grant.agentId;
        ws.getAgent(assigneeAgentId);
        const reviewerAgentId = typeof args.reviewerAgentId === "string" && args.reviewerAgentId.trim()
          ? args.reviewerAgentId.trim() : undefined;
        if (reviewerAgentId) ws.getAgent(reviewerAgentId);
        const task = this.store.createBackgroundTask({
          requestId: `mcp:${grant.runId}:${randomBytes(6).toString("hex")}`,
          title, text,
          channelId: grant.channelId,
          creatorAgentId: grant.agentId,
          assigneeAgentId,
          reviewerAgentId,
          parentTaskId: grant.taskId,
          workspaceMode: typeof args.workspaceMode === "string"
            ? args.workspaceMode as "shared" | "isolated_dir" | "git_worktree" : undefined,
          maxReviewRounds: channel.guardrails.maxReviewRounds,
          priority: typeof args.priority === "number" ? args.priority : 0,
        });
        const deps = Array.isArray(args.dependsOnTaskIds) ? args.dependsOnTaskIds : [];
        for (const dep of deps) {
          if (typeof dep === "string" && dep.trim()) ws.addDependency(task.id, dep.trim());
        }
        this.callbacks.onTaskCreated(task.id, grant.channelId);
        return { taskId: task.id, status: task.status, assigneeAgentId, reviewerAgentId, dependsOn: ws.listDependencies(task.id) };
      }

      case "team_get_task": {
        const taskId = String(args.taskId ?? "").trim();
        const detail = this.store.backgroundDetail(taskId, false);
        if (detail.task.channelId && detail.task.channelId !== grant.channelId) {
          throw new Error("不能跨频道访问该任务。");
        }
        return {
          task: detail.task,
          reviews: ws.listReviews(taskId),
          dependenciesMet: ws.areDependenciesMet(taskId),
        };
      }

      case "team_send_mail": {
        const mail = ws.sendMail({
          channelId: grant.channelId,
          taskId: typeof args.taskId === "string" ? args.taskId : grant.taskId,
          fromAgentId: grant.agentId,
          toAgentId: typeof args.toAgentId === "string" ? args.toAgentId : undefined,
          kind: args.kind as "delegate" | "question" | "answer" | "handoff" | "review_request" | "status",
          subject: String(args.subject ?? ""),
          body: String(args.body ?? ""),
          artifactIds: Array.isArray(args.artifactIds) ? args.artifactIds.map(String) : [],
          hopCount: typeof args.hopCount === "number" ? args.hopCount : 1,
        });
        this.callbacks.onMailSent(mail.id, grant.channelId, mail.toAgentId, args.autoWake === true);
        return mail;
      }

      case "team_read_mail": {
        const messages = ws.listMail({
          channelId: grant.channelId,
          toAgentId: grant.agentId,
          unreadOnly: args.unreadOnly === true,
          limit: typeof args.limit === "number" ? args.limit : 20,
        });
        if (args.markRead !== false && messages.length) {
          ws.markMailRead(messages.map(({ id }) => id));
        }
        return { messages };
      }

      case "team_submit_review": {
        return this.callbacks.onSubmitReview({
          taskId: String(args.taskId ?? ""),
          reviewerAgentId: grant.agentId,
          verdict: args.verdict as Exclude<ReviewVerdict, "pending">,
          summary: String(args.summary ?? ""),
          issues: Array.isArray(args.issues) ? args.issues.map(String) : [],
        });
      }

      case "matter_create":
      case "secretary_create_matter": {
        const title = String(args.title ?? "").trim();
        const brief = String(args.brief ?? "").trim();
        if (!title || !brief) throw new Error("事项标题和任务说明不能为空。");
        const canDelegateTeam = grant.agent.mcpPolicy.team !== false;
        const agents = ws.listAgents(false, grant.agent.orgId);
        const requestedOwner = typeof args.ownerAgentId === "string" && args.ownerAgentId.trim()
          ? args.ownerAgentId.trim() : undefined;
        let ownerAgent: AgentProfile | undefined;
        if (!canDelegateTeam) {
          ownerAgent = grant.agent;
        } else if (requestedOwner) {
          ownerAgent = ws.getAgent(requestedOwner);
        } else if (!grant.agent.isSecretary) {
          // A specialist chatting directly with the user owns the task by default unless explicitly delegating.
          ownerAgent = grant.agent;
        } else if (agents.length > 0) {
          const capabilities = this.callbacks.getPartnerCapabilities?.(agents);
          ownerAgent = selectBestOwnerLocally(
            agents,
            title,
            brief,
            this.callbacks.listRunningAgentCounts(),
            capabilities,
          ).owner;
        } else {
          ownerAgent = agents.find((a) => a.id === DEFAULT_SECRETARY_AGENT_ID) ?? grant.agent;
        }
        const collaboratorIds = canDelegateTeam && Array.isArray(args.collaboratorAgentIds)
          ? [...new Set(args.collaboratorAgentIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0 && id !== ownerAgent!.id))]
          : [];
        for (const cid of collaboratorIds) ws.getAgent(cid);
        const bossSummary = typeof args.bossSummary === "string" && args.bossSummary.trim()
          ? boundText(args.bossSummary.trim(), 180)
          : (ownerAgent.id === grant.agentId ? `已由 ${ownerAgent.name} 开启后台推进` : `已交由 ${ownerAgent.name} 牵头推进`);
        let resolvedProjectId: string | undefined;
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          const foundProject = ws.findProject(args.projectId.trim());
          if (foundProject && (!grant.agent.orgId || foundProject.orgId === grant.agent.orgId)) {
            resolvedProjectId = foundProject.id;
          }
        }
        const matter = this.store.createBackgroundTask({
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          requestId: `matter:${grant.runId}:${randomBytes(6).toString("hex")}`,
          title: boundText(title, 240),
          text: brief,
          sourceRunId: grant.runId,
          channelId: grant.channelId,
          creatorAgentId: grant.agentId,
          assigneeAgentId: ownerAgent.id,
          ownerAgentId: ownerAgent.id,
          collaboratorIds,
          taskKind: "matter",
          matterPhase: "planning",
          bossSummary,
        });
        ws.sendMail({
          channelId: grant.channelId,
          taskId: matter.id,
          rootTaskId: matter.id,
          fromAgentId: grant.agentId,
          toAgentId: ownerAgent.id,
          kind: "delegate",
          subject: ownerAgent.id === grant.agentId ? `开启任务：${matter.title}` : `任务指派：${matter.title}`,
          body: brief,
          metadata: { collaboratorIds },
        });
        this.callbacks.onTaskCreated(matter.id, grant.channelId);
        return {
          matterId: matter.id,
          title: matter.title,
          ownerAgentId: ownerAgent.id,
          ownerName: ownerAgent.name,
          collaboratorIds,
          matterPhase: matter.matterPhase,
          taskLink: `keyline://task/${matter.id}`,
          ownerChatLink: `keyline://agent/${ownerAgent.id}`,
        };
      }

      case "team_plan_subtasks": {
        const currentTask = grant.taskId ? this.store.background.findTask(grant.taskId) : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : (currentTask?.rootTaskId ?? currentTask?.id);
        if (!rootTaskId) throw new Error("请指定需要拆解的顶层事项标识（rootTaskId）。");
        const matter = this.store.background.task(rootTaskId);
        const steps = Array.isArray(args.steps) ? args.steps as Record<string, unknown>[] : [];
        if (!steps.length) throw new Error("至少需要拆解 1 个子步骤。");
        const channel = ws.getChannel(grant.channelId);
        const keyToTaskId = new Map<string, string>();
        const created: { key: string; taskId: string; title: string; assigneeAgentId: string; dependsOn: string[] }[] = [];

        for (const step of steps) {
          const key = String(step.key ?? "").trim();
          const title = String(step.title ?? "").trim();
          const text = String(step.text ?? "").trim();
          if (!key || !title || !text) throw new Error("每个子步骤必须包含 key、title 和 text。");
          const assigneeAgentId = typeof step.assigneeAgentId === "string" && step.assigneeAgentId.trim()
            ? step.assigneeAgentId.trim() : grant.agentId;
          ws.getAgent(assigneeAgentId);
          const reviewerAgentId = typeof step.reviewerAgentId === "string" && step.reviewerAgentId.trim()
            ? step.reviewerAgentId.trim() : undefined;
          if (reviewerAgentId) ws.getAgent(reviewerAgentId);
          const sub = this.store.createBackgroundTask({
            requestId: `plan:${rootTaskId}:${key}:${randomBytes(4).toString("hex")}`,
            title, text,
            channelId: grant.channelId,
            creatorAgentId: grant.agentId,
            assigneeAgentId,
            reviewerAgentId,
            parentTaskId: matter.id,
            rootTaskId: matter.id,
            taskKind: "subtask",
            maxReviewRounds: channel.guardrails.maxReviewRounds,
            priority: typeof step.priority === "number" ? step.priority : 0,
          });
          keyToTaskId.set(key, sub.id);
          ws.sendMail({
            channelId: grant.channelId,
            taskId: sub.id,
            rootTaskId: matter.id,
            fromAgentId: grant.agentId,
            toAgentId: assigneeAgentId,
            kind: "delegate",
            subject: `分工子任务：${title}`,
            body: text,
            metadata: { stepKey: key, reviewerAgentId },
          });
          created.push({ key, taskId: sub.id, title, assigneeAgentId, dependsOn: [] });
        }

        for (let i = 0; i < steps.length; i++) {
          const depKeys = Array.isArray(steps[i]?.dependsOnKeys) ? steps[i]!.dependsOnKeys as unknown[] : [];
          const entry = created[i]!;
          for (const dk of depKeys) {
            if (typeof dk === "string" && keyToTaskId.has(dk.trim())) {
              const depId = keyToTaskId.get(dk.trim())!;
              ws.addDependency(entry.taskId, depId);
              entry.dependsOn.push(depId);
            }
          }
        }

        this.store.recomputeMatterProgress(matter.id);
        this.store.updateMatterMeta(matter.id, {
          matterPhase: "running",
          bossSummary: typeof args.bossSummary === "string" && args.bossSummary.trim()
            ? boundText(args.bossSummary.trim(), 180)
            : `已拆解为 ${created.length} 项步骤并启动协作`,
        });
        this.callbacks.onTaskCreated(created[0]!.taskId, grant.channelId);
        return { rootTaskId: matter.id, created };
      }

      case "team_handoff": {
        const toAgentId = String(args.toAgentId ?? "").trim();
        const subject = String(args.subject ?? "").trim();
        const summary = String(args.summary ?? "").trim();
        if (!toAgentId || !subject || !summary) throw new Error("交接对象、主题与摘要不能为空。");
        ws.getAgent(toAgentId);
        const taskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : grant.taskId;
        const currentTask = taskId ? this.store.background.findTask(taskId) : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : (currentTask?.rootTaskId ?? currentTask?.id);
        const nextAction = typeof args.nextAction === "string" && args.nextAction.trim() ? args.nextAction.trim() : undefined;
        const mail = ws.sendMail({
          channelId: grant.channelId,
          taskId,
          rootTaskId,
          fromAgentId: grant.agentId,
          toAgentId,
          kind: "handoff",
          subject,
          body: nextAction ? `${summary}\n\n下一步期望动作：${nextAction}` : summary,
          artifactIds: Array.isArray(args.artifactIds) ? args.artifactIds.map(String) : [],
          metadata: { ...(nextAction ? { nextAction } : {}) },
          hopCount: 1,
        });
        this.callbacks.onMailSent(mail.id, grant.channelId, toAgentId, args.autoWake === true);
        return mail;
      }

      case "team_retry_subtask": {
        const taskId = String(args.taskId ?? "").trim();
        const feedback = String(args.feedback ?? "").trim();
        if (!taskId || !feedback) throw new Error("请提供需要自救的子任务标识与修正说明。");
        const target = this.store.background.task(taskId);
        const rootTaskId = target.rootTaskId ?? target.id;
        const reassignTo = typeof args.reassignToAgentId === "string" && args.reassignToAgentId.trim()
          ? args.reassignToAgentId.trim() : undefined;
        if (reassignTo) ws.getAgent(reassignTo);
        if (rootTaskId !== taskId) {
          this.store.cancelQueuedRecoveries(rootTaskId, "负责人已重新调度该步骤", taskId);
        }
        const updated = reassignTo
          ? this.store.reassignBackgroundTask(taskId, reassignTo, feedback)
          : this.store.requeueTaskWithFeedback(taskId, feedback);
        ws.sendMail({
          channelId: grant.channelId,
          taskId: updated.id,
          rootTaskId,
          fromAgentId: grant.agentId,
          toAgentId: updated.assigneeAgentId,
          kind: "recovery_action",
          subject: reassignTo ? `负责人自救（更换执行人）：${updated.title}` : `负责人自救（补充思路重试）：${updated.title}`,
          body: feedback,
          metadata: { reassignTo },
        });
        this.store.updateMatterMeta(rootTaskId, {
          matterPhase: "running",
          bossSummary: typeof args.bossSummary === "string" && args.bossSummary.trim()
            ? boundText(args.bossSummary.trim(), 180)
            : `负责人已完成内部排查并重新调度「${boundText(updated.title, 48)}」`,
        });
        this.callbacks.onTaskCreated(updated.id, grant.channelId);
        return { taskId: updated.id, status: updated.status, assigneeAgentId: updated.assigneeAgentId };
      }

      case "team_skip_subtask": {
        const taskId = String(args.taskId ?? "").trim();
        const reason = String(args.reason ?? "").trim();
        if (!taskId || !reason) throw new Error("请提供需要跳过的子任务标识与跳过原因。");
        const target = this.store.background.task(taskId);
        if (target.channelId && target.channelId !== grant.channelId) {
          throw new Error("不能跨频道操作该子任务。");
        }
        if (target.taskKind !== "subtask" || !target.rootTaskId || target.rootTaskId === target.id) {
          throw new Error("只能跳过顶层事项下的子步骤，不能跳过主任务。");
        }
        if (target.status === "running") {
          throw new Error("该子步骤正在执行中，无法跳过。");
        }
        const rootTaskId = target.rootTaskId;
        if (target.status === "completed") {
          return { taskId: target.id, rootTaskId, status: target.status, skipped: false, alreadyCompleted: true };
        }
        this.store.cancelQueuedRecoveries(rootTaskId, reason, taskId);
        const updated = this.store.skipBackgroundTask(taskId, reason);
        ws.sendMail({
          channelId: grant.channelId,
          taskId: updated.id,
          rootTaskId,
          fromAgentId: grant.agentId,
          toAgentId: updated.assigneeAgentId,
          kind: "recovery_action",
          subject: `负责人跳过/关闭子步骤：${updated.title}`,
          body: reason,
          metadata: { action: "skip" },
        });
        if (this.callbacks.onSubtaskSkipped) {
          this.callbacks.onSubtaskSkipped(updated.id, grant.channelId, reason);
        } else {
          this.callbacks.onMatterChanged?.(grant.channelId);
        }
        return { taskId: updated.id, rootTaskId, status: updated.status, skipped: true };
      }

      case "team_escalate_to_boss": {
        const currentTask = grant.taskId ? this.store.background.findTask(grant.taskId) : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : (currentTask?.rootTaskId ?? currentTask?.id);
        if (!rootTaskId) throw new Error("找不到关联的顶层事项。");
        const title = String(args.title ?? "").trim();
        const summary = String(args.summary ?? "").trim();
        if (!title || !summary) throw new Error("决策卡标题和摘要不能为空。");
        const attempted = Array.isArray(args.attempted) ? args.attempted.map(String) : undefined;
        const explicitQuestionKind = isDecisionQuestionKind(args.questionKind) ? args.questionKind : undefined;
        const normalizedOptions = normalizeStructuredDecisionOptions(args.options, {
          questionKind: explicitQuestionKind,
          inferRecommended: true,
        });
        const options = normalizedOptions.length > 0 ? normalizedOptions : undefined;
        const questionKind = inferDecisionQuestionKind(options, explicitQuestionKind);
        const recommendation = typeof args.recommendation === "string" && args.recommendation.trim()
          ? boundText(args.recommendation.replace(/\s+/g, " ").trim(), 220)
          : undefined;
        const reversibility = isDecisionReversibility(args.reversibility) ? args.reversibility : undefined;
        const preferenceKey = typeof args.preferenceKey === "string" && args.preferenceKey.trim()
          ? args.preferenceKey.trim().slice(0, 80)
          : undefined;
        const taskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : grant.taskId;
        if (this.callbacks.onEscalateToBoss) {
          const escalated = this.callbacks.onEscalateToBoss({
            rootTaskId,
            taskId,
            ownerAgentId: grant.agentId,
            title,
            summary,
            attempted,
            options,
            questionKind,
            recommendation,
            reversibility,
            preferenceKey,
          });
          return {
            ...(escalated && typeof escalated === "object" ? escalated as Record<string, unknown> : { approval: escalated }),
            instruction: "决策卡已呈报给老板。请立即简短说明待确认事项并结束本轮运行；老板拍板后系统会自动唤醒你继续推进，切勿在等待期间继续轮询或重复操作。",
          };
        }
        const approval = ws.createApproval({
          channelId: grant.channelId,
          taskId,
          rootTaskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "owner_escalation",
          title,
          summary,
          attempted,
          options,
          detail: {
            rootTaskId,
            taskId,
            questionKind,
            ...(recommendation ? { recommendation } : {}),
            ...(reversibility ? { reversibility } : {}),
            ...(preferenceKey ? { preferenceKey } : {}),
          },
        });
        this.store.updateMatterMeta(rootTaskId, { matterPhase: "needs_boss", bossSummary: `待你拍板：${boundText(title, 120)}` });
        this.callbacks.onMatterChanged?.(grant.channelId);
        return approval;
      }

      case "boss_ask_decision": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅允许在本人对话中发起结构化拍板卡。");
        }
        const title = String(args.title ?? "").trim();
        const summary = String(args.summary ?? "").trim();
        if (!title || !summary) throw new Error("决策卡标题和摘要不能为空。");
        const explicitQuestionKind = isDecisionQuestionKind(args.questionKind) ? args.questionKind : undefined;
        let options = normalizeStructuredDecisionOptions(args.options, {
          questionKind: explicitQuestionKind ?? "judgment",
          inferRecommended: true,
        });
        if (options.length === 0) {
          options = normalizeStructuredDecisionOptions([], { questionKind: "judgment" });
        }
        const questionKind = inferDecisionQuestionKind(options, explicitQuestionKind);
        const recommendation = typeof args.recommendation === "string" && args.recommendation.trim()
          ? boundText(args.recommendation.replace(/\s+/g, " ").trim(), 220)
          : undefined;
        const reversibility = isDecisionReversibility(args.reversibility) ? args.reversibility : undefined;
        const preferenceKey = typeof args.preferenceKey === "string" && args.preferenceKey.trim()
          ? args.preferenceKey.trim().slice(0, 80)
          : undefined;
        const detail: Record<string, unknown> = {
          source: "direct_decision",
          questionKind,
          ...(recommendation ? { recommendation } : {}),
          ...(reversibility ? { reversibility } : {}),
          ...(preferenceKey ? { preferenceKey } : {}),
        };
        const abortSignal = this.callbacks.getRunAbortSignal?.(grant.runId);
        if (this.callbacks.requestDecisionCard) {
          const decision = await this.callbacks.requestDecisionCard(
            {
              channelId: grant.channelId,
              ...(grant.taskId ? { taskId: grant.taskId } : {}),
              ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
              runId: grant.runId,
              agentId: grant.agentId,
              title,
              summary,
              options,
              detail,
            },
            abortSignal,
          );
          const chosenOpt = decision.chosenOptionId
            ? options.find((o) => o.id === decision.chosenOptionId)
            : undefined;
          return {
            status: decision.status,
            ...(decision.chosenOptionId ? { chosenOptionId: decision.chosenOptionId } : {}),
            chosenLabel: chosenOpt?.label ?? (decision.status === "approved" ? "同意继续" : "暂不采用"),
            ...(decision.note ? { note: decision.note } : {}),
            ...(decision.rememberedPreference ? { rememberedPreference: decision.rememberedPreference } : {}),
          };
        }
        const fallbackStatus = await this.callbacks.requestApproval({
          channelId: grant.channelId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "owner_escalation",
          title,
          detail,
        });
        return { status: fallbackStatus };
      }

      case "boss_request_secret": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅允许在本人桌面对话或任务中发起机密盲填请求。");
        }
        if (!this.callbacks.requestSecretInput) {
          throw new Error("当前运行环境暂不支持机密盲填卡片。");
        }
        const title = boundText(String(args.title ?? "").trim(), 80);
        const summary = boundText(String(args.summary ?? "").trim(), 480);
        const targetKind = String(args.targetKind ?? "").trim();
        if (!title || !summary) throw new Error("机密录入卡的标题和说明不能为空。");
        const rawFields = Array.isArray(args.fields) ? args.fields : [];
        if (rawFields.length === 0 || rawFields.length > 8) {
          throw new Error("请提供 1~8 个机密录入字段。");
        }

        const fields: SecretInputFieldSpec[] = [];
        const seenFieldIds = new Set<string>();
        for (const item of rawFields) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const obj = item as Record<string, unknown>;
          const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 64) : "";
          const label = typeof obj.label === "string" ? boundText(obj.label.trim(), 80) : "";
          if (!id || !label || seenFieldIds.has(id)) continue;
          seenFieldIds.add(id);
          const targetKey = typeof obj.targetKey === "string" && obj.targetKey.trim()
            ? obj.targetKey.trim().slice(0, 64)
            : id;
          const placeholder = typeof obj.placeholder === "string" && obj.placeholder.trim()
            ? boundText(obj.placeholder.trim(), 100)
            : undefined;
          const hint = typeof obj.hint === "string" && obj.hint.trim()
            ? boundText(obj.hint.trim(), 180)
            : undefined;
          const required = obj.required === false ? false : true;
          const mcpFieldKind = obj.mcpFieldKind === "header" ? "header" : (obj.mcpFieldKind === "env" ? "env" : undefined);
          fields.push({
            id,
            label,
            targetKey,
            required,
            ...(placeholder ? { placeholder } : {}),
            ...(hint ? { hint } : {}),
            ...(mcpFieldKind ? { mcpFieldKind } : {}),
          });
        }
        if (fields.length === 0) {
          throw new Error("请至少提供一个有效的机密字段（包含 id 和 label）。");
        }

        let target: SecretInputTarget;
        let targetSummary: string;

        if (targetKind === "tool_secret") {
          const toolRef = String(args.toolId ?? "").trim();
          if (!toolRef) throw new Error("targetKind='tool_secret' 时必须指定 toolId 或 slug。");
          const tool = ws.getTool(toolRef);
          if (!tool.permissions.includes("secrets")) {
            throw new Error(`微工具「${tool.title}」尚未声明 secrets 权限。请先为工具添加 secrets 权限并使用 ctx.secrets，或若该工具直接读取系统钥匙串，请改用 targetKind='keychain_generic'。`);
          }
          for (const field of fields) {
            validateToolSecretKeyName(field.targetKey ?? field.id);
          }
          const grantProjectId = (grant.rootTaskId ? this.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
            ?? (grant.taskId ? this.store.background.findTask(grant.taskId)?.projectId : undefined);
          const explicitProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined;
          const projectScope = tool.scopeMode === "project_bound"
            ? (explicitProjectId ?? grantProjectId ?? undefined)
            : undefined;
          target = {
            kind: "tool_secret",
            toolId: tool.id,
            toolSlug: tool.slug,
            toolTitle: tool.title,
            ...(projectScope ? { projectScope } : {}),
          };
          targetSummary = projectScope
            ? `Keyline 工具密钥库 · ${tool.title}（${tool.slug} · 项目隔离）`
            : `Keyline 工具密钥库 · ${tool.title}（${tool.slug}）`;
        } else if (targetKind === "keychain_generic") {
          const service = String(args.service ?? "").trim();
          const account = String(args.account ?? "").trim();
          const controlRe = /[\u0000-\u001f\u007f]/;
          if (!service || service.length > 128 || controlRe.test(service)) {
            throw new Error("targetKind='keychain_generic' 需要有效的 service（1~128 个非控制字符）。");
          }
          if (!account || account.length > 128 || controlRe.test(account)) {
            throw new Error("targetKind='keychain_generic' 需要有效的 account（1~128 个非控制字符）。");
          }
          const lowerSvc = service.toLowerCase();
          const reserved = new Set([
            "login", "system", "icloud", "airport",
            "chrome safe storage", "chromium safe storage", "brave safe storage",
            "microsoft edge safe storage", "arc safe storage", "opera safe storage",
            "1password", "bitwarden", "keepass", "keepassxc", "keyline",
          ]);
          if (lowerSvc.startsWith("com.apple.") || lowerSvc.startsWith("apple.") || lowerSvc.startsWith("dev.keyline") || reserved.has(lowerSvc)) {
            throw new Error("安全策略禁止通过通用盲填写入系统保留或浏览器敏感钥匙串项。");
          }
          if (fields.length !== 1) {
            throw new Error("targetKind='keychain_generic' 仅支持录入单个密码/令牌字段。");
          }
          target = { kind: "keychain_generic", service, account };
          targetSummary = `系统钥匙串 · ${service} / ${account}`;
        } else if (targetKind === "mcp_secret") {
          const serverRef = String(args.mcpServerId ?? "").trim();
          if (!serverRef) throw new Error("targetKind='mcp_secret' 时必须指定 mcpServerId。");
          const server = ws.listMcpServers(false).find((s) => s.id === serverRef || s.name === serverRef);
          if (!server) throw new Error(`未找到 MCP 服务：${serverRef}`);
          for (const field of fields) {
            const key = (field.targetKey ?? field.id).trim();
            if (!key || /[\s\u0000-\u001f]/.test(key)) {
              throw new Error(`MCP 密钥字段名无效：${field.id}`);
            }
          }
          target = { kind: "mcp_secret", serverId: server.id, serverName: server.name };
          targetSummary = `Keyline MCP 密钥库 · ${server.name}`;
        } else if (targetKind === "connector_secret") {
          const epRef = String(args.endpointId ?? "").trim();
          if (!epRef) throw new Error("targetKind='connector_secret' 时必须指定 endpointId。");
          const endpoint = this.store.connectors.getEndpoint(epRef)
            ?? (() => {
              const binding = this.store.connectors.getBinding(epRef);
              return binding ? this.store.connectors.getEndpoint(binding.endpointId) : undefined;
            })();
          if (!endpoint) throw new Error(`未找到连接器端点：${epRef}`);
          target = {
            kind: "connector_secret",
            endpointId: endpoint.id,
            credentialKey: endpoint.credentialKey,
            platform: endpoint.platform,
            endpointLabel: endpoint.label,
          };
          targetSummary = `Keyline 连接器密钥库 · ${endpoint.label}（${platformDisplayName(endpoint.platform)}）`;
        } else {
          throw new Error(`不支持的机密写入目标类型：${targetKind}`);
        }

        const options: DecisionOption[] = [
          {
            id: "secret_saved",
            label: "安全保存至本机钥匙串",
            description: "由桌面宿主直写系统钥匙串，不进入对话上下文",
            tone: "primary",
            recommended: true,
          },
          {
            id: "cancel",
            label: "暂不配置",
            tone: "destructive",
          },
        ];

        const detail: Record<string, unknown> = {
          desktopOnly: true,
          target,
          targetSummary,
          fields,
        };
        const abortSignal = this.callbacks.getRunAbortSignal?.(grant.runId);
        const decision = await this.callbacks.requestSecretInput(
          {
            channelId: grant.channelId,
            ...(grant.taskId ? { taskId: grant.taskId } : {}),
            ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
            runId: grant.runId,
            agentId: grant.agentId,
            title,
            summary,
            options,
            detail,
          },
          abortSignal,
        );

        if (decision.status === "approved" && decision.secretFulfilled) {
          return {
            status: "saved",
            configured: true,
            targetKind: target.kind,
            targetSummary,
            savedFieldIds: decision.secretFulfilled.savedFieldIds,
          };
        }
        return {
          status: "cancelled",
          configured: false,
          targetKind: target.kind,
          targetSummary,
        };
      }

      case "boss_request_capability": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅允许在本人会话或任务中向主人申请开通 Keyline 宿主权限。");
        }
        const rawCap = String(args.capability ?? "").trim();
        if (rawCap !== "extensions" && rawCap !== "partner_admin" && rawCap !== "team" && rawCap !== "memory_write") {
          throw new Error(`不支持申请的权限类型：${rawCap || "(空)"}。可选值：extensions、partner_admin、team、memory_write。`);
        }
        const capability: PartnerCapabilityKey = rawCap;
        const reason = boundText(String(args.reason ?? "").trim(), 480);
        if (!reason) {
          throw new Error("申请开通权限时必须说明原因（reason）。");
        }
        const nextStep = typeof args.nextStep === "string" && args.nextStep.trim()
          ? boundText(args.nextStep.trim(), 200)
          : undefined;
        const requestedToolRef = capability === "extensions" && typeof args.toolId === "string" && args.toolId.trim()
          ? args.toolId.trim()
          : undefined;

        const CAPABILITY_META: Record<PartnerCapabilityKey, {
          label: string;
          description: string;
          unlockedTools: string[];
        }> = {
          extensions: {
            label: "Keyline 微工具与扩展",
            description: "开发、沙箱自测、安装、运行和管理 Keyline 本地小工具",
            unlockedTools: [
              "keyline_list_tools",
              "keyline_run_tool",
              "keyline_inspect_tool_package",
              "keyline_test_micro_tool",
              "keyline_save_micro_tool",
              "keyline_import_tool_package",
              "keyline_export_tool_package",
              "keyline_manage_tool",
            ],
          },
          partner_admin: {
            label: "伙伴与工作台管理",
            description: "创建或修改伙伴、接入外部渠道、管理技能与外部 MCP 服务",
            unlockedTools: [
              "team_upsert_agent",
              "connector_upsert",
              "connector_qr_begin",
              "skill_upsert",
              "skill_manage",
              "mcp_server_upsert",
            ],
          },
          team: {
            label: "团队协作与委派",
            description: "查看团队伙伴、发起跨伙伴任务与内部交接",
            unlockedTools: [
              "team_list_agents",
              "team_create_task",
              "team_get_task",
              "team_send_mail",
            ],
          },
          memory_write: {
            label: "长期记忆写入",
            description: "记录和更新你的工作偏好与长期记忆",
            unlockedTools: ["memory_propose"],
          },
        };

        const meta = CAPABILITY_META[capability];
        const latestAgent = ws.findAgent(grant.agentId) ?? grant.agent;
        const resolvedTool = requestedToolRef
          ? (() => {
              try {
                return ws.getTool(requestedToolRef);
              } catch {
                return undefined;
              }
            })()
          : undefined;

        const alreadyEnabledPolicy = capability === "extensions"
          ? latestAgent.mcpPolicy.extensions !== false
          : capability === "partner_admin"
            ? Boolean(latestAgent.mcpPolicy.partnerAdmin)
            : capability === "team"
              ? latestAgent.mcpPolicy.team !== false
              : Boolean(latestAgent.mcpPolicy.memoryWrite);

        const alreadyHasToolAccess = capability !== "extensions"
          ? alreadyEnabledPolicy
          : alreadyEnabledPolicy && (
              requestedToolRef
                ? (
                    latestAgent.extensionIds.includes("*")
                    || latestAgent.extensionIds.includes(requestedToolRef)
                    || (resolvedTool ? (latestAgent.extensionIds.includes(resolvedTool.id) || latestAgent.extensionIds.includes(resolvedTool.slug)) : false)
                  )
                : latestAgent.extensionIds.length > 0
            );

        if (alreadyHasToolAccess) {
          return {
            status: "already_granted",
            approved: true,
            granted: true,
            capability,
            capabilityLabel: meta.label,
            needsSessionRefresh: false,
            sessionWillAutoResume: false,
            instruction: `当前伙伴已拥有「${meta.label}」权限，请直接调用对应工具继续执行。`,
          };
        }

        const isSpecificToolWhitelistUpgrade = capability === "extensions" && alreadyEnabledPolicy && Boolean(requestedToolRef);
        const title = isSpecificToolWhitelistUpgrade
          ? `允许「${latestAgent.name}」使用小工具「${resolvedTool?.title ?? requestedToolRef}」？`
          : `允许「${latestAgent.name}」开启「${meta.label}」权限？`;

        const options: DecisionOption[] = [
          {
            id: "grant_capability",
            label: "一键开通并继续",
            description: "为该伙伴开启此项权限，并立即继续完成你的需求（可随时在伙伴设置中关闭）",
            tone: "primary",
            recommended: true,
          },
          {
            id: "reject",
            label: "暂不开通",
            description: "保持当前权限不变，不开启此项能力",
            tone: "destructive",
          },
        ];

        const detail: Record<string, unknown> = {
          capability,
          capabilityLabel: meta.label,
          capabilityDescription: meta.description,
          agentId: latestAgent.id,
          agentName: latestAgent.name,
          reason,
          ...(nextStep ? { nextStep } : {}),
          ...(requestedToolRef ? { requestedToolId: resolvedTool?.id ?? requestedToolRef } : {}),
          ...(resolvedTool ? { requestedToolTitle: resolvedTool.title } : {}),
          unlockedTools: meta.unlockedTools,
          reversibility: "two_way",
        };

        const abortSignal = this.callbacks.getRunAbortSignal?.(grant.runId);
        let decision: ApprovalDecisionResult;
        if (this.callbacks.requestCapabilityGrant) {
          decision = await this.callbacks.requestCapabilityGrant(
            {
              channelId: grant.channelId,
              ...(grant.taskId ? { taskId: grant.taskId } : {}),
              ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
              runId: grant.runId,
              agentId: grant.agentId,
              title,
              summary: reason,
              options,
              detail,
            },
            abortSignal,
          );
        } else {
          const simple = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            ...(grant.taskId ? { taskId: grant.taskId } : {}),
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "capability_grant",
            title,
            detail,
          });
          decision = { status: simple };
        }

        if (decision.status !== "approved") {
          return {
            status: "rejected",
            approved: false,
            granted: false,
            capability,
            capabilityLabel: meta.label,
            needsSessionRefresh: false,
            sessionWillAutoResume: false,
            ...(decision.note ? { note: decision.note } : {}),
            instruction: `主人暂未开通「${meta.label}」权限。请尊重决定，简短说明因未开通该权限暂无法完成目标操作，严禁擅自降级输出用户未要求的替代品（如独立 HTML 网页、源码 ZIP 或桌面操控脚本）。`,
          };
        }

        const nextPolicy: AgentMcpPolicy = {
          ...latestAgent.mcpPolicy,
          ...(capability === "extensions" ? { extensions: true } : {}),
          ...(capability === "partner_admin" ? { partnerAdmin: true } : {}),
          ...(capability === "team" ? { team: true } : {}),
          ...(capability === "memory_write" ? { memoryWrite: true } : {}),
        };
        let nextExtensionIds = [...latestAgent.extensionIds];
        if (capability === "extensions") {
          if (isSpecificToolWhitelistUpgrade && requestedToolRef) {
            const addId = resolvedTool?.id ?? requestedToolRef;
            if (!nextExtensionIds.includes("*") && !nextExtensionIds.includes(addId)) {
              nextExtensionIds = [...nextExtensionIds, addId];
            }
          } else if (nextExtensionIds.length === 0) {
            nextExtensionIds = ["*"];
          }
        }

        const persistedAgent = ws.upsertAgent({
          id: latestAgent.id,
          orgId: latestAgent.orgId,
          slug: latestAgent.slug,
          name: latestAgent.name,
          roleTitle: latestAgent.roleTitle,
          description: latestAgent.description,
          avatar: latestAgent.avatar,
          runtimeProviderId: latestAgent.runtimeProviderId,
          fallbackRuntimeProviderIds: latestAgent.fallbackRuntimeProviderIds,
          runtimeOverride: latestAgent.runtimeOverride,
          systemPrompt: latestAgent.systemPrompt,
          workspacePolicy: latestAgent.workspacePolicy,
          defaultCwd: latestAgent.defaultCwd,
          executionSafetyMode: latestAgent.executionSafetyMode,
          skillIds: latestAgent.skillIds,
          extensionIds: nextExtensionIds,
          mcpPolicy: nextPolicy,
          contextRules: latestAgent.contextRules,
          memoryMode: latestAgent.memoryMode,
          maxConcurrency: latestAgent.maxConcurrency,
          isSecretary: latestAgent.isSecretary,
          monthlyBudgetUsd: latestAgent.monthlyBudgetUsd,
          sortOrder: latestAgent.sortOrder,
        });
        grant.agent = persistedAgent;
        this.refreshRunGrantAgent(grant.runId, persistedAgent);
        this.callbacks.onMatterChanged?.(grant.channelId);

        const needsSessionRefresh = !alreadyEnabledPolicy;
        const sessionWillAutoResume = needsSessionRefresh && Boolean(this.callbacks.onCapabilityGranted);
        this.callbacks.onCapabilityGranted?.({
          runId: grant.runId,
          channelId: grant.channelId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
          agentId: grant.agentId,
          capability,
          capabilityLabel: meta.label,
          unlockedTools: meta.unlockedTools,
          needsSessionRefresh,
          ...(nextStep ? { nextStep } : {}),
        });

        return {
          status: "granted",
          approved: true,
          granted: true,
          capability,
          capabilityLabel: meta.label,
          unlockedTools: meta.unlockedTools,
          needsSessionRefresh,
          sessionWillAutoResume,
          instruction: sessionWillAutoResume
            ? `主人已一键开通「${meta.label}」权限。因为当前 CLI 会话的 MCP 工具列表是在启动时缓存的，请勿降级交付或让用户重试，只需立即用一句话结束本轮（如“已获得权限，正在继续为你完成”），Keyline 宿主将自动用包含新工具的会话无缝续跑并完成用户的原始需求。`
            : `主人已开通「${meta.label}」权限并立即生效，请直接调用对应工具继续完成用户的原始需求。`,
        };
      }

      case "artifact_list": {
        if (typeof args.taskId === "string" && args.taskId.trim()) {
          const detail = this.store.backgroundDetail(args.taskId.trim(), false);
          if (detail.task.channelId && detail.task.channelId !== grant.channelId) {
            throw new Error("不能跨频道读取产物。");
          }
          return { artifacts: detail.task.result?.artifacts ?? [] };
        }
        const rootId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const artifactMap = new Map<string, ReturnType<AgentStore["artifact"]>>();
        if (rootId) {
          for (const art of this.store.listMatterArtifacts(rootId)) artifactMap.set(art.id, art);
        }
        const snap = this.store.snapshot(undefined, grant.channelId);
        for (const run of snap.runs) {
          for (const art of run.artifacts) artifactMap.set(art.id, art);
        }
        for (const msg of snap.messages) {
          for (const art of msg.attachments) artifactMap.set(art.id, art);
        }
        return { artifacts: [...artifactMap.values()] };
      }

      case "artifact_read": {
        const id = String(args.artifactId ?? "").trim();
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const length = typeof args.length === "number" ? Math.min(args.length, 32_768) : 16_384;
        const chunk = this.store.readArtifact(id, offset, length);
        return {
          artifact: chunk.artifact,
          offset: chunk.offset,
          nextOffset: chunk.nextOffset,
          text: chunk.buffer.toString("utf8"),
        };
      }

      case "artifact_materialize": {
        const id = String(args.artifactId ?? "").trim();
        if (!id) throw new Error("请提供要落盘的附件标识（artifactId）。");
        const artifact = this.store.artifact(id);
        const bytes = this.store.readArtifactBytes(id);
        const scope = args.scope === "inputs" || args.scope === "shared" ? args.scope : "cwd";
        const orgWorkspaceDir = this.store.orgWorkspaceRoot(grant.agent.orgId);
        const targetRoot = scope === "inputs"
          ? join(grant.taskDir, "inputs")
          : scope === "shared"
            ? (grant.sharedDir ?? (grant.rootTaskId ? ensureMatterSharedDir(orgWorkspaceDir, grant.rootTaskId) : grant.cwd))
            : grant.cwd;
        const destPath = typeof args.destPath === "string" ? args.destPath : undefined;
        return materializeArtifactToDir(targetRoot, artifact, bytes, destPath);
      }

      case "shared_workspace_list": {
        const orgWorkspaceDir = this.store.orgWorkspaceRoot(grant.agent.orgId);
        const sharedDir = grant.sharedDir
          ?? (grant.rootTaskId ? ensureMatterSharedDir(orgWorkspaceDir, grant.rootTaskId) : undefined);
        if (!sharedDir) {
          return { sharedDir: null, files: [] };
        }
        return {
          sharedDir,
          files: listSharedWorkspaceFiles(sharedDir),
        };
      }

      case "artifact_publish": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) throw new Error("请提供要发布的文件路径。");
        const candidate = isAbsolute(rawPath) ? rawPath : join(grant.cwd, rawPath);
        if (!existsSync(candidate)) throw new Error("待发布的文件不存在。");
        if (basename(candidate) === "mcp.json") {
          throw new Error("不允许发布内部运行时配置文件。");
        }
        const inShared = Boolean(grant.sharedDir && isPathInside(grant.sharedDir, candidate));
        const orgSharedDir = grant.agent.orgId ? join(this.store.orgWorkspaceRoot(grant.agent.orgId), "shared") : undefined;
        const inOrgShared = Boolean(orgSharedDir && existsSync(orgSharedDir) && isPathInside(orgSharedDir, candidate));
        const isOwnerScope = (grant.externalTrustScope ?? "owner") === "owner";
        const toolSourcesRoot = isOwnerScope ? ensureToolSourcesRoot(this.store.dataDir) : undefined;
        const inToolSources = Boolean(toolSourcesRoot && isPathInside(toolSourcesRoot, candidate));
        if (!isPathInside(grant.taskDir, candidate) && !isPathInside(grant.cwd, candidate) && !inShared && !inOrgShared && !inToolSources) {
          throw new Error("只能发布当前任务目录、工作目录、事项共享目录或小工具源码目录内的文件。");
        }
        const stat = statSync(candidate);
        if (!stat.isFile() || stat.size > MAX_UPLOAD_BYTES) throw new Error("文件无效或超过 16 MB 上限。");
        const bytes = readFileSync(candidate);
        const name = typeof args.name === "string" && args.name.trim()
          ? args.name.trim() : candidate.split(/[\\/]/).pop() ?? "artifact";
        const mimeType = typeof args.mimeType === "string" && args.mimeType.trim()
          ? args.mimeType.trim() : inferMimeType(name);
        const artifact = this.store.putArtifact(grant.runId, name, mimeType, bytes);
        return { artifact, previewLink: `keyline://artifact/${artifact.id}` };
      }

      case "matter_doc_list": {
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const rawKind = typeof args.kind === "string" ? args.kind : undefined;
        const kind = rawKind === "plan" || rawKind === "review" || rawKind === "spec" || rawKind === "doc"
          ? rawKind as MatterDocumentKind : undefined;
        const documents = ws.listDocuments({
          channelId: grant.channelId,
          ...(rootTaskId ? { rootTaskId } : {}),
          ...(kind ? { kind } : {}),
        });
        return {
          documents: documents.map((d) => ({
            id: d.id,
            docKey: d.docKey,
            title: d.title,
            kind: d.kind,
            status: d.status,
            currentRevision: d.currentRevision,
            updatedAt: d.updatedAt,
          })),
        };
      }

      case "matter_doc_read": {
        const docId = typeof args.documentId === "string" && args.documentId.trim() ? args.documentId.trim() : undefined;
        const docKey = typeof args.docKey === "string" && args.docKey.trim() ? args.docKey.trim() : undefined;
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const doc = docId
          ? ws.getDocument(docId)
          : docKey
            ? ws.findDocumentByScopeKey({ channelId: grant.channelId, rootTaskId }, docKey)
            : undefined;
        if (!doc) throw new Error("找不到指定文档，请先调用 matter_doc_list 查看可用文档。");
        return doc;
      }

      case "matter_doc_write": {
        const rootTaskId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim() : grant.rootTaskId;
        const saved = ws.upsertDocument({
          channelId: grant.channelId,
          ...(rootTaskId ? { rootTaskId } : {}),
          docKey: String(args.docKey ?? "").trim(),
          title: String(args.title ?? "").trim(),
          ...(typeof args.kind === "string" ? { kind: args.kind as MatterDocumentKind } : {}),
          ...(typeof args.format === "string" ? { format: args.format as MatterDocumentFormat } : {}),
          content: String(args.content ?? ""),
          ...(typeof args.status === "string" ? { status: args.status as MatterDocumentStatus } : {}),
          ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
          ...(typeof args.baseRevision === "number" ? { baseRevision: args.baseRevision } : {}),
          authorType: "agent",
          authorAgentId: grant.agentId,
          sourceRunId: grant.runId,
        });
        this.callbacks.onMatterChanged?.(grant.channelId);
        return saved;
      }

      case "matter_report_handoff": {
        const targetId = typeof args.rootTaskId === "string" && args.rootTaskId.trim()
          ? args.rootTaskId.trim()
          : grant.rootTaskId;
        if (!targetId) throw new Error("当前不在顶层任务上下文中，无法上报交付尾卡。");
        const target = this.store.background.findTask(targetId);
        if (!target) throw new Error("找不到对应的任务。");
        const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
        const brief = normalizeHandoffBriefInput(args, "agent_tool", Date.now());
        if (!brief) throw new Error("交付尾卡缺少有效的 currentState。");
        this.store.updateMatterMeta(rootId, {
          handoffBrief: brief,
          bossSummary: brief.currentState,
          touchUpdatedAt: false,
        });
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { ok: true, rootTaskId: rootId, handoffBrief: brief };
      }

      case "memory_search": {
        const query = String(args.query ?? "").trim().toLowerCase();
        const allowedScopes = resolveReadableMemoryScopes(
          grant.agent,
          grant.channelId,
          grant.externalTrustScope ?? "owner",
        );
        const items = this.store.listMemory().filter((item) => {
          if (!allowedScopes.has(item.scope)) return false;
          if (!query) return true;
          return item.key.toLowerCase().includes(query) || item.value.toLowerCase().includes(query);
        });
        return { items: items.slice(0, 24) };
      }

      case "memory_propose": {
        const key = String(args.key ?? "").trim();
        const value = String(args.value ?? "").trim();
        if (!key || !value) throw new Error("记忆名称和内容不能为空。");
        if (CREDENTIAL_IN_MEMORY.test(`${key}\n${value}`)) throw new Error("凭据不能保存到长期记忆。");
        const target = resolveWritableMemoryScope(
          grant.agent,
          grant.channelId,
          args.scope,
          grant.externalTrustScope ?? "owner",
        );
        if (!target.allowed) throw new Error(target.reason);
        const saved = this.store.memoryUpdate(target.scope, key, boundText(value, 900), `agent:${grant.agentId}`);
        return {
          ...saved.record,
          ...(target.downgradedFromGlobal
            ? { note: "当前伙伴为读全局写私有模式，已自动保存到该伙伴的统一私有记忆。" }
            : {}),
        };
      }

      case "memory_forget": {
        const key = String(args.key ?? "").trim();
        if (!key) throw new Error("请提供要遗忘的记忆名称（key）。");
        const target = resolveForgettableMemoryScopes(
          grant.agent,
          grant.channelId,
          args.scope,
          grant.externalTrustScope ?? "owner",
        );
        if (!target.allowed) throw new Error(target.reason);
        for (const scope of target.scopes) {
          if (this.store.memoryDelete(scope, key)) {
            return { forgotten: true, scope, key };
          }
        }
        return { forgotten: false, scopesChecked: target.scopes, key };
      }

      case "partner_list_channel_threads": {
        const trustScope = grant.externalTrustScope ?? "owner";
        const platform = typeof args.platform === "string"
          && (args.platform === "desktop" || args.platform === "feishu" || args.platform === "dingtalk" || args.platform === "wechat" || args.platform === "wecom" || args.platform === "reddit" || args.platform === "webhook")
          ? args.platform
          : undefined;
        const allThreads = this.store.listPartnerChannelThreads(grant.agentId, platform);
        if (trustScope === "owner") {
          return { trustScope, threads: allThreads };
        }
        return {
          trustScope,
          threads: allThreads.filter((t) => t.channelId === grant.channelId),
          note: trustScope === "trusted_external"
            ? "当前为外部群聊，默认仅显示当前会话；如需跨渠道查阅其他对话历史，请调用 partner_search_channel_history 发起老板审批。"
            : "当前为外部非受信任渠道，仅允许访问当前会话。",
        };
      }

      case "partner_search_channel_history": {
        const trustScope = grant.externalTrustScope ?? "owner";
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const platform = typeof args.platform === "string"
          && (args.platform === "desktop" || args.platform === "feishu" || args.platform === "dingtalk" || args.platform === "wechat" || args.platform === "wecom" || args.platform === "reddit" || args.platform === "webhook")
          ? args.platform
          : undefined;
        const requestedChannelId = typeof args.channelId === "string" && args.channelId.trim()
          ? args.channelId.trim()
          : undefined;
        const includeOther = args.includeOtherChannels === true
          || Boolean(platform)
          || Boolean(requestedChannelId && requestedChannelId !== grant.channelId);
        const limit = typeof args.limit === "number" ? args.limit : 10;

        let allowedChannelIds: string[];
        if (trustScope === "owner") {
          const threads = this.store.listPartnerChannelThreads(grant.agentId, platform);
          allowedChannelIds = requestedChannelId
            ? threads.filter((t) => t.channelId === requestedChannelId).map((t) => t.channelId)
            : threads.map((t) => t.channelId);
        } else if (!includeOther) {
          allowedChannelIds = [grant.channelId];
        } else if (trustScope === "untrusted_external") {
          throw new Error("隐私保护策略：外部公开或未认证渠道禁止跨渠道查询其他对话记录。");
        } else {
          // trusted_external (e.g. multi-user Feishu group): require explicit Boss approval!
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "cross_channel_history",
            title: `允许「${grant.agent.name}」在外部群聊中跨渠道查阅历史记录？`,
            detail: {
              requestedPlatform: platform ?? "all",
              requestedChannelId: requestedChannelId ?? null,
              query: query || "(最近记录)",
              sourceChannelId: grant.channelId,
              sourceExternalTitle: grant.externalLink?.externalTitle ?? grant.channelId,
            },
          });
          if (decision !== "approved") {
            return { approved: false, turns: [], message: "老板未批准在当前外部群聊中跨渠道检索历史记录。" };
          }
          const threads = this.store.listPartnerChannelThreads(grant.agentId, platform);
          allowedChannelIds = requestedChannelId
            ? threads.filter((t) => t.channelId === requestedChannelId).map((t) => t.channelId)
            : threads.map((t) => t.channelId);
        }

        const turns = this.store.searchPartnerChannelHistory({
          agentId: grant.agentId,
          allowedChannelIds,
          query,
          limit,
        });
        return { approved: true, trustScope, total: turns.length, turns };
      }

      case "external_group_set_reply_mode": {
        if (!this.callbacks.onSetExternalReplyMode || grant.externalLink?.sourceKind !== "group" || !grant.externalInboundMessageId) {
          throw new Error("当前对话不是可切换回复方式的外部群聊回合。");
        }
        const rawMode = String(args.mode ?? "").trim();
        if (rawMode !== "reply_message" && rawMode !== "reply_in_thread" && rawMode !== "new_topic") {
          throw new Error("mode 必须是 reply_message、reply_in_thread 或 new_topic 之一。");
        }
        const effectiveMode: ConnectorReplyMode = rawMode === "reply_in_thread" && !grant.externalSupportsThreads
          ? "reply_message"
          : rawMode;
        const reason = typeof args.reason === "string" && args.reason.trim()
          ? args.reason.trim().slice(0, 200)
          : undefined;
        this.callbacks.onSetExternalReplyMode({
          runId: grant.runId,
          channelId: grant.channelId,
          mode: effectiveMode,
          reason,
        });
        const modeDesc = effectiveMode === "reply_in_thread"
          ? "在原消息下以话题形式回复（reply_in_thread）"
          : effectiveMode === "new_topic"
            ? "在群内直接发送独立新消息 / 开新话题（new_topic）"
            : "在群主消息流中直接引用回复原消息（reply_message）";
        return {
          ok: true,
          mode: effectiveMode,
          supportsThreads: Boolean(grant.externalSupportsThreads),
          ...(reason ? { reason } : {}),
          note: `本轮最终回复将采用：${modeDesc}。现在直接输出最终回复内容即可，无需重复发送。`,
        };
      }

      case "external_group_relay": {
        if (!this.callbacks.onExecuteGroupRelay) {
          throw new Error("当前运行时未启用群内接力能力。");
        }
        const toAgentId = String(args.toAgentId ?? "").trim();
        const message = String(args.message ?? "").trim();
        const handoffSummary = typeof args.handoffSummary === "string" && args.handoffSummary.trim()
          ? args.handoffSummary.trim()
          : undefined;
        if (!toAgentId || !message) {
          throw new Error("external_group_relay 需要目标伙伴 ID (toAgentId) 和群内消息内容 (message)。");
        }
        return this.callbacks.onExecuteGroupRelay({
          fromAgentId: grant.agentId,
          fromChannelId: grant.channelId,
          toAgentId,
          message,
          handoffSummary,
          activeRelay: grant.relayContext,
          rootHumanMessageId: grant.rootHumanMessageId,
        });
      }

      case "keyline_list_tools": {
        const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
        const allowAll = latestAgent.extensionIds.includes("*");
        const allowedSet = new Set(latestAgent.extensionIds);
        const rawSource = typeof args.sourceKind === "string" ? args.sourceKind : undefined;
        const sourceKind = rawSource === "builtin" || rawSource === "agent_authored"
          || rawSource === "community_package" || rawSource === "community_mcp"
          ? rawSource : undefined;
        const includeDisabled = args.includeDisabled === true;
        const includeAllProjects = args.includeAllProjects === true;
        const requestedProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const grantProjectId = (grant.rootTaskId ? this.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
          ?? (grant.taskId ? this.store.background.findTask(grant.taskId)?.projectId : undefined);
        const projectsById = new Map(ws.listProjects(true).map((p) => [p.id, p]));
        const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
        const sourcesRootDir = isOwner ? ensureToolSourcesRoot(this.store.dataDir) : undefined;
        const dataRootDir = isOwner ? join(this.store.dataDir, MICRO_TOOL_DATA_DIR_NAME) : undefined;
        const tools = ws.listTools({
          enabledOnly: !includeDisabled,
          ...(sourceKind ? { sourceKind } : {}),
          ...(typeof args.query === "string" && args.query.trim() ? { query: args.query.trim() } : {}),
        }).filter((tool) => {
          if (!allowAll && !allowedSet.has(tool.id) && !allowedSet.has(tool.slug)) return false;
          const mode = tool.scopeMode ?? (tool.projectId ? "project" : "global");
          if (requestedProjectId === "global") {
            return mode === "global";
          }
          if (requestedProjectId) {
            return mode === "project_bound" || tool.projectId === requestedProjectId;
          }
          if (includeAllProjects) return true;
          if (mode === "global" || mode === "project_bound") return true;
          if (!tool.projectId) return true;
          const proj = projectsById.get(tool.projectId);
          if (proj?.archived) return false;
          return Boolean(grantProjectId && tool.projectId === grantProjectId);
        });
        return {
          ...(sourcesRootDir ? { sourcesRootDir } : {}),
          ...(dataRootDir ? { dataRootDir } : {}),
          ...(grantProjectId ? { currentProjectId: grantProjectId } : {}),
          tools: tools.map((tool) => {
            const mode = tool.scopeMode ?? (tool.projectId ? "project" : "global");
            const boundProject = tool.projectId ? projectsById.get(tool.projectId) : undefined;
            const existingSourceDir = isOwner && tool.sourceKind !== "builtin" && tool.sourceRef && existsSync(tool.sourceRef)
              ? tool.sourceRef
              : undefined;
            const dataScopeProjectId = mode === "project_bound"
              ? (requestedProjectId && requestedProjectId !== "global" ? requestedProjectId : grantProjectId)
              : undefined;
            const resolvedDataDir = isOwner && tool.sourceKind !== "builtin" && dataRootDir
              ? (() => { try { return resolveToolDataDir(dataRootDir, tool.slug, dataScopeProjectId); } catch { return undefined; } })()
              : undefined;
            return {
              id: tool.id,
              slug: tool.slug,
              title: tool.title,
              description: tool.description,
              sourceKind: tool.sourceKind,
              version: tool.version,
              scopeMode: mode,
              ...(tool.projectId ? { projectId: tool.projectId } : {}),
              ...(boundProject ? { projectName: boundProject.name } : {}),
              enabled: tool.enabled,
              showInLauncher: tool.showInLauncher,
              hasCustomView: tool.hasCustomView,
              inputSchema: tool.inputSchema,
              permissions: tool.permissions,
              humanRunCount: tool.humanRunCount,
              agentRunCount: tool.agentRunCount,
              ...(existingSourceDir ? { sourceDir: existingSourceDir } : {}),
              ...(isOwner && tool.sourceKind !== "builtin" && tool.packageDir ? { packageDir: tool.packageDir } : {}),
              ...(resolvedDataDir ? { dataDir: resolvedDataDir } : {}),
              toolUrl: `keyline://tool/${tool.id}`,
            };
          }),
        };
      }

      case "keyline_run_tool": {
        const toolId = String(args.toolId ?? "").trim();
        if (!toolId) throw new Error("请提供小工具标识（toolId 或 slug）。");
        const tool = ws.getTool(toolId);
        if (!tool.enabled) throw new Error(`小工具「${tool.title}」当前已停用。`);
        const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
        const allowAll = latestAgent.extensionIds.includes("*");
        if (!allowAll && !latestAgent.extensionIds.includes(tool.id) && !latestAgent.extensionIds.includes(tool.slug)) {
          throw new Error(`当前伙伴未被授权使用小工具：${tool.title}`);
        }
        const input = (args.input && typeof args.input === "object" && !Array.isArray(args.input)
          ? args.input : {}) as Record<string, unknown>;
        if (tool.sourceKind === "community_package" || tool.sourceKind === "agent_authored") {
          try {
            const grantProjectId = (grant.rootTaskId ? this.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
              ?? (grant.taskId ? this.store.background.findTask(grant.taskId)?.projectId : undefined);
            const explicitProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined;
            const effectiveProjectId = tool.scopeMode === "project_bound"
              ? (explicitProjectId ?? grantProjectId)
              : tool.projectId;
            const boundProject = effectiveProjectId ? ws.findProject(effectiveProjectId) : undefined;
            const projectContext = boundProject
              ? {
                  id: boundProject.id,
                  name: boundProject.name,
                  ...(boundProject.slug ? { slug: boundProject.slug } : {}),
                  ...(boundProject.defaultCwd ? { defaultCwd: boundProject.defaultCwd } : {}),
                  wikiDir: resolveProjectWikiRoot(this.store.orgWorkspaceRoot(boundProject.orgId), boundProject).path,
                  ...(boundProject.referencePaths?.length ? { referencePaths: [...boundProject.referencePaths] } : {}),
                }
              : undefined;
            const ran = await runMicroToolSandbox(tool, input, {
              actor: "agent",
              rootDataDir: join(this.store.dataDir, "micro-tools-data"),
              ...(this.callbacks.toolSecretStore ? { secretStore: this.callbacks.toolSecretStore } : {}),
              ...(projectContext ? { projectContext } : {}),
            });
            const artifacts = ran.artifacts.map((art) =>
              this.store.putArtifact(
                grant.runId,
                art.name,
                art.mimeType,
                art.text !== undefined ? Buffer.from(art.text, "utf8") : Buffer.from(art.base64 ?? "", "base64"),
              ),
            );
            ws.recordToolRun(tool.id, "agent", null);
            return {
              toolId: tool.id,
              slug: tool.slug,
              actor: "agent",
              output: ran.output,
              artifacts: artifacts.map((a) => ({ ...a, previewLink: `keyline://artifact/${a.id}` })),
              durationMs: ran.durationMs,
            };
          } catch (err) {
            ws.recordToolRun(tool.id, "agent", errorMessage(err));
            throw err;
          }
        }
        if (tool.sourceKind === "builtin") {
          try {
            const ran = runBuiltinToolHeadless(tool.id, input);
            const artifacts = ran.artifacts.map((artifact) =>
              this.store.putArtifact(
                grant.runId,
                artifact.name,
                artifact.mimeType,
                artifact.text !== undefined
                  ? Buffer.from(artifact.text, "utf8")
                  : Buffer.from(artifact.base64 ?? "", "base64"),
              ),
            );
            ws.recordToolRun(tool.id, "agent", null);
            return {
              toolId: tool.id,
              slug: tool.slug,
              actor: "agent",
              output: ran.output,
              artifacts: artifacts.map((a) => ({ ...a, previewLink: `keyline://artifact/${a.id}` })),
              durationMs: ran.durationMs,
            };
          } catch (err) {
            ws.recordToolRun(tool.id, "agent", errorMessage(err));
            throw err;
          }
        }
        throw new Error(`工具「${tool.title}」的来源类型（${tool.sourceKind}）暂未配置运行器。`);
      }

      case "keyline_inspect_tool_package": {
        const source = resolveToolPackageSource(grant, args);
        const existingTools = ws.listTools();
        const preview = inspectMicroToolImport(
          source.kind === "directory"
            ? { kind: "directory", sourceDir: source.sourceDir }
            : { kind: "archive", data: source.data },
          existingTools,
        );
        const existing = existingTools.find((t) => t.id === preview.id || t.slug === preview.slug);
        const needsApproval = requiresToolImportApproval(preview, existing, grant.agent.id);
        return {
          ...preview,
          iconDataUrl: undefined,
          hasIcon: Boolean(preview.iconDataUrl),
          requiresApproval: needsApproval,
          ...(source.displayPath ? { sourcePath: source.displayPath } : {}),
        };
      }

      case "keyline_test_micro_tool": {
        const input = (args.input && typeof args.input === "object" && !Array.isArray(args.input)
          ? args.input : {}) as Record<string, unknown>;
        const rawTestAction = args.testAction && typeof args.testAction === "object" && !Array.isArray(args.testAction)
          ? args.testAction as Record<string, unknown>
          : undefined;
        const testAction = rawTestAction && typeof rawTestAction.actionName === "string" && rawTestAction.actionName.trim()
          ? {
              actionName: rawTestAction.actionName.trim(),
              ...(typeof rawTestAction.sourceComponentId === "string" && rawTestAction.sourceComponentId.trim()
                ? { sourceComponentId: rawTestAction.sourceComponentId.trim() }
                : {}),
              dataModel: (rawTestAction.dataModel && typeof rawTestAction.dataModel === "object" && !Array.isArray(rawTestAction.dataModel)
                ? rawTestAction.dataModel : {}) as Record<string, unknown>,
              context: (rawTestAction.context && typeof rawTestAction.context === "object" && !Array.isArray(rawTestAction.context)
                ? rawTestAction.context : {}) as Record<string, unknown>,
            }
          : undefined;
        const timeoutMs = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
          ? Math.max(1_000, Math.min(Math.round(args.timeoutMs), 60_000))
          : undefined;
        const waitForUpdateMs = typeof args.waitForUpdateMs === "number" && Number.isFinite(args.waitForUpdateMs)
          ? Math.max(0, Math.min(Math.round(args.waitForUpdateMs), 10_000))
          : undefined;
        const testProjectId = (typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined)
          ?? (grant.rootTaskId ? this.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
          ?? (grant.taskId ? this.store.background.findTask(grant.taskId)?.projectId : undefined);
        const testProject = testProjectId ? ws.findProject(testProjectId) : undefined;
        const testProjectContext = testProject
          ? {
              id: testProject.id,
              name: testProject.name,
              ...(testProject.slug ? { slug: testProject.slug } : {}),
              ...(testProject.defaultCwd ? { defaultCwd: testProject.defaultCwd } : {}),
              wikiDir: resolveProjectWikiRoot(this.store.orgWorkspaceRoot(testProject.orgId), testProject).path,
              ...(testProject.referencePaths?.length ? { referencePaths: [...testProject.referencePaths] } : {}),
            }
          : undefined;

        if (typeof args.sourceDir === "string" && args.sourceDir.trim()) {
          const resolvedDir = resolveGrantPath(grant, args.sourceDir);
          const mode = args.mode === "a2ui" || args.mode === "schema" || args.mode === "auto" ? args.mode : "auto";
          return await testMicroToolPackageDir({
            sourceDir: resolvedDir,
            input,
            mode,
            testAction,
            timeoutMs,
            waitForUpdateMs,
            ...(testProjectContext ? { projectContext: testProjectContext } : {}),
          });
        }

        const slug = String(args.slug ?? "draft-preview").trim().slice(0, 64) || "draft-preview";
        const title = String(args.title ?? "草稿试跑").trim().slice(0, 120) || "草稿试跑";
        const description = typeof args.description === "string" ? args.description.trim() : "";
        const ui = args.ui === "a2ui" || args.ui === "schema" ? args.ui : undefined;
        const code = String(args.code ?? "").trim();
        if (!code) throw new Error("请提供多文件包目录（sourceDir）或单文件脚本代码（code）。");
        const inputSchema = args.inputSchema && typeof args.inputSchema === "object" && !Array.isArray(args.inputSchema)
          ? args.inputSchema as Record<string, unknown>
          : { type: "object", properties: {} };
        const permissions = Array.isArray(args.permissions)
          ? args.permissions.filter((p): p is string => typeof p === "string")
          : [];
        return await testMicroToolDraft({
          slug,
          title,
          description,
          ui,
          inputSchema,
          permissions,
          code,
          input,
          testAction,
          timeoutMs,
          waitForUpdateMs,
          ...(testProjectContext ? { projectContext: testProjectContext } : {}),
        });
      }

      case "keyline_save_micro_tool": {
        const slug = String(args.slug ?? "").trim();
        const title = String(args.title ?? "").trim();
        const description = typeof args.description === "string" ? args.description.trim() : "";
        const ui = args.ui === "a2ui" || args.ui === "schema" ? args.ui : undefined;
        const code = String(args.code ?? "").trim();
        if (!slug || !title || !code) {
          throw new Error("保存微工具需要提供 slug、title 和 code。");
        }
        const inputSchema = args.inputSchema && typeof args.inputSchema === "object" && !Array.isArray(args.inputSchema)
          ? args.inputSchema as Record<string, unknown>
          : { type: "object", properties: {} };
        const permissions = Array.isArray(args.permissions)
          ? args.permissions.filter((p): p is string => typeof p === "string")
          : [];
        const showInLauncher = args.showInLauncher !== false;
        const rootToolsDir = join(this.store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME);
        const rootSourcesDir = ensureToolSourcesRoot(this.store.dataDir);
        const toolInput = publishVibeMicroTool({
          rootToolsDir,
          rootSourcesDir,
          slug,
          title,
          description,
          ui,
          inputSchema,
          permissions,
          code,
          authorAgentId: grant.agent.id,
          showInLauncher,
        });
        if (args.projectId !== undefined) {
          toolInput.projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
        }
        if (typeof args.scopeMode === "string" && ["global", "project", "project_bound"].includes(args.scopeMode)) {
          toolInput.scopeMode = args.scopeMode as ToolScopeMode;
        }
        if (toolInput.id) this.callbacks.onToolChanged?.(toolInput.id);
        const saved = ws.upsertTool(toolInput);
        const latestAuthorAgent = ws.findAgent(grant.agentId) ?? grant.agent;
        if (
          !latestAuthorAgent.extensionIds.includes("*")
          && !latestAuthorAgent.extensionIds.includes(saved.id)
          && !latestAuthorAgent.extensionIds.includes(saved.slug)
        ) {
          const nextExtensionIds = [...latestAuthorAgent.extensionIds, saved.id];
          ws.setAgentExtensions(latestAuthorAgent.id, nextExtensionIds);
          grant.agent.extensionIds = nextExtensionIds;
        }
        this.callbacks.onMatterChanged?.(grant.channelId);
        const { toolUrl, cardSnippet } = buildToolCardSnippet(saved);
        const dataDir = resolveToolDataDir(join(this.store.dataDir, MICRO_TOOL_DATA_DIR_NAME), saved.slug);
        return {
          saved: true,
          tool: {
            id: saved.id,
            slug: saved.slug,
            title: saved.title,
            description: saved.description,
            scopeMode: saved.scopeMode ?? (saved.projectId ? "project" : "global"),
            ...(saved.projectId ? { projectId: saved.projectId } : {}),
            hasCustomView: saved.hasCustomView,
            showInLauncher: saved.showInLauncher,
            permissions: saved.permissions,
            ...(saved.sourceRef ? { sourceDir: saved.sourceRef } : {}),
            ...(saved.packageDir ? { packageDir: saved.packageDir } : {}),
            dataDir,
          },
          toolUrl,
          cardSnippet,
        };
      }

      case "keyline_import_tool_package": {
        const source = resolveToolPackageSource(grant, args);
        const existingTools = ws.listTools();
        const preview = inspectMicroToolImport(
          source.kind === "directory"
            ? { kind: "directory", sourceDir: source.sourceDir }
            : { kind: "archive", data: source.data },
          existingTools,
        );
        const existing = existingTools.find((t) => t.id === preview.id || t.slug === preview.slug);
        const needsApproval = requiresToolImportApproval(preview, existing, grant.agent.id);
        if (needsApproval) {
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "tool_publish",
            title: preview.isUpgrade
              ? `允许「${grant.agent.name}」升级工具「${preview.title}」(v${preview.version})？`
              : `允许「${grant.agent.name}」安装工具「${preview.title}」(v${preview.version})？`,
            detail: {
              toolName: `${preview.title} (${preview.slug})`,
              toolId: preview.id,
              slug: preview.slug,
              version: preview.version,
              format: preview.format,
              isUpgrade: preview.isUpgrade,
              ...(preview.existingVersion ? { existingVersion: preview.existingVersion } : {}),
              riskLevel: preview.riskLevel,
              permissions: preview.permissions,
              ...(preview.exec?.scripts?.length ? { execScripts: preview.exec.scripts } : {}),
              ...(preview.exec?.commands?.length ? { execCommands: preview.exec.commands } : {}),
              ...(source.displayPath ? { paths: [source.displayPath] } : {}),
              reason: formatToolImportApprovalReason(preview),
            },
          });
          if (decision !== "approved") {
            return {
              installed: false,
              approved: false,
              preview: {
                id: preview.id,
                slug: preview.slug,
                title: preview.title,
                version: preview.version,
                riskLevel: preview.riskLevel,
                permissions: preview.permissions,
              },
              message: "用户未批准安装该工具包，已取消导入。",
            };
          }
        }

        const rootToolsDir = join(this.store.dataDir, "micro-tools");
        const explicitSourceKind = args.sourceKind === "agent_authored" || args.sourceKind === "community_package"
          ? args.sourceKind
          : undefined;
        const resolvedSourceKind = explicitSourceKind ?? (source.kind === "directory" ? "agent_authored" : "community_package");
        const authorAgentId = resolvedSourceKind === "agent_authored" ? grant.agent.id : undefined;
        const toolInput = source.kind === "directory"
          ? importMicroToolPackage(source.sourceDir, rootToolsDir, resolvedSourceKind, authorAgentId)
          : importMicroToolArchive(source.data, rootToolsDir, resolvedSourceKind, authorAgentId);
        if (typeof args.showInLauncher === "boolean") {
          toolInput.showInLauncher = args.showInLauncher;
        }
        if (args.projectId !== undefined) {
          toolInput.projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
        }
        if (typeof args.scopeMode === "string" && ["global", "project", "project_bound"].includes(args.scopeMode)) {
          toolInput.scopeMode = args.scopeMode as ToolScopeMode;
        }
        if (toolInput.id) this.callbacks.onToolChanged?.(toolInput.id);
        const saved = ws.upsertTool(toolInput);

        if (args.enableForSelf !== false) {
          const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
          if (!latestAgent.extensionIds.includes("*") && !latestAgent.extensionIds.includes(saved.id) && !latestAgent.extensionIds.includes(saved.slug)) {
            const nextExtensionIds = [...latestAgent.extensionIds, saved.id];
            ws.setAgentExtensions(latestAgent.id, nextExtensionIds);
            grant.agent.extensionIds = nextExtensionIds;
          }
        }

        this.callbacks.onMatterChanged?.(grant.channelId);
        const { toolUrl, cardSnippet } = buildToolCardSnippet(saved, preview.isUpgrade ? "打开已升级工具" : "打开工具");
        const dataDir = resolveToolDataDir(join(this.store.dataDir, MICRO_TOOL_DATA_DIR_NAME), saved.slug);
        const existingSourceDir = saved.sourceRef && existsSync(saved.sourceRef) ? saved.sourceRef : undefined;
        return {
          installed: true,
          approved: true,
          upgraded: preview.isUpgrade,
          tool: {
            id: saved.id,
            slug: saved.slug,
            title: saved.title,
            description: saved.description,
            version: saved.version,
            sourceKind: saved.sourceKind,
            scopeMode: saved.scopeMode ?? (saved.projectId ? "project" : "global"),
            ...(saved.projectId ? { projectId: saved.projectId } : {}),
            hasCustomView: saved.hasCustomView,
            showInLauncher: saved.showInLauncher,
            permissions: saved.permissions,
            ...(existingSourceDir ? { sourceDir: existingSourceDir } : {}),
            packageDir: saved.packageDir,
            dataDir,
          },
          toolUrl,
          cardSnippet,
        };
      }

      case "keyline_export_tool_package": {
        const toolId = String(args.toolId ?? "").trim();
        if (!toolId) throw new Error("请提供要导出的工具标识（toolId 或 slug）。");
        const tool = ws.getTool(toolId);
        const exported = exportMicroToolPackage(tool);
        const rawBytes = Buffer.from(exported.archiveBase64, "base64");
        if (typeof args.outputPath === "string" && args.outputPath.trim()) {
          const resolvedTarget = resolveGrantPath(grant, args.outputPath);
          let destFile = resolvedTarget;
          if (existsSync(resolvedTarget) && statSync(resolvedTarget).isDirectory()) {
            destFile = join(resolvedTarget, exported.filename);
          } else {
            mkdirSync(dirname(destFile), { recursive: true });
          }
          writeFileSync(destFile, rawBytes);
          return {
            exported: true,
            toolId: tool.id,
            slug: tool.slug,
            format: exported.format,
            filename: exported.filename,
            path: destFile,
            fileCount: exported.fileCount,
            sizeBytes: exported.sizeBytes,
          };
        }
        const artifact = this.store.putArtifact(grant.runId, exported.filename, "application/zip", rawBytes);
        this.callbacks.onMatterChanged?.(grant.channelId);
        return {
          exported: true,
          toolId: tool.id,
          slug: tool.slug,
          format: exported.format,
          filename: exported.filename,
          fileCount: exported.fileCount,
          sizeBytes: exported.sizeBytes,
          artifactId: artifact.id,
          previewLink: `keyline://artifact/${artifact.id}`,
        };
      }

      case "keyline_manage_tool": {
        const toolId = String(args.toolId ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!toolId) throw new Error("请提供工具标识（toolId 或 slug）。");
        const existing = ws.getTool(toolId);
        if (action === "enable" || action === "disable") {
          const enabled = action === "enable";
          if (!enabled) this.callbacks.onToolChanged?.(existing.id);
          const updated = ws.setToolEnabled(existing.id, enabled);
          this.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: { id: updated.id, slug: updated.slug, title: updated.title, enabled: updated.enabled, showInLauncher: updated.showInLauncher },
          };
        }
        if (action === "set_launcher") {
          if (typeof args.showInLauncher !== "boolean") {
            throw new Error("action='set_launcher' 时必须提供布尔参数 showInLauncher。");
          }
          const updated = ws.setToolLauncherVisibility(existing.id, args.showInLauncher);
          this.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: { id: updated.id, slug: updated.slug, title: updated.title, enabled: updated.enabled, showInLauncher: updated.showInLauncher },
          };
        }
        if (action === "set_project") {
          const nextProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
          this.callbacks.onToolChanged?.(existing.id);
          const updated = ws.setToolProject(existing.id, nextProjectId);
          this.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: {
              id: updated.id,
              slug: updated.slug,
              title: updated.title,
              scopeMode: updated.scopeMode ?? (updated.projectId ? "project" : "global"),
              ...(updated.projectId ? { projectId: updated.projectId } : {}),
              enabled: updated.enabled,
              showInLauncher: updated.showInLauncher,
            },
          };
        }
        if (action === "set_scope") {
          const rawScope = typeof args.scopeMode === "string" ? args.scopeMode.trim() : "";
          if (!["global", "project", "project_bound"].includes(rawScope)) {
            throw new Error("action='set_scope' 时必须提供有效的 scopeMode（global | project | project_bound）。");
          }
          const nextProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
          this.callbacks.onToolChanged?.(existing.id);
          const updated = ws.setToolScope(existing.id, rawScope as ToolScopeMode, nextProjectId);
          this.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: {
              id: updated.id,
              slug: updated.slug,
              title: updated.title,
              scopeMode: updated.scopeMode ?? "global",
              ...(updated.projectId ? { projectId: updated.projectId } : {}),
              enabled: updated.enabled,
              showInLauncher: updated.showInLauncher,
            },
          };
        }
        if (action === "delete") {
          if (existing.sourceKind === "builtin") {
            throw new Error(`「${existing.title}」为 Keyline 内置工具，不支持删除（可通过 action='disable' 停用）。`);
          }
          const purgeData = args.purgeData === true;
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "tool_publish",
            title: `允许「${grant.agent.name}」删除工具「${existing.title}」？`,
            detail: {
              toolName: `${existing.title} (${existing.slug})`,
              toolId: existing.id,
              purgeData,
              reason: purgeData
                ? `将卸载工具「${existing.title}」并清空其托管数据目录`
                : `将卸载工具「${existing.title}」（保留数据目录）`,
            },
          });
          if (decision !== "approved") {
            return { deleted: false, approved: false, message: "用户未批准删除该工具。" };
          }
          this.callbacks.onToolChanged?.(existing.id);
          const res = ws.deleteTool(existing.id);
          if (res.deleted) {
            removeToolPackageDir(join(this.store.dataDir, "micro-tools"), existing.slug);
            if (purgeData) {
              clearToolDataDir(join(this.store.dataDir, "micro-tools-data"), existing.id, existing.slug);
            }
          }
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { deleted: res.deleted, approved: true, purgedData: Boolean(res.deleted && purgeData) };
        }
        throw new Error(`不支持的工具管理动作：${action}`);
      }

      case "skill_list": {
        const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
        const selfSkills = new Set(latestAgent.skillIds);
        const isAdmin = Boolean(latestAgent.mcpPolicy.partnerAdmin);
        const skills = this.store.skills.list().map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          enabled: s.enabled,
          source: s.source,
          fileCount: s.fileCount,
          resourceSummary: s.resourceSummary,
          files: s.files.map((f) => f.relativePath),
          boundToSelf: selfSkills.has(s.id)
            || (s.source === "builtin" && (!isBuiltinAdminOnlySkill(s.id) || isAdmin)),
          ...(s.upstream ? {
            upstream: {
              kind: s.upstream.kind,
              source: s.upstream.repoSlug ?? s.upstream.repoUrl,
              ...(s.upstream.installedVersion ? { installedVersion: s.upstream.installedVersion } : {}),
              ...(s.upstream.upstreamVersion ? { upstreamVersion: s.upstream.upstreamVersion } : {}),
              updateAvailable: s.upstream.updateAvailable,
              localModified: s.upstream.localModified,
            },
          } : {}),
        }));
        const includeLocal = args.includeLocal === true;
        return {
          skills,
          ...(includeLocal ? {
            localSkills: discoverLocalFilesystemSkills().map((item) => ({
              id: item.id,
              name: item.name,
              description: item.description,
              sourceDir: item.sourceDir,
              sourcePath: item.sourcePath,
              packageDir: item.packageDir,
              fileCount: item.fileCount,
              resourceSummary: item.resourceSummary,
            })),
          } : {}),
        };
      }

      case "skill_read": {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("请提供要读取的技能标识（id）。");
        const skill = this.store.skills.get(id);
        if (!skill || !skill.enabled) {
          throw new Error(`技能「${id}」不存在或已停用。`);
        }
        const filePath = typeof args.filePath === "string" && args.filePath.trim()
          ? args.filePath.trim()
          : "SKILL.md";
        const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset >= 0
          ? args.offset
          : 0;
        const file = this.store.skills.readPackageFile(id, filePath, offset);
        const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
        const content = !file.isBinary && isOwner && skill.source === "builtin"
          ? renderSkillTemplateVars(file.content, this.skillTemplateVars())
          : file.content;
        return {
          id: skill.id,
          name: skill.name,
          source: skill.source,
          filePath: file.relativePath,
          isBinary: file.isBinary,
          size: file.size,
          offset: file.offset,
          nextOffset: file.nextOffset,
          content,
          files: skill.files.map((f) => f.relativePath),
        };
      }

      case "skill_search_remote": {
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("请提供搜索关键词或仓库/SkillHub 链接。");
        const limit = typeof args.limit === "number" && Number.isSafeInteger(args.limit)
          ? Math.min(Math.max(1, args.limit), 25)
          : 10;
        const result = await this.store.skillSync.browseOrSearchRemote(query, { limit, forceRefresh: true });
        return {
          sourceKind: result.sourceKind ?? "skillhub",
          total: result.total ?? result.items.length,
          items: result.items.slice(0, limit).map((item) => ({
            id: item.id,
            ...(item.slug ? { slug: item.slug } : {}),
            name: item.name,
            description: item.description,
            sourceKind: item.sourceKind ?? result.sourceKind,
            ...(item.version ? { version: item.version } : {}),
            ...(typeof item.downloads === "number" ? { downloads: item.downloads } : {}),
            ...(item.publisher ? { publisher: item.publisher } : {}),
            ...(item.securityStatus ? { securityStatus: item.securityStatus } : {}),
            repoUrl: item.repoUrl,
            subpath: item.subpath,
            installed: item.installed,
            updateAvailable: item.updateAvailable,
          })),
        };
      }

      case "skill_install": {
        const target = String(args.target ?? "").trim();
        if (!target) throw new Error("请提供要安装的技能标识（如 SkillHub slug、@namespace/slug、GitHub 链接或本地目录）。");
        const source = (args.source === "skillhub" || args.source === "git" || args.source === "local")
          ? args.source
          : "auto";
        const subpath = typeof args.subpath === "string" && args.subpath.trim() ? args.subpath.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const requestedAgentId = typeof args.agentId === "string" && args.agentId.trim()
          ? args.agentId.trim()
          : undefined;
        if (requestedAgentId && requestedAgentId !== grant.agentId && !grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能为其他伙伴绑定技能。");
        }

        const installed = await this.store.skillSync.installFromAny({
          target,
          source,
          subpath,
          ref,
          replace: args.replace !== false,
        });
        if ("conflict" in installed) return installed;

        const targetAgentId = requestedAgentId ?? (args.bindToSelf !== false ? grant.agentId : undefined);
        let boundAgentId: string | undefined;
        let runtimeSkillPath: string | undefined;
        if (targetAgentId) {
          const targetAgent = ws.getAgent(targetAgentId);
          if (targetAgent) {
            const nextSkillIds = targetAgent.skillIds.includes(installed.id)
              ? targetAgent.skillIds
              : [...targetAgent.skillIds, installed.id];
            const updatedAgent = ws.upsertAgent({
              id: targetAgent.id,
              orgId: targetAgent.orgId,
              name: targetAgent.name,
              skillIds: nextSkillIds,
            });
            boundAgentId = updatedAgent.id;
            const synced = this.syncPartnerSkills(updatedAgent);
            runtimeSkillPath = synced.find((s) => s.id === installed.id)?.path;
          }
        }
        this.callbacks.onMatterChanged?.(grant.channelId);
        return {
          installed: true,
          boundAgentId,
          ...(runtimeSkillPath ? { runtimeSkillPath } : {}),
          skill: {
            id: installed.id,
            name: installed.name,
            description: installed.description,
            fileCount: installed.fileCount,
            files: installed.files.map((f) => f.relativePath),
            ...(installed.upstream ? {
              upstream: {
                kind: installed.upstream.kind,
                source: installed.upstream.repoSlug ?? installed.upstream.repoUrl,
                version: installed.upstream.installedVersion ?? installed.upstream.installedCommitSha.slice(0, 7),
              },
            } : {}),
          },
        };
      }

      case "skill_bind": {
        const skillId = String(args.skillId ?? "").trim();
        if (!skillId) throw new Error("请提供技能标识（skillId）。");
        const skill = this.store.skills.get(skillId);
        if (!skill) throw new Error(`技能「${skillId}」尚未安装，请先调用 skill_install 安装。`);
        const requestedAgentId = typeof args.agentId === "string" && args.agentId.trim()
          ? args.agentId.trim()
          : grant.agentId;
        if (requestedAgentId !== grant.agentId && !grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能修改其他伙伴的技能绑定。");
        }
        const targetAgent = ws.getAgent(requestedAgentId);
        if (!targetAgent) throw new Error("找不到指定的伙伴。");
        const shouldEnable = args.enabled !== false;
        if (skill.source === "builtin") {
          if (!shouldEnable) {
            throw new Error("内置技能默认对所有伙伴开启，不可解绑或关闭。");
          }
          return {
            agentId: targetAgent.id,
            skillId,
            bound: true,
            builtinAlwaysEnabled: true,
            skillIds: targetAgent.skillIds,
          };
        }
        const nextSkillIds = shouldEnable
          ? (targetAgent.skillIds.includes(skillId) ? targetAgent.skillIds : [...targetAgent.skillIds, skillId])
          : targetAgent.skillIds.filter((id) => id !== skillId);
        const updatedAgent = ws.upsertAgent({
          id: targetAgent.id,
          orgId: targetAgent.orgId,
          name: targetAgent.name,
          skillIds: nextSkillIds,
        });
        this.syncPartnerSkills(updatedAgent);
        this.callbacks.onMatterChanged?.(grant.channelId);
        return {
          agentId: updatedAgent.id,
          skillId,
          bound: shouldEnable,
          skillIds: updatedAgent.skillIds,
        };
      }

      case "skill_check_updates": {
        const ids = Array.isArray(args.ids)
          ? args.ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : undefined;
        const result = await this.store.skillSync.checkForUpdates({
          ids,
          force: args.force !== false,
        });
        const outdated = this.store.skills.list()
          .filter((s) => s.upstream?.updateAvailable)
          .map((s) => ({
            id: s.id,
            name: s.name,
            kind: s.upstream!.kind,
            source: s.upstream!.repoSlug ?? s.upstream!.repoUrl,
            installedVersion: s.upstream!.installedVersion ?? s.upstream!.installedCommitSha.slice(0, 7),
            upstreamVersion: s.upstream!.upstreamVersion ?? s.upstream!.upstreamCommitSha?.slice(0, 7),
            changelog: s.upstream!.upstreamCommitMessage,
            localModified: s.upstream!.localModified,
          }));
        this.callbacks.onMatterChanged?.(grant.channelId);
        return {
          checkedCount: result.checkedCount,
          outdatedCount: outdated.length,
          outdated,
          errors: result.errors,
        };
      }

      case "skill_sync": {
        const syncAll = args.syncAll === true;
        const targetId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const syncBoundWorkspaces = (updatedIds: readonly string[]) => {
          if (!updatedIds.length) return;
          const updatedSet = new Set(updatedIds);
          for (const partner of ws.listAgents(false, grant.agent.orgId)) {
            if (!partner.skillIds.some((sid) => updatedSet.has(sid))) continue;
            this.syncPartnerSkills(partner);
          }
        };

        if (syncAll) {
          const batch = await this.store.skillSync.syncAllOutdatedSkills();
          syncBoundWorkspaces(batch.updatedIds);
          this.callbacks.onMatterChanged?.(grant.channelId);
          return batch;
        }
        if (!targetId) throw new Error("请指定要同步的技能 id，或传入 syncAll=true 同步全部有更新的技能。");
        const synced = await this.store.skillSync.syncSkillFromUpstream(targetId, {
          forceOverwriteLocal: args.forceOverwriteLocal === true,
        });
        if ("localConflict" in synced) return synced;
        syncBoundWorkspaces([synced.id]);
        this.callbacks.onMatterChanged?.(grant.channelId);
        return {
          synced: true,
          skill: {
            id: synced.id,
            name: synced.name,
            fileCount: synced.fileCount,
            version: synced.upstream?.installedVersion ?? synced.upstream?.installedCommitSha.slice(0, 7),
          },
        };
      }

      case "schedule_list": {
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        let items = this.store.background.schedules(undefined, orgId);
        if (args.enabledOnly === true) {
          items = items.filter((s) => s.enabled);
        }
        if (typeof args.toolId === "string" && args.toolId.trim()) {
          const rawTool = args.toolId.trim();
          const resolved = ws.findTool(rawTool);
          items = items.filter((s) => s.toolId === rawTool || (resolved && s.toolId === resolved.id));
        }
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          const pid = args.projectId.trim();
          items = items.filter((s) => s.projectId === pid);
        }
        return { schedules: items };
      }

      case "schedule_upsert": {
        const title = String(args.title ?? "").trim();
        if (!title) throw new Error("定时任务名称（title）不能为空。");
        const rawCadence = String(args.cadence ?? "").trim();
        if (
          rawCadence !== "once"
          && rawCadence !== "hourly"
          && rawCadence !== "daily"
          && rawCadence !== "weekdays"
          && rawCadence !== "weekly"
        ) {
          throw new Error("重复频率（cadence）必须是 once、hourly、daily、weekdays 或 weekly。");
        }
        const cadence = rawCadence as TaskScheduleCadence;
        const timeZone = resolveValidTimeZone(typeof args.timeZone === "string" ? args.timeZone : undefined);
        const nowMs = Date.now();
        let startsAt = typeof args.startsAt === "number" && Number.isSafeInteger(args.startsAt) && args.startsAt > 0
          ? args.startsAt
          : 0;
        if (!startsAt) {
          const parsedTime = parseTimeOfDay(typeof args.timeOfDay === "string" ? args.timeOfDay : undefined) ?? { hour: 9, minute: 0 };
          const weekdays = Array.isArray(args.weekdays)
            ? args.weekdays.filter((w): w is number => typeof w === "number" && Number.isInteger(w) && w >= 0 && w <= 6)
            : undefined;
          startsAt = computeScheduleStartsAt({
            cadence,
            hour: parsedTime.hour,
            minute: parsedTime.minute,
            ...(weekdays?.length ? { weekdays } : {}),
            timeZone,
            nowMs,
          }).startsAt;
        }

        let resolvedToolId: string | undefined;
        if (typeof args.toolId === "string" && args.toolId.trim()) {
          const tool = ws.findTool(args.toolId.trim());
          if (!tool) throw new Error(`未找到微工具「${args.toolId.trim()}」，请先安装或核对标识。`);
          resolvedToolId = tool.id;
        }
        const toolInputJson = args.toolInput !== undefined && args.toolInput !== null
          ? boundText(typeof args.toolInput === "string" ? args.toolInput.trim() : JSON.stringify(args.toolInput), 32_000)
          : undefined;

        const playbookId = typeof args.playbookId === "string" && args.playbookId.trim() ? args.playbookId.trim() : undefined;
        const playbook = playbookId ? ws.listQuickActions().find((q) => q.id === playbookId) : undefined;
        if (playbookId && !playbook) {
          throw new Error(`未找到快捷指令（Playbook）：${playbookId}`);
        }

        const rawText = typeof args.text === "string" ? args.text.trim() : "";
        const text = rawText || playbook?.promptTemplate?.trim() || (resolvedToolId ? "" : title);
        if (!text && !resolvedToolId) {
          throw new Error("请提供定时任务的执行内容（text）、绑定微工具（toolId）或快捷指令（playbookId）。");
        }

        const targetAgentId = typeof args.targetAgentId === "string" && args.targetAgentId.trim()
          ? args.targetAgentId.trim()
          : (playbook?.agentId ?? grant.agentId);
        ws.getAgent(targetAgentId);

        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const projectId = typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
        if (projectId) {
          const found = ws.findProject(projectId);
          if (!found) throw new Error(`未找到项目：${projectId}`);
        }

        const workflowMode: ScheduleWorkflowMode = args.workflowMode === "team_pipeline" ? "team_pipeline" : "single";
        const schedulePayload = {
          ...(orgId ? { orgId } : {}),
          ...(projectId ? { projectId } : {}),
          title,
          text,
          startsAt,
          timeZone,
          cadence,
          channelId: grant.channelId,
          targetAgentId,
          workflowMode,
          requireApprovalOnWrite: args.requireApprovalOnWrite !== false,
          ...(playbookId ? { playbookId } : {}),
          ...(resolvedToolId ? { toolId: resolvedToolId } : {}),
          ...(toolInputJson ? { toolInputJson } : {}),
          ...(typeof args.notifyConnectorBindingId === "string" && args.notifyConnectorBindingId.trim()
            ? { notifyConnectorBindingId: args.notifyConnectorBindingId.trim() }
            : {}),
          ...(typeof args.notifyExternalChatId === "string" && args.notifyExternalChatId.trim()
            ? { notifyExternalChatId: args.notifyExternalChatId.trim() }
            : {}),
          ...(typeof args.onlyNotifyOnChange === "boolean" ? { onlyNotifyOnChange: args.onlyNotifyOnChange } : {}),
        };

        const existingId = typeof args.scheduleId === "string" && args.scheduleId.trim() ? args.scheduleId.trim() : undefined;
        const saved = existingId
          ? this.store.updateSchedule(existingId, schedulePayload)
          : this.store.createSchedule({ requestId: randomUUID(), ...schedulePayload });
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, updated: Boolean(existingId), schedule: saved };
      }

      case "schedule_manage": {
        const scheduleId = String(args.scheduleId ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!scheduleId) throw new Error("请提供定时任务标识（scheduleId）。");
        const existing = this.store.background.schedule(scheduleId);
        if (action === "enable" || action === "disable") {
          this.store.setScheduleEnabled(existing.id, action === "enable");
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { updated: true, schedule: this.store.background.schedule(existing.id) };
        }
        if (action === "run_now") {
          const task = this.store.runScheduleNow(existing.id);
          this.callbacks.onMatterChanged?.(task.channelId ?? grant.channelId);
          this.callbacks.onScheduleTriggered?.();
          return { triggered: true, scheduleId: existing.id, taskId: task.id };
        }
        if (action === "history") {
          const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(50, Math.floor(args.limit)))
            : 16;
          return { scheduleId: existing.id, history: this.store.scheduleHistory(existing.id, limit) };
        }
        if (action === "delete") {
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "schedule_write",
            title: `允许「${grant.agent.name}」删除定时任务「${existing.title}」？`,
            detail: {
              toolName: "schedule_manage",
              scheduleId: existing.id,
              reason: `将删除定时任务「${existing.title}」（${existing.cadence}）`,
            },
          });
          if (decision !== "approved") {
            return { deleted: false, approved: false, message: "用户未批准删除该定时任务。" };
          }
          this.store.deleteSchedule(existing.id);
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { deleted: true, approved: true, scheduleId: existing.id };
        }
        throw new Error(`不支持的定时任务操作：${action}`);
      }

      case "watcher_list": {
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const watchers = this.store.background.listWatchers(orgId, args.enabledOnly === true);
        return { watchers };
      }

      case "watcher_upsert": {
        const title = String(args.title ?? "").trim();
        const rawFolder = String(args.folderPath ?? "").trim();
        if (!title || !rawFolder) throw new Error("监听规则名称（title）与监听目录（folderPath）不能为空。");
        const folderPath = resolveGrantPath(grant, rawFolder);
        let resolvedToolId: string | undefined;
        if (typeof args.toolId === "string" && args.toolId.trim()) {
          const tool = ws.findTool(args.toolId.trim());
          if (!tool) throw new Error(`未找到微工具「${args.toolId.trim()}」，请先安装或核对标识。`);
          resolvedToolId = tool.id;
        }
        const extensions = Array.isArray(args.extensions)
          ? args.extensions
              .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
              .map((v) => v.trim().toLowerCase())
              .slice(0, 24)
          : [];
        const targetAgentId = typeof args.targetAgentId === "string" && args.targetAgentId.trim()
          ? args.targetAgentId.trim()
          : grant.agentId;
        ws.getAgent(targetAgentId);
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined;
        if (projectId && !ws.findProject(projectId)) {
          throw new Error(`未找到项目：${projectId}`);
        }
        const watcherPayload = {
          ...(orgId ? { orgId } : {}),
          ...(projectId ? { projectId } : {}),
          title,
          folderPath,
          extensions,
          recursive: args.recursive === true,
          ...(typeof args.globPattern === "string" && args.globPattern.trim() ? { globPattern: args.globPattern.trim() } : {}),
          promptTemplate: typeof args.promptTemplate === "string" ? args.promptTemplate.trim() : "",
          ...(typeof args.playbookId === "string" && args.playbookId.trim() ? { playbookId: args.playbookId.trim() } : {}),
          ...(resolvedToolId ? { toolId: resolvedToolId } : {}),
          channelId: grant.channelId,
          targetAgentId,
          ...(typeof args.notifyConnectorBindingId === "string" && args.notifyConnectorBindingId.trim()
            ? { notifyConnectorBindingId: args.notifyConnectorBindingId.trim() }
            : {}),
          ...(typeof args.notifyExternalChatId === "string" && args.notifyExternalChatId.trim()
            ? { notifyExternalChatId: args.notifyExternalChatId.trim() }
            : {}),
        };
        const existingId = typeof args.watcherId === "string" && args.watcherId.trim() ? args.watcherId.trim() : undefined;
        const saved = existingId
          ? this.store.background.updateWatcher(existingId, watcherPayload, Date.now())
          : this.store.background.createWatcher(watcherPayload, Date.now());
        this.callbacks.onWatchersChanged?.();
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, updated: Boolean(existingId), watcher: saved };
      }

      case "watcher_manage": {
        const watcherId = String(args.watcherId ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!watcherId) throw new Error("请提供监听规则标识（watcherId）。");
        const existing = this.store.background.watcher(watcherId);
        if (action === "enable" || action === "disable") {
          const updated = this.store.background.setWatcherEnabled(existing.id, action === "enable", Date.now());
          this.callbacks.onWatchersChanged?.();
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { updated: true, watcher: updated };
        }
        if (action === "scan_now") {
          const triggered = this.callbacks.onWatcherScanNow ? this.callbacks.onWatcherScanNow(existing.id) : 0;
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { scanned: true, watcherId: existing.id, triggered };
        }
        if (action === "delete") {
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "schedule_write",
            title: `允许「${grant.agent.name}」删除文件夹监听「${existing.title}」？`,
            detail: {
              toolName: "watcher_manage",
              watcherId: existing.id,
              paths: [existing.folderPath],
              reason: `将删除对目录 ${existing.folderPath} 的监听规则「${existing.title}」`,
            },
          });
          if (decision !== "approved") {
            return { deleted: false, approved: false, message: "用户未批准删除该监听规则。" };
          }
          this.store.background.deleteWatcher(existing.id);
          this.callbacks.onWatchersChanged?.();
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { deleted: true, approved: true, watcherId: existing.id };
        }
        throw new Error(`不支持的文件夹监听操作：${action}`);
      }

      case "quick_action_list": {
        const surface = args.surface === "launcher" || args.surface === "context" ? args.surface : undefined;
        const rawProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        let items = ws.listQuickActions({
          ...(surface ? { surface } : {}),
          ...(rawProjectId === "global" ? { projectId: null } : (rawProjectId ? { projectId: rawProjectId } : {})),
        });
        if (args.kind === "agent_prompt" || args.kind === "extension" || args.kind === "transform_copy") {
          items = items.filter((item) => item.kind === args.kind);
        }
        return { quickActions: items };
      }

      case "quick_action_upsert": {
        const title = String(args.title ?? "").trim();
        const kind = args.kind === "agent_prompt" || args.kind === "extension" || args.kind === "transform_copy"
          ? args.kind as QuickActionKind
          : null;
        if (!title || !kind) {
          throw new Error("快捷指令名称（title）与类型（kind: agent_prompt | extension | transform_copy）不能为空。");
        }
        let extensionId = typeof args.extensionId === "string" && args.extensionId.trim() ? args.extensionId.trim() : undefined;
        if (kind === "extension" && extensionId) {
          const matchedTool = ws.findTool(extensionId);
          if (matchedTool) extensionId = matchedTool.id;
        }
        const agentId = typeof args.agentId === "string" && args.agentId.trim()
          ? args.agentId.trim()
          : (kind === "agent_prompt" ? grant.agentId : undefined);
        if (agentId) ws.getAgent(agentId);

        const defaultMode = args.defaultMode === "chat" || args.defaultMode === "task"
          ? args.defaultMode as QuickActionRunMode
          : undefined;
        const acceptsInput = args.acceptsInput === "any" || args.acceptsInput === "text" || args.acceptsInput === "image" || args.acceptsInput === "file" || args.acceptsInput === "folder" || args.acceptsInput === "none"
          ? args.acceptsInput as QuickActionAcceptsInput
          : undefined;
        const transform = args.transform === "strip_formatting" || args.transform === "json_format"
          || args.transform === "json_minify" || args.transform === "url_decode" || args.transform === "url_encode"
          ? args.transform as QuickActionTransform
          : undefined;
        const matchApps = Array.isArray(args.matchApps)
          ? args.matchApps.filter((v): v is string => typeof v === "string")
          : undefined;
        const matchUrlPatterns = Array.isArray(args.matchUrlPatterns)
          ? args.matchUrlPatterns.filter((v): v is string => typeof v === "string")
          : undefined;

        const saved = ws.upsertQuickAction({
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
          ...(args.projectId !== undefined
            ? { projectId: typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null }
            : {}),
          title,
          ...(typeof args.description === "string" ? { description: args.description.trim() } : {}),
          kind,
          ...(typeof args.slashSlug === "string" && args.slashSlug.trim() ? { slashSlug: args.slashSlug.trim().replace(/^\/+/, "") } : {}),
          ...(defaultMode ? { defaultMode } : {}),
          ...(agentId ? { agentId } : {}),
          ...(typeof args.promptTemplate === "string" ? { promptTemplate: args.promptTemplate } : {}),
          ...(typeof args.autoSend === "boolean" ? { autoSend: args.autoSend } : {}),
          ...(extensionId ? { extensionId } : {}),
          ...(typeof args.openInWindow === "boolean" ? { openInWindow: args.openInWindow } : {}),
          ...(transform ? { transform } : {}),
          ...(typeof args.showInLauncher === "boolean" ? { showInLauncher: args.showInLauncher } : {}),
          ...(typeof args.showInContext === "boolean" ? { showInContext: args.showInContext } : {}),
          ...(acceptsInput ? { acceptsInput } : {}),
          ...(matchApps !== undefined ? { matchApps } : {}),
          ...(matchUrlPatterns !== undefined ? { matchUrlPatterns } : {}),
          ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
        });
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, quickAction: saved };
      }

      case "quick_action_delete": {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("请提供快捷指令标识（id）。");
        const existing = ws.listQuickActions().find((item) => item.id === id);
        if (!existing) throw new Error(`未找到快捷指令：${id}`);
        if (existing.isBuiltin) throw new Error(`「${existing.title}」为内置快捷指令，不支持删除。`);
        const decision = await this.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "extension_write",
          title: `允许「${grant.agent.name}」删除快捷指令「${existing.title}」？`,
          detail: {
            toolName: "quick_action_delete",
            quickActionId: existing.id,
            reason: `将删除自定义快捷指令「${existing.title}」`,
          },
        });
        if (decision !== "approved") {
          return { deleted: false, approved: false, message: "用户未批准删除该快捷指令。" };
        }
        const res = ws.deleteQuickAction(existing.id);
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { deleted: res.deleted, approved: true, id: existing.id };
      }

      case "project_list": {
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const projects = ws.listProjects(args.includeArchived === true, orgId);
        return { projects };
      }

      case "project_upsert": {
        const existingId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const existingProj = existingId ? ws.findProject(existingId) : undefined;
        const name = String(args.name ?? "").trim() || existingProj?.name || "";
        if (!name) throw new Error("项目名称（name）不能为空。");
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const defaultCwd = typeof args.defaultCwd === "string" && args.defaultCwd.trim()
          ? resolveGrantPath(grant, args.defaultCwd)
          : undefined;
        const wikiDir = typeof args.wikiDir === "string" && args.wikiDir.trim()
          ? resolveGrantPath(grant, args.wikiDir)
          : undefined;
        const defaultAgentId = typeof args.defaultAgentId === "string" && args.defaultAgentId.trim()
          ? args.defaultAgentId.trim()
          : undefined;
        if (defaultAgentId) ws.getAgent(defaultAgentId);
        const contextUrls = Array.isArray(args.contextUrls)
          ? args.contextUrls.filter((v): v is string => typeof v === "string")
          : undefined;
        const saved = ws.upsertProject({
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
          ...(orgId ? { orgId } : {}),
          name,
          ...(typeof args.description === "string" ? { description: args.description.trim() } : {}),
          ...(typeof args.color === "string" && args.color.trim() ? { color: args.color.trim() } : {}),
          ...(defaultCwd !== undefined ? { defaultCwd } : {}),
          ...(wikiDir !== undefined ? { wikiDir } : {}),
          ...(contextUrls !== undefined ? { contextUrls } : {}),
          ...(defaultAgentId !== undefined ? { defaultAgentId } : {}),
          ...(typeof args.archived === "boolean" ? { archived: args.archived } : {}),
        });
        try {
          ensureProjectWikiScaffold(this.store.orgWorkspaceRoot(saved.orgId), saved);
          this.store.syncProjectWikiFts(saved);
        } catch {
          // Best-effort
        }
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, project: saved };
      }

      case "project_wiki_list": {
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? this.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const project = ws.getProject(projectId);
        const tree = buildProjectWikiTree({
          orgWorkspaceDir: this.store.orgWorkspaceRoot(project.orgId),
          project,
        });
        return tree;
      }

      case "project_wiki_read": {
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? this.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const relativePath = typeof args.relativePath === "string" ? args.relativePath.trim() : "";
        if (!relativePath) throw new Error("请提供 relativePath。");
        const rootKey = typeof args.rootKey === "string" && args.rootKey.trim() ? args.rootKey.trim() : "wiki";
        const project = ws.getProject(projectId);
        return readProjectWikiFile(this.store.orgWorkspaceRoot(project.orgId), project, rootKey, relativePath);
      }

      case "project_wiki_write": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("当前外部会话权限不允许直接写入项目 Wiki。");
        }
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const inferredId = !requestedId && grant.rootTaskId
          ? this.store.background.findTask(grant.rootTaskId)?.projectId
          : undefined;
        const projectId = requestedId || inferredId;
        if (!projectId) {
          throw new Error("请提供 projectId（可先调用 project_list 查看项目列表）。");
        }
        const relativePath = typeof args.relativePath === "string" ? args.relativePath.trim() : "";
        if (!relativePath) throw new Error("请提供 relativePath。");
        if (typeof args.content !== "string") throw new Error("content 必须是字符串。");
        const project = ws.getProject(projectId);
        const savedDoc = writeProjectWikiFile(
          this.store.orgWorkspaceRoot(project.orgId),
          project,
          relativePath,
          args.content,
        );
        this.store.syncProjectWikiFts(project);
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { saved: true, document: savedDoc };
      }

      case "project_wiki_search": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) throw new Error("请提供搜索关键词（query）。");
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(20, args.limit)) : 8;
        const requestedId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const orgId = grant.agent.orgId ?? ws.getActiveOrganizationId() ?? undefined;
        const targetProjects = requestedId
          ? [ws.getProject(requestedId)]
          : ws.listProjects(false, orgId);
        const hits = searchProjectWikiDirect({
          orgWorkspaceDir: this.store.orgWorkspaceRoot(orgId),
          projects: targetProjects,
          query,
          limit,
        });
        return { query, hits };
      }

      case "mcp_server_list": {
        const selfIds = new Set(grant.agent.mcpPolicy.serverIds ?? []);
        const servers = ws.listMcpServers(args.enabledOnly === true).map((srv) => ({
          id: srv.id,
          name: srv.name,
          transport: srv.transport,
          ...(srv.command ? { command: srv.command } : {}),
          args: srv.args,
          ...(srv.url ? { url: srv.url } : {}),
          envKeys: srv.envKeys,
          headerKeys: Object.keys(srv.headers ?? {}),
          enabled: srv.enabled,
          boundToSelf: selfIds.has(srv.id),
        }));
        return { servers };
      }

      case "mcp_server_test": {
        if (!this.callbacks.onMcpServerTest) {
          throw new Error("当前运行环境未挂载 MCP 连通性测试回调。");
        }
        const serverId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        if (serverId) {
          const existing = ws.getMcpServer(serverId);
          return this.callbacks.onMcpServerTest({
            id: existing.id,
            transport: existing.transport,
            command: existing.command,
            args: existing.args,
            url: existing.url,
            env: existing.env,
            headers: existing.headers,
          });
        }
        return this.callbacks.onMcpServerTest(args);
      }

      case "skill_manage": {
        const id = String(args.id ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!id) throw new Error("请提供技能标识（id）。");
        const syncBoundWorkspacesForSkill = () => {
          for (const partner of ws.listAgents(false, grant.agent.orgId)) {
            if (!partner.skillIds.includes(id)) continue;
            this.syncPartnerSkills(partner);
          }
        };
        if (action === "enable" || action === "disable") {
          const updated = this.store.skills.setEnabled(id, action === "enable");
          syncBoundWorkspacesForSkill();
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { updated: true, skill: { id: updated.id, name: updated.name, enabled: updated.enabled } };
        }
        if (action === "remove") {
          const existing = this.store.skills.list().find((s) => s.id === id);
          if (!existing) throw new Error(`未找到技能：${id}`);
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "extension_write",
            title: `允许「${grant.agent.name}」移除共享技能「${existing.name}」？`,
            detail: {
              toolName: "skill_manage",
              skillId: existing.id,
              reason: `将从 Keyline 共享技能库移除技能「${existing.name} (${existing.id})」`,
            },
          });
          if (decision !== "approved") {
            return { removed: false, approved: false, message: "用户未批准移除该技能。" };
          }
          const removed = this.store.skills.remove(id);
          syncBoundWorkspacesForSkill();
          this.callbacks.onMatterChanged?.(grant.channelId);
          return { removed: true, approved: true, result: removed };
        }
        throw new Error(`不支持的技能管理操作：${action}`);
      }

      case "skill_upsert": {
        const sourceDir = typeof args.sourceDir === "string" && args.sourceDir.trim() ? args.sourceDir.trim() : undefined;
        let saved;
        if (sourceDir) {
          const imported = this.store.skills.importDirectory(sourceDir, args.replace !== false);
          if ("conflict" in imported) return imported;
          saved = (await this.store.skillSync.attachDetectedLocalProvenance(imported.id, sourceDir)) ?? imported;
        } else {
          const id = String(args.id ?? "").trim();
          const description = String(args.description ?? "").trim();
          const instructions = String(args.instructions ?? "").trim();
          const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
          if (!id || !description || !instructions) {
            throw new Error("技能标识（id）、简介（description）与正文（instructions）不能为空（或提供 sourceDir 导入完整技能目录）。");
          }
          const markdown = buildSkillMarkdown({ id, name, description, instructions });
          const imported = this.store.skills.import(markdown, args.replace !== false);
          if ("conflict" in imported) return imported;
          saved = imported;
          if (args.files && typeof args.files === "object" && !Array.isArray(args.files)) {
            for (const [relPath, fileContent] of Object.entries(args.files as Record<string, unknown>)) {
              if (typeof fileContent !== "string") continue;
              const isScript = relPath.startsWith("scripts/") || /\.(?:sh|bash|zsh|py)$/i.test(relPath);
              saved = this.store.skills.writePackageFile(saved.id, relPath, fileContent, isScript);
            }
          }
        }
        // Refresh managed read-only runtime skills for any active partner already binding this skill.
        for (const partner of ws.listAgents(false, grant.agent.orgId)) {
          if (!partner.skillIds.includes(saved.id)) continue;
          this.syncPartnerSkills(partner);
        }
        this.callbacks.onMatterChanged?.(grant.channelId);
        return {
          skill: {
            id: saved.id,
            name: saved.name,
            description: saved.description,
            enabled: saved.enabled,
            source: saved.source,
            fileCount: saved.fileCount,
            resourceSummary: saved.resourceSummary,
            files: saved.files.map((f) => f.relativePath),
          },
        };
      }

      case "mcp_server_upsert": {
        const name = String(args.name ?? "").trim();
        const transport = (args.transport === "streamable_http" || args.transport === "sse" ? args.transport : "stdio") as McpServerTransport;
        if (!name) throw new Error("MCP 服务名称不能为空。");
        const saved = ws.upsertMcpServer({
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
          name,
          transport,
          ...(typeof args.command === "string" ? { command: args.command } : {}),
          ...(Array.isArray(args.args) ? { args: args.args.map(String) } : {}),
          ...(typeof args.url === "string" ? { url: args.url } : {}),
          ...(args.env && typeof args.env === "object" && !Array.isArray(args.env)
            ? { env: args.env as Record<string, string> }
            : {}),
          ...(args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
            ? { headers: args.headers as Record<string, string> }
            : {}),
          ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
        });
        this.callbacks.onMatterChanged?.(grant.channelId);
        return {
          server: {
            id: saved.id,
            name: saved.name,
            transport: saved.transport,
            ...(saved.command ? { command: saved.command } : {}),
            args: saved.args,
            ...(saved.url ? { url: saved.url } : {}),
            envKeys: saved.envKeys,
            headerKeys: Object.keys(saved.headers ?? {}),
            enabled: saved.enabled,
          },
        };
      }

      case "mcp_server_delete": {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("请提供 MCP 服务标识（id）。");
        const existing = ws.getMcpServer(id);
        const decision = await this.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "extension_write",
          title: `允许「${grant.agent.name}」删除外部 MCP 服务「${existing.name}」？`,
          detail: {
            toolName: "mcp_server_delete",
            extensionId: existing.id,
            reason: `将删除共享外部 MCP 服务「${existing.name} (${existing.id})」并清理关联密钥`,
          },
        });
        if (decision !== "approved") {
          return { deleted: false, approved: false, message: "用户未批准删除该 MCP 服务。" };
        }
        const res = this.callbacks.onMcpServerDelete
          ? await this.callbacks.onMcpServerDelete(existing.id)
          : ws.deleteMcpServer(existing.id);
        this.callbacks.onMatterChanged?.(grant.channelId);
        return { deleted: res.deleted, approved: true, id: existing.id };
      }

      case "team_upsert_agent": {
        const existingId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const existing = existingId ? ws.getAgent(existingId) : undefined;
        if (existing && grant.agent.orgId && existing.orgId && existing.orgId !== grant.agent.orgId) {
          throw new Error("不能跨组织修改其他组织的伙伴配置。");
        }
        const name = typeof args.name === "string" && args.name.trim()
          ? args.name.trim()
          : (existing?.name ?? "");
        const description = typeof args.description === "string" && args.description.trim()
          ? args.description.trim()
          : (existing?.description ?? "");
        const rawSystemPrompt = typeof args.systemPrompt === "string" && args.systemPrompt.trim()
          ? args.systemPrompt.trim()
          : (existing?.systemPrompt ?? "");
        if (!name || !description || !rawSystemPrompt) {
          throw new Error("创建新伙伴时，名称（name）、简介（description）与角色说明（systemPrompt）不能为空。");
        }
        const targetOrg = grant.agent.orgId ? ws.findOrganization(grant.agent.orgId) : undefined;
        const systemPrompt = normalizeOrgNameMentionsToVariable(rawSystemPrompt, targetOrg?.name).text;

        // Validate skillIds & mcpServerIds against the shared catalogs so typos fail clearly
        const allSkillsById = new Map(this.store.skills.list().map((s) => [s.id, s]));
        const skillIds = Array.isArray(args.skillIds)
          ? [...new Set(args.skillIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
          : undefined;
        if (skillIds) {
          for (const sid of skillIds) {
            if (!allSkillsById.has(sid)) {
              throw new Error(`技能「${sid}」尚未在共享技能库中注册，请先调用 skill_upsert 创建。`);
            }
          }
        }

        const mcpServerIds = Array.isArray(args.mcpServerIds)
          ? [...new Set(args.mcpServerIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
          : undefined;
        if (mcpServerIds) {
          for (const serverId of mcpServerIds) {
            if (!ws.findMcpServer(serverId)) {
              throw new Error(`外部 MCP 服务「${serverId}」尚未在共享目录中注册，请先调用 mcp_server_upsert 创建。`);
            }
          }
        }

        const extensionIds = Array.isArray(args.extensionIds)
          ? [...new Set(args.extensionIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
          : undefined;

        let runtimeProviderId: string = typeof args.runtimeProviderId === "string" && args.runtimeProviderId.trim()
          ? args.runtimeProviderId.trim()
          : (existing?.runtimeProviderId ?? "");
        if (!runtimeProviderId) {
          const allProviders = ws.listProviders();
          const callerProvider = allProviders.find((p) => p.id === grant.agent.runtimeProviderId);
          if (callerProvider && callerProvider.available) {
            runtimeProviderId = callerProvider.id;
          } else {
            const readyExternal = allProviders.find((p) => p.available);
            runtimeProviderId = readyExternal?.id ?? grant.agent.runtimeProviderId;
          }
        }
        if (runtimeProviderId) {
          ws.getProvider(runtimeProviderId);
        }

        const modelOverride = typeof args.model === "string" ? args.model.trim() : undefined;
        let runtimeOverride: Record<string, unknown> | undefined = existing?.runtimeOverride;
        if (modelOverride !== undefined) {
          if (modelOverride) {
            runtimeOverride = { ...(existing?.runtimeOverride ?? {}), model: modelOverride };
          } else if (existing?.runtimeOverride) {
            const rest = { ...existing.runtimeOverride };
            delete rest.model;
            runtimeOverride = Object.keys(rest).length > 0 ? rest : undefined;
          } else {
            runtimeOverride = undefined;
          }
        }

        const basePolicy: AgentMcpPolicy = existing?.mcpPolicy ?? {
          team: true,
          artifacts: true,
          memoryRead: true,
          memoryWrite: true,
          extensions: true,
          partnerAdmin: false,
          serverIds: [],
        };
        const nextPolicy: AgentMcpPolicy = {
          ...basePolicy,
          ...(typeof args.team === "boolean" ? { team: args.team } : {}),
          ...(typeof args.extensions === "boolean" ? { extensions: args.extensions } : {}),
          ...(typeof args.partnerAdmin === "boolean" ? { partnerAdmin: args.partnerAdmin } : {}),
          ...(mcpServerIds !== undefined ? { serverIds: mcpServerIds } : {}),
        };

        const roleTitle = typeof args.roleTitle === "string" && args.roleTitle.trim()
          ? args.roleTitle.trim()
          : existing?.roleTitle;
        const requestedAppearance = normalizePartnerAppearanceSpec(args.appearance);
        const existingPalette = ws
          .listAgents(false, grant.agent.orgId)
          .filter((a) => !existing || a.id !== existing.id)
          .map((a) => {
            const mofli = a.avatar?.mofli ?? designDistinctPartnerAppearance({
              id: a.id,
              name: a.name,
              roleTitle: a.roleTitle,
              description: a.description,
              isSecretary: a.isSecretary,
            }).mofli;
            return extractMofliPaletteUsage(mofli, a.name);
          })
          .filter((item): item is PartnerPaletteUsage => Boolean(item));

        let nextAvatar = existing?.avatar;
        if (!existing) {
          const autoDesigned = designDistinctPartnerAppearance({
            name,
            roleTitle,
            description,
            existingPalette,
          });
          const mergedSpec: PartnerAppearanceSpec = requestedAppearance
            ? {
                ...autoDesigned.spec,
                ...requestedAppearance,
                color: requestedAppearance.color ?? autoDesigned.spec.color,
                material: requestedAppearance.material ?? autoDesigned.spec.material,
                ...(requestedAppearance.accessories !== undefined ? { accessories: requestedAppearance.accessories } : {}),
              }
            : autoDesigned.spec;
          const nextMofli = compilePartnerAppearance(mergedSpec, autoDesigned.mofli);
          nextAvatar = {
            icon: "sparkles",
            color: nextMofli.skin.colors.body,
            mofli: nextMofli,
          };
        } else if (requestedAppearance) {
          const baseMofli = existing.avatar?.mofli ?? designDistinctPartnerAppearance({
            id: existing.id,
            name: existing.name,
            roleTitle: existing.roleTitle,
            description: existing.description,
            isSecretary: existing.isSecretary,
            existingPalette,
          }).mofli;
          const nextMofli = compilePartnerAppearance(requestedAppearance, baseMofli);
          nextAvatar = {
            icon: existing.avatar?.icon || "sparkles",
            color: nextMofli.skin.colors.body,
            mofli: nextMofli,
          };
        }

        const resolvedDefaultCwd = typeof args.defaultCwd === "string"
          ? (args.defaultCwd.trim() || undefined)
          : existing?.defaultCwd;
        const resolvedWorkspacePolicy = args.workspacePolicy === "shared"
          || args.workspacePolicy === "isolated_dir"
          || args.workspacePolicy === "git_worktree"
          ? args.workspacePolicy
          : existing?.workspacePolicy;
        const resolvedMemoryMode = args.memoryMode === "private_only"
          || args.memoryMode === "read_global_write_private"
          || args.memoryMode === "shared_global"
          ? args.memoryMode
          : existing?.memoryMode;

        const upsertInput: AgentProfileInput = {
          ...(existing ? {
            id: existing.id,
            slug: existing.slug,
            ...(existing.reportsToAgentId ? { reportsToAgentId: existing.reportsToAgentId } : {}),
            ...(existing.executionSafetyMode ? { executionSafetyMode: existing.executionSafetyMode } : {}),
            ...(existing.monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd: existing.monthlyBudgetUsd } : {}),
            ...(existing.contextRules ? { contextRules: existing.contextRules } : {}),
            maxConcurrency: existing.maxConcurrency,
          } : {}),
          ...(nextAvatar ? { avatar: nextAvatar } : {}),
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          name,
          ...(roleTitle ? { roleTitle } : {}),
          description,
          systemPrompt,
          runtimeProviderId,
          ...(runtimeOverride !== undefined ? { runtimeOverride } : {}),
          ...(resolvedDefaultCwd ? { defaultCwd: resolvedDefaultCwd } : {}),
          ...(resolvedWorkspacePolicy ? { workspacePolicy: resolvedWorkspacePolicy } : {}),
          ...(resolvedMemoryMode ? { memoryMode: resolvedMemoryMode } : {}),
          ...(skillIds !== undefined ? { skillIds } : {}),
          ...(extensionIds !== undefined ? { extensionIds } : {}),
          mcpPolicy: nextPolicy,
        };
        const saved = ws.upsertAgent(upsertInput);
        ws.ensureAgentDirectChannel(saved);

        const org = saved.orgId ? ws.findOrganization(saved.orgId) : undefined;
        const dirs = org ? ws.ensureAgentDirectories(org, saved) : undefined;
        const targetDir = saved.defaultCwd?.trim() || dirs?.workspaceDir || this.store.orgWorkspaceRoot(saved.orgId);

        const syncedSkills = this.syncPartnerSkills(saved);

        const seededFiles: { relativePath: string; path: string; size: number }[] = [];
        if (Array.isArray(args.seedFiles) && args.seedFiles.length > 0) {
          const MAX_SEED_FILE_BYTES = 512 * 1024;
          for (const rawEntry of args.seedFiles.slice(0, 24)) {
            if (!rawEntry || typeof rawEntry !== "object") continue;
            const entry = rawEntry as { relativePath?: unknown; content?: unknown };
            const rel = typeof entry.relativePath === "string" ? entry.relativePath.trim().replaceAll("\\", "/") : "";
            const content = typeof entry.content === "string" ? entry.content : "";
            if (!rel) throw new Error("seedFiles.relativePath 不能为空。");
            const firstSeg = rel.split("/").filter(Boolean)[0];
            if (firstSeg === ".git" || rel.startsWith(".agents/skills/") || basename(rel) === "mcp.json") {
              throw new Error(`不允许通过 seedFiles 写入受保护路径：${rel}`);
            }
            const bytes = Buffer.from(content, "utf8");
            if (bytes.length > MAX_SEED_FILE_BYTES) {
              throw new Error(`预置文件「${rel}」超过 512 KiB 大小限制。`);
            }
            const mat = materializeArtifactToDir(
              targetDir,
              { name: basename(rel), mimeType: inferMimeType(rel) },
              bytes,
              rel,
            );
            seededFiles.push({ relativePath: mat.relativePath, path: mat.path, size: mat.size });
          }
        }

        this.callbacks.onMatterChanged?.(grant.channelId);
        const chatLink = `keyline://agent/${saved.id}`;
        const configLink = `keyline://agent/${saved.id}/config`;
        const cardSnippet = [
          "```keyline-card",
          JSON.stringify({
            type: "partner",
            agentId: saved.id,
            name: saved.name,
            ...(saved.roleTitle ? { role: saved.roleTitle } : {}),
            summary: saved.description,
            actionLabel: `与${saved.name}对话`,
          }),
          "```",
        ].join("\n");
        return {
          agent: saved,
          appearance: describePartnerAppearance(saved.avatar?.mofli),
          workspaceDir: targetDir,
          syncedSkills: syncedSkills.map((s) => ({ id: s.id, name: s.name, path: s.path })),
          boundMcpServerIds: saved.mcpPolicy.serverIds ?? [],
          seededFiles,
          chatLink,
          configLink,
          cardSnippet,
        };
      }

      case "connector_list": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能查看组织连接器目录。");
        }
        const agentFilter = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
        const platformFilter = typeof args.platform === "string" && args.platform.trim() ? args.platform.trim() : undefined;
        const list = this.store.connectors.listPartnerConnectors(agentFilter)
          .filter((item) => !platformFilter || item.endpoint.platform === platformFilter)
          .map((item) => ({
            bindingId: item.binding.id,
            agentId: item.binding.agentId,
            endpointId: item.endpoint.id,
            platform: item.endpoint.platform,
            label: item.endpoint.label,
            status: item.endpoint.status,
            lastError: item.endpoint.lastError,
            externalAppId: item.endpoint.externalAppId,
            externalActorName: item.endpoint.externalActorName,
            enabled: item.binding.enabled,
            modes: item.binding.modes,
            scope: item.binding.scope,
            outboundPolicy: item.binding.outboundPolicy,
            relayPolicy: item.binding.relayPolicy,
            triagePolicy: item.binding.triagePolicy,
            channelCount: item.channelCount,
            undigestedCount: item.undigestedCount,
            configLink: `keyline://agent/${item.binding.agentId}/config`,
          }));
        return { connectors: list };
      }

      case "connector_qr_begin": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能发起外部平台扫码接入。");
        }
        if (!this.callbacks.onConnectorQrBegin) {
          throw new Error("当前运行时未启用扫码接入回调。");
        }
        const platform = args.platform === "feishu" || args.platform === "dingtalk" || args.platform === "wechat"
          ? args.platform
          : null;
        if (!platform) throw new Error("platform 仅支持 wechat、feishu 或 dingtalk。");
        const feishuRegion = args.feishuRegion === "lark" ? "lark" : "feishu";
        const targetAgentId = typeof args.agentId === "string" && args.agentId.trim()
          ? args.agentId.trim()
          : grant.agentId;
        const targetAgent = this.store.workspace.getAgent(targetAgentId);
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim().slice(0, 80) : undefined;
        const raw = await this.callbacks.onConnectorQrBegin({ platform, feishuRegion }) as {
          sessionId: string;
          platform: "feishu" | "dingtalk" | "wechat";
          verificationUri: string;
          userCode?: string;
          intervalSeconds?: number;
          expiresInSeconds?: number;
        };
        const expiresInSeconds = typeof raw?.expiresInSeconds === "number" && raw.expiresInSeconds > 0
          ? raw.expiresInSeconds
          : 300;
        const expiresAt = Date.now() + expiresInSeconds * 1000;
        const platformName = platform === "feishu"
          ? (feishuRegion === "lark" ? "Lark" : "飞书")
          : platformDisplayName(platform);
        const keylineCard: Record<string, unknown> = {
          type: "connector_qr",
          platform,
          sessionId: raw.sessionId,
          verificationUri: raw.verificationUri,
          agentId: targetAgent.id,
          agentName: targetAgent.name,
          title: `扫码接入${platformName}`,
          description: platform === "wechat"
            ? `请使用手机微信扫描下方二维码并点击确认，授权后将自动绑定到「${targetAgent.name}」并启动连接。`
            : `请使用手机${platformName}扫描下方二维码完成授权，Keyline 将自动创建机器人并绑定到「${targetAgent.name}」。`,
          expiresAt,
          ...(raw.userCode ? { userCode: raw.userCode } : {}),
          ...(platform === "feishu" ? { feishuRegion } : {}),
          ...(label ? { label } : {}),
        };
        const cardSnippet = `\`\`\`keyline-card\n${JSON.stringify(keylineCard)}\n\`\`\``;
        return {
          ...raw,
          agentId: targetAgent.id,
          agentName: targetAgent.name,
          expiresAt,
          keylineCard,
          cardSnippet,
          instruction: "请直接将 cardSnippet 原样包含在给用户的回复中，Keyline 会在对话流中直接渲染高清二维码并自动轮询授权状态、完成后自动绑定并启动连接；切勿操作桌面界面或只输出纯文本链接。",
        };
      }

      case "connector_qr_poll": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能轮询扫码接入结果。");
        }
        if (!this.callbacks.onConnectorQrPoll) {
          throw new Error("当前运行时未启用扫码轮询回调。");
        }
        const sessionId = String(args.sessionId ?? "").trim();
        const agentId = String(args.agentId ?? "").trim();
        if (!sessionId || !agentId) throw new Error("请提供 sessionId 与 agentId。");
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim().slice(0, 80) : undefined;
        return this.callbacks.onConnectorQrPoll({ sessionId, agentId, ...(label ? { label } : {}) });
      }

      case "connector_upsert": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能创建或配置外部平台连接器。");
        }
        if (!this.callbacks.onConnectorUpsert) {
          throw new Error("当前运行时未启用连接器创建/更新回调。");
        }
        const agentId = String(args.agentId ?? "").trim();
        if (!agentId) throw new Error("请提供目标伙伴的 agentId。");
        const targetAgent = this.store.workspace.getAgent(agentId);
        const validPlatforms: ConnectorPlatform[] = ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"];
        const platform = typeof args.platform === "string" && validPlatforms.includes(args.platform as ConnectorPlatform)
          ? (args.platform as ConnectorPlatform)
          : null;
        if (!platform) throw new Error("platform 仅支持 feishu、dingtalk、wechat、wecom、reddit 或 webhook。");

        const existingBinding = typeof args.bindingId === "string" && args.bindingId.trim()
          ? this.store.connectors.getBinding(args.bindingId.trim())
          : undefined;
        const existingEndpointId = (typeof args.endpointId === "string" && args.endpointId.trim())
          || existingBinding?.endpointId
          || undefined;
        const existingEndpoint = existingEndpointId
          ? this.store.connectors.getEndpoint(existingEndpointId)
          : undefined;

        const rawSecrets = args.secrets && typeof args.secrets === "object"
          ? (args.secrets as Record<string, unknown>)
          : undefined;
        const cleanSecrets: ConnectorSecretPayload = {};
        if (rawSecrets) {
          const allowedSecretKeys: Array<keyof ConnectorSecretPayload> = [
            "appId", "appSecret", "clientId", "clientSecret", "robotCode",
            "botToken", "botId", "botSecret",
            "webhookUrl", "webhookSecret",
            "redditClientId", "redditClientSecret", "redditRefreshToken",
          ];
          for (const key of allowedSecretKeys) {
            const val = rawSecrets[key];
            if (typeof val === "string" && val.trim()) {
              cleanSecrets[key] = val.trim();
            }
          }
        }
        const hasNewSecrets = Object.keys(cleanSecrets).length > 0;

        const derivedExternalAppId = (typeof args.externalAppId === "string" && args.externalAppId.trim())
          || (platform === "wecom" ? cleanSecrets.botId : undefined)
          || (platform === "feishu" ? cleanSecrets.appId : undefined)
          || (platform === "dingtalk" ? cleanSecrets.clientId : undefined)
          || existingEndpoint?.externalAppId
          || undefined;

        const nextConfig: NonNullable<PartnerConnectorUpsertInput["config"]> = {
          ...(existingEndpoint?.config ?? {}),
          ...(typeof args.domain === "string" && args.domain.trim() ? { domain: args.domain.trim() } : {}),
          ...(typeof args.robotCode === "string" && args.robotCode.trim() ? { robotCode: args.robotCode.trim() } : {}),
          ...(cleanSecrets.robotCode ? { robotCode: cleanSecrets.robotCode } : {}),
          ...(cleanSecrets.webhookUrl ? { webhookUrl: cleanSecrets.webhookUrl } : {}),
          ...(typeof args.webhookFormat === "string" && ["generic", "slack", "discord", "wecom"].includes(args.webhookFormat)
            ? { webhookFormat: args.webhookFormat as "generic" | "slack" | "discord" | "wecom" }
            : {}),
          ...(typeof args.pollUrl === "string" && args.pollUrl.trim() ? { pollUrl: args.pollUrl.trim() } : {}),
          ...(Array.isArray(args.subreddits) ? { subreddits: args.subreddits.map((s) => String(s).trim()).filter(Boolean) } : {}),
          ...(Array.isArray(args.keywords) ? { keywords: args.keywords.map((s) => String(s).trim()).filter(Boolean) } : {}),
          ...(typeof args.pollIntervalSec === "number" ? { pollIntervalSec: Math.max(30, Math.floor(args.pollIntervalSec)) } : {}),
        };

        const rawScope = args.scope && typeof args.scope === "object"
          ? (args.scope as Record<string, unknown>)
          : undefined;
        const defaultScope: PartnerConnectorUpsertInput["scope"] = platform === "wechat"
          ? { allowDm: true, dmPolicy: "owner_only", groupPolicy: "disabled", typingReaction: true }
          : platform === "wecom" || platform === "feishu" || platform === "dingtalk"
            ? { allowDm: true, dmPolicy: "owner_only", groupPolicy: "mention_only", typingReaction: true }
            : { allowDm: true, dmPolicy: "owner_only", groupPolicy: "disabled" };

        const mergedScope = {
          ...(existingBinding?.scope ?? defaultScope),
          ...(rawScope ?? {}),
        };

        const label = (typeof args.label === "string" && args.label.trim() ? args.label.trim().slice(0, 80) : undefined)
          || existingEndpoint?.label
          || `${targetAgent.name} · ${platformDisplayName(platform)}`;

        const saved = await this.callbacks.onConnectorUpsert({
          ...(existingEndpoint ? { endpointId: existingEndpoint.id } : {}),
          agentId: targetAgent.id,
          platform,
          identityKind: platform === "reddit" && nextConfig.useRssFallback ? "feed_public" : "bot",
          label,
          enabled: typeof args.enabled === "boolean" ? args.enabled : (existingBinding?.enabled ?? true),
          ...(derivedExternalAppId ? { externalAppId: derivedExternalAppId } : {}),
          config: nextConfig,
          ...(hasNewSecrets ? { secrets: cleanSecrets } : {}),
          modes: Array.isArray(args.modes)
            ? (args.modes.map(String) as PartnerConnectorUpsertInput["modes"])
            : (existingBinding?.modes ?? ["interactive"]),
          scope: mergedScope,
          outboundPolicy: typeof args.outboundPolicy === "string"
            ? (args.outboundPolicy as PartnerConnectorUpsertInput["outboundPolicy"])
            : (existingBinding?.outboundPolicy ?? "require_approval"),
          ...(args.relayPolicy && typeof args.relayPolicy === "object"
            ? { relayPolicy: { ...(existingBinding?.relayPolicy ?? {}), ...(args.relayPolicy as Record<string, unknown>) } }
            : existingBinding?.relayPolicy ? { relayPolicy: existingBinding.relayPolicy } : {}),
          ...(args.triagePolicy && typeof args.triagePolicy === "object"
            ? { triagePolicy: { ...(existingBinding?.triagePolicy ?? {}), ...(args.triagePolicy as Record<string, unknown>) } }
            : existingBinding?.triagePolicy ? { triagePolicy: existingBinding.triagePolicy } : {}),
        });

        const configLink = `keyline://agent/${targetAgent.id}/config`;
        const cardSnippet = `\`\`\`keyline-card\n${JSON.stringify({
          type: "action",
          title: `查看「${targetAgent.name}」的${platformDisplayName(platform)}连接配置`,
          description: `连接状态：${saved.endpoint.status} · 可在伙伴设置中调整私聊/群聊权限与策略`,
          actionLabel: "打开配置",
          href: configLink,
        })}\n\`\`\``;
        return {
          bindingId: saved.binding.id,
          endpointId: saved.endpoint.id,
          agentId: saved.binding.agentId,
          agentName: targetAgent.name,
          platform: saved.endpoint.platform,
          label: saved.endpoint.label,
          status: saved.endpoint.status,
          hasSecret: Boolean(saved.endpoint.hasSecret),
          externalAppId: saved.endpoint.externalAppId,
          enabled: saved.binding.enabled,
          modes: saved.binding.modes,
          scope: saved.binding.scope,
          outboundPolicy: saved.binding.outboundPolicy,
          configLink,
          cardSnippet,
        };
      }

      case "connector_test": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能测试外部平台连接。");
        }
        if (!this.callbacks.onConnectorTest) {
          throw new Error("当前运行时未启用连接测试回调。");
        }
        const validPlatforms: ConnectorPlatform[] = ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"];
        const platform = typeof args.platform === "string" && validPlatforms.includes(args.platform as ConnectorPlatform)
          ? (args.platform as ConnectorPlatform)
          : undefined;
        const bindingId = typeof args.bindingId === "string" && args.bindingId.trim() ? args.bindingId.trim() : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        if (!bindingId && !endpointId && !platform) {
          throw new Error("请提供 bindingId、endpointId 或 platform。");
        }
        const secrets = args.secrets && typeof args.secrets === "object"
          ? (args.secrets as ConnectorSecretPayload)
          : undefined;
        return this.callbacks.onConnectorTest({
          ...(bindingId ? { bindingId } : {}),
          ...(endpointId ? { endpointId } : {}),
          ...(platform ? { platform } : {}),
          ...(typeof args.domain === "string" && args.domain.trim() ? { config: { domain: args.domain.trim() } } : {}),
          ...(typeof args.externalAppId === "string" && args.externalAppId.trim() ? { externalAppId: args.externalAppId.trim() } : {}),
          ...(secrets ? { secrets } : {}),
        });
      }

      case "connector_delete": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能移除外部平台连接。");
        }
        if (!this.callbacks.onConnectorDelete) {
          throw new Error("当前运行时未启用连接删除回调。");
        }
        const bindingId = String(args.bindingId ?? "").trim();
        if (!bindingId) throw new Error("请提供 bindingId。");
        const result = await this.callbacks.onConnectorDelete(bindingId);
        return { ...result, bindingId };
      }

      case "connector_update_binding": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能更新外部平台连接配置。");
        }
        if (!this.callbacks.onConnectorUpdateBinding) {
          throw new Error("当前运行时未启用连接配置更新回调。");
        }
        const bindingId = String(args.bindingId ?? "").trim();
        if (!bindingId) throw new Error("请提供 bindingId。");
        return this.callbacks.onConnectorUpdateBinding({
          bindingId,
          ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
          ...(Array.isArray(args.modes) ? { modes: args.modes.map(String) } : {}),
          ...(args.scope && typeof args.scope === "object" ? { scope: args.scope as Record<string, unknown> } : {}),
          ...(typeof args.outboundPolicy === "string" ? { outboundPolicy: args.outboundPolicy } : {}),
          ...(args.relayPolicy && typeof args.relayPolicy === "object" ? { relayPolicy: args.relayPolicy as Record<string, unknown> } : {}),
          ...(args.triagePolicy && typeof args.triagePolicy === "object" ? { triagePolicy: args.triagePolicy as Record<string, unknown> } : {}),
        });
      }

      case "connector_list_chats": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能诊断外部平台会话与事件。");
        }
        const agentId = String(args.agentId ?? "").trim();
        if (!agentId) throw new Error("请提供 agentId。");
        if (args.refresh !== false && this.callbacks.onConnectorSyncChats) {
          await this.callbacks.onConnectorSyncChats({ agentId }).catch(() => undefined);
        }
        const platform = args.platform === "feishu" || args.platform === "dingtalk" || args.platform === "wechat" || args.platform === "wecom" || args.platform === "reddit" || args.platform === "webhook"
          ? args.platform
          : undefined;
        const links = this.store.connectors.listChannelLinksForAgent(agentId, platform);
        const bindings = this.store.connectors.listBindingsForAgent(agentId);
        const limit = typeof args.limit === "number" ? Math.max(1, Math.min(30, Math.floor(args.limit))) : 15;
        const recentEvents = args.includeRecentEvents === false
          ? []
          : bindings.flatMap((b) =>
              this.store.connectors.listEvents({ endpointId: b.endpointId, limit }).map((ev) => ({
                id: ev.id,
                endpointId: ev.endpointId,
                sourceKind: ev.sourceKind,
                senderName: ev.senderName,
                textPreview: ev.text.slice(0, 180),
                triageLevel: ev.triageLevel,
                handledAt: ev.handledAt ?? null,
                createdAt: ev.createdAt,
              })),
            ).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
        return {
          chats: links.map((l) => ({
            channelId: l.channelId,
            endpointId: l.endpointId,
            platform: l.platform,
            externalChatId: l.externalChatId,
            sourceKind: l.sourceKind,
            trustScope: l.trustScope,
            externalTitle: l.externalTitle,
            lastMessageAt: l.lastMessageAt,
          })),
          recentEvents,
        };
      }

      case "feishu_workspace_status": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查询飞书工作区与授权状态。");
        }
        if (!this.callbacks.onFeishuWorkspaceStatus) {
          throw new Error("当前运行时未启用飞书工作区状态查询回调。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        return this.callbacks.onFeishuWorkspaceStatus({
          agentId: grant.agentId,
          ...(endpointId ? { endpointId } : {}),
        });
      }

      case "feishu_doc_read": {
        if (!this.callbacks.onFeishuDocRead) {
          throw new Error("当前运行时未启用飞书文档读取能力。");
        }
        const urlOrToken = String(args.urlOrToken ?? "").trim();
        if (!urlOrToken) throw new Error("请提供飞书文档或知识库链接 / token（urlOrToken）。");
        const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
        const kind = typeof args.kind === "string" && ["auto", "docx", "doc", "wiki", "sheet", "bitable", "file", "folder"].includes(args.kind)
          ? (args.kind as "auto" | "docx" | "doc" | "wiki" | "sheet" | "bitable" | "file" | "folder")
          : "auto";
        const endpointId = isOwner && typeof args.endpointId === "string" && args.endpointId.trim()
          ? args.endpointId.trim()
          : grant.externalLink?.platform === "feishu" ? grant.externalLink.endpointId : undefined;
        const authMode = isOwner && (args.authMode === "auto" || args.authMode === "user" || args.authMode === "bot")
          ? args.authMode
          : (isOwner ? "auto" : "bot");
        const maxChars = typeof args.maxChars === "number" && Number.isFinite(args.maxChars) ? Math.floor(args.maxChars) : undefined;
        const tableId = typeof args.tableId === "string" && args.tableId.trim() ? args.tableId.trim() : undefined;
        const viewId = typeof args.viewId === "string" && args.viewId.trim() ? args.viewId.trim() : undefined;
        const sheetId = typeof args.sheetId === "string" && args.sheetId.trim() ? args.sheetId.trim() : undefined;
        const range = typeof args.range === "string" && args.range.trim() ? args.range.trim() : undefined;
        const pageSize = typeof args.pageSize === "number" && Number.isFinite(args.pageSize) ? Math.floor(args.pageSize) : undefined;
        const maxRecords = typeof args.maxRecords === "number" && Number.isFinite(args.maxRecords) ? Math.floor(args.maxRecords) : undefined;
        const pageToken = typeof args.pageToken === "string" && args.pageToken.trim() ? args.pageToken.trim() : undefined;
        const fieldNames = Array.isArray(args.fieldNames)
          ? args.fieldNames.map((f) => String(f).trim()).filter(Boolean)
          : undefined;
        const filter = isOwner && args.filter && typeof args.filter === "object" && !Array.isArray(args.filter)
          ? (args.filter as Record<string, unknown>)
          : undefined;
        const sort = isOwner && Array.isArray(args.sort)
          ? args.sort
              .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === "object" && !Array.isArray(s))
              .map((s) => ({
                field_name: String(s.field_name ?? "").trim(),
                ...(typeof s.desc === "boolean" ? { desc: s.desc } : {}),
              }))
              .filter((s) => Boolean(s.field_name))
          : undefined;
        return this.callbacks.onFeishuDocRead({
          agentId: grant.agentId,
          ...(endpointId ? { endpointId } : {}),
          urlOrToken,
          kind,
          authMode,
          ...(maxChars ? { maxChars } : {}),
          ...(tableId ? { tableId } : {}),
          ...(viewId ? { viewId } : {}),
          ...(sheetId ? { sheetId } : {}),
          ...(range ? { range } : {}),
          ...(pageSize ? { pageSize } : {}),
          ...(maxRecords ? { maxRecords } : {}),
          ...(pageToken ? { pageToken } : {}),
          ...(fieldNames?.length ? { fieldNames } : {}),
          ...(filter ? { filter } : {}),
          ...(sort?.length ? { sort } : {}),
          allowUserIdentity: isOwner,
        });
      }

      case "feishu_doc_search": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可搜索个人飞书云文档。");
        }
        if (!this.callbacks.onFeishuDocSearch) {
          throw new Error("当前运行时未启用飞书文档搜索能力。");
        }
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("请提供搜索关键词（query）。");
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const docsTypes = Array.isArray(args.docsTypes) ? args.docsTypes.map(String).filter(Boolean) : undefined;
        const count = typeof args.count === "number" && Number.isFinite(args.count) ? Math.floor(args.count) : undefined;
        const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.floor(args.offset) : undefined;
        return this.callbacks.onFeishuDocSearch({
          agentId: grant.agentId,
          ...(endpointId ? { endpointId } : {}),
          query,
          ...(docsTypes?.length ? { docsTypes } : {}),
          ...(count !== undefined ? { count } : {}),
          ...(offset !== undefined ? { offset } : {}),
        });
      }

      case "feishu_wiki_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可浏览飞书知识库空间。");
        }
        if (!this.callbacks.onFeishuWikiList) {
          throw new Error("当前运行时未启用飞书知识库浏览能力。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const spaceId = typeof args.spaceId === "string" && args.spaceId.trim() ? args.spaceId.trim() : undefined;
        const parentNodeToken = typeof args.parentNodeToken === "string" && args.parentNodeToken.trim() ? args.parentNodeToken.trim() : undefined;
        const pageSize = typeof args.pageSize === "number" && Number.isFinite(args.pageSize) ? Math.floor(args.pageSize) : undefined;
        const authMode = args.authMode === "auto" || args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto";
        return this.callbacks.onFeishuWikiList({
          agentId: grant.agentId,
          ...(endpointId ? { endpointId } : {}),
          ...(spaceId ? { spaceId } : {}),
          ...(parentNodeToken ? { parentNodeToken } : {}),
          ...(pageSize !== undefined ? { pageSize } : {}),
          authMode,
        });
      }

      case "feishu_drive_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可浏览飞书云盘目录。");
        }
        if (!this.callbacks.onFeishuDriveList) {
          throw new Error("当前运行时未启用飞书云盘浏览能力。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const folderToken = typeof args.folderToken === "string" && args.folderToken.trim() ? args.folderToken.trim() : undefined;
        const pageSize = typeof args.pageSize === "number" && Number.isFinite(args.pageSize) ? Math.floor(args.pageSize) : undefined;
        const authMode = args.authMode === "auto" || args.authMode === "user" || args.authMode === "bot" ? args.authMode : "auto";
        return this.callbacks.onFeishuDriveList({
          agentId: grant.agentId,
          ...(endpointId ? { endpointId } : {}),
          ...(folderToken ? { folderToken } : {}),
          ...(pageSize !== undefined ? { pageSize } : {}),
          authMode,
        });
      }

      case "feishu_oauth_begin": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可发起飞书个人身份授权。");
        }
        if (!this.callbacks.onFeishuOAuthBegin) {
          throw new Error("当前运行时未启用飞书个人身份扫码授权回调。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const scopes = Array.isArray(args.scopes) ? args.scopes.map(String).map((s) => s.trim()).filter(Boolean) : undefined;
        const includeDefaultDocScopes = args.includeDefaultDocScopes !== false;
        const raw = await this.callbacks.onFeishuOAuthBegin({
          agentId: grant.agentId,
          ...(endpointId ? { endpointId } : {}),
          ...(scopes?.length ? { scopes } : {}),
          includeDefaultDocScopes,
        }) as
          | {
              ok: true;
              sessionId: string;
              endpointId: string;
              appId: string;
              isLark: boolean;
              verificationUri: string;
              userCode?: string;
              scopes: string[];
              expiresInSeconds: number;
              intervalSeconds: number;
              agentId?: string;
              agentName?: string;
              endpointLabel?: string;
            }
          | { ok: false; guidance: Record<string, unknown> };

        if (!raw || raw.ok !== true) {
          return raw;
        }

        const expiresInSeconds = typeof raw.expiresInSeconds === "number" && raw.expiresInSeconds > 0
          ? raw.expiresInSeconds
          : 240;
        const expiresAt = Date.now() + expiresInSeconds * 1000;
        const platformName = raw.isLark ? "Lark" : "飞书";
        const targetAgentId = raw.agentId || grant.agentId;
        const targetAgentName = raw.agentName || grant.agent.name;
        const keylineCard: Record<string, unknown> = {
          type: "connector_qr",
          flow: "feishu_user_oauth",
          platform: "feishu",
          sessionId: raw.sessionId,
          endpointId: raw.endpointId,
          verificationUri: raw.verificationUri,
          agentId: targetAgentId,
          agentName: targetAgentName,
          title: `扫码授权${platformName}个人文档权限`,
          description: `复用现有机器人（${raw.appId}），手机${platformName}扫码确认后即可读取与搜索你有权查看的文档、知识库与云盘，无需新建机器人。`,
          expiresAt,
          feishuRegion: raw.isLark ? "lark" : "feishu",
          scopes: raw.scopes,
          ...(raw.userCode ? { userCode: raw.userCode } : {}),
          ...(raw.endpointLabel ? { label: raw.endpointLabel } : {}),
        };
        const cardSnippet = `\`\`\`keyline-card\n${JSON.stringify(keylineCard)}\n\`\`\``;
        return {
          ...raw,
          expiresAt,
          keylineCard,
          cardSnippet,
          instruction: "请直接将 cardSnippet 原样包含在给用户的回复中，Keyline 会在对话流中直接渲染高清二维码并自动轮询授权状态、完成后自动保存个人授权令牌；切勿新建机器人。",
        };
      }

      case "feishu_oauth_poll": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查询飞书个人身份授权状态。");
        }
        if (!this.callbacks.onFeishuOAuthPoll) {
          throw new Error("当前运行时未启用飞书个人身份授权轮询回调。");
        }
        const sessionId = String(args.sessionId ?? "").trim();
        if (!sessionId) throw new Error("请提供 sessionId。");
        return this.callbacks.onFeishuOAuthPoll({ sessionId });
      }

      case "feishu_bridge_sync": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可将飞书机器人同步到 CLI 或外部 MCP。");
        }
        if (!this.callbacks.onFeishuBridgeSync) {
          throw new Error("当前运行时未启用飞书 CLI / MCP 联动同步回调。");
        }
        const target = args.target === "lark_cli" || args.target === "lark_mcp" || args.target === "both"
          ? args.target
          : null;
        if (!target) throw new Error("target 仅支持 lark_cli、lark_mcp 或 both。");
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const profileName = typeof args.profileName === "string" && args.profileName.trim() ? args.profileName.trim().slice(0, 64) : undefined;
        const bindToAgentId = typeof args.bindToAgentId === "string" && args.bindToAgentId.trim()
          ? args.bindToAgentId.trim()
          : grant.agentId;

        if (target === "lark_cli" || target === "both") {
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "extension_write",
            title: target === "both"
              ? "复用现有飞书机器人同步 lark-cli 并挂载官方 MCP"
              : "复用现有飞书机器人写入 ~/.lark-cli/config.json",
            detail: {
              toolName: "feishu_bridge_sync",
              target,
              ...(endpointId ? { endpointId } : {}),
              ...(profileName ? { profileName } : {}),
              bindToAgentId,
              configPath: join(homedir(), ".lark-cli", "config.json"),
              note: "将直接复用 Keyline 钥匙串中已有飞书机器人的 App ID / App Secret 写入仅本人可读的本地配置（0600），不新建机器人。",
            },
          });
          if (decision !== "approved") {
            throw new Error("用户已取消同步飞书配置到 lark-cli。");
          }
        }

        return this.callbacks.onFeishuBridgeSync({
          agentId: grant.agentId,
          target,
          ...(endpointId ? { endpointId } : {}),
          ...(profileName ? { profileName } : {}),
          bindToAgentId,
        });
      }

      case "github_connections_status": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查看软件级 GitHub 连接状态。");
        }
        if (!this.callbacks.onGitHubStatus) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        return this.callbacks.onGitHubStatus({ ...(endpointId ? { endpointId } : {}) });
      }

      case "github_repo_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可列出 GitHub 仓库。");
        }
        if (!this.callbacks.onGitHubRepoList) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;
        const perPage = typeof args.perPage === "number" && Number.isFinite(args.perPage) ? Math.floor(args.perPage) : undefined;
        const page = typeof args.page === "number" && Number.isFinite(args.page) ? Math.floor(args.page) : undefined;
        return this.callbacks.onGitHubRepoList({
          ...(endpointId ? { endpointId } : {}),
          ...(query ? { query } : {}),
          ...(perPage !== undefined ? { perPage } : {}),
          ...(page !== undefined ? { page } : {}),
        });
      }

      case "github_issue_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取 GitHub Issue 列表。");
        }
        if (!this.callbacks.onGitHubIssueList) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const repo = String(args.repo ?? "").trim();
        if (!repo) throw new Error("请提供仓库名称（owner/repo）。");
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const state = args.state === "closed" || args.state === "all" ? args.state : "open";
        const labels = Array.isArray(args.labels) ? args.labels.map(String).map((s) => s.trim()).filter(Boolean) : undefined;
        const perPage = typeof args.perPage === "number" && Number.isFinite(args.perPage) ? Math.floor(args.perPage) : undefined;
        return this.callbacks.onGitHubIssueList({
          ...(endpointId ? { endpointId } : {}),
          repo,
          state,
          ...(labels?.length ? { labels } : {}),
          ...(perPage !== undefined ? { perPage } : {}),
          includePullRequests: args.includePullRequests !== false,
        });
      }

      case "github_issue_read": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取 GitHub Issue 详情。");
        }
        if (!this.callbacks.onGitHubIssueRead) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const issueNumber = Number(args.issueNumber);
        if (!repo || !Number.isFinite(issueNumber) || issueNumber <= 0) {
          throw new Error("请提供有效的 repo（owner/repo）和 issueNumber。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const maxComments = typeof args.maxComments === "number" && Number.isFinite(args.maxComments) ? Math.floor(args.maxComments) : undefined;
        return this.callbacks.onGitHubIssueRead({
          ...(endpointId ? { endpointId } : {}),
          repo,
          issueNumber: Math.floor(issueNumber),
          includeComments: args.includeComments !== false,
          ...(maxComments !== undefined ? { maxComments } : {}),
        });
      }

      case "github_pr_read": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取 GitHub Pull Request 详情。");
        }
        if (!this.callbacks.onGitHubPrRead) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const pullNumber = Number(args.pullNumber);
        if (!repo || !Number.isFinite(pullNumber) || pullNumber <= 0) {
          throw new Error("请提供有效的 repo（owner/repo）和 pullNumber。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const maxFiles = typeof args.maxFiles === "number" && Number.isFinite(args.maxFiles) ? Math.floor(args.maxFiles) : undefined;
        return this.callbacks.onGitHubPrRead({
          ...(endpointId ? { endpointId } : {}),
          repo,
          pullNumber: Math.floor(pullNumber),
          includeFiles: args.includeFiles !== false,
          ...(maxFiles !== undefined ? { maxFiles } : {}),
        });
      }

      case "github_issue_search": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可搜索 GitHub Issue。");
        }
        if (!this.callbacks.onGitHubIssueSearch) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("请提供搜索关键词 query。");
        const repo = typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const perPage = typeof args.perPage === "number" && Number.isFinite(args.perPage) ? Math.floor(args.perPage) : undefined;
        return this.callbacks.onGitHubIssueSearch({
          ...(endpointId ? { endpointId } : {}),
          query,
          ...(repo ? { repo } : {}),
          ...(perPage !== undefined ? { perPage } : {}),
        });
      }

      case "github_issue_comment": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可向 GitHub 发表评论。");
        }
        if (!this.callbacks.onGitHubIssueComment) {
          throw new Error("当前运行时未启用 GitHub 评论能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const issueNumber = Number(args.issueNumber);
        const body = String(args.body ?? "").trim();
        if (!repo || !Number.isFinite(issueNumber) || issueNumber <= 0 || !body) {
          throw new Error("请提供有效的 repo、issueNumber 和评论内容 body。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;

        // Auto-reply GitHub watchers skip interactive approval only for their configured repo
        let skipApproval = false;
        if (grant.taskId) {
          const reqId = this.store.background.taskRequestId(grant.taskId);
          const m = reqId?.match(/^ghwatch:(ghwatch:[^:]+):/);
          if (m) {
            try {
              const w = this.store.background.githubWatcher(m[1]!);
              if (w.replyMode === "auto_reply" && w.repo.toLowerCase() === repo.toLowerCase()) {
                skipApproval = true;
              }
            } catch { /* ignore */ }
          }
        }

        if (!skipApproval) {
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "external_send",
            title: `确认回复 GitHub ${repo} #${Math.floor(issueNumber)}`,
            detail: {
              toolName: "github_issue_comment",
              repo,
              issueNumber: Math.floor(issueNumber),
              ...(endpointId ? { endpointId } : {}),
              text: body,
            },
          });
          if (decision !== "approved") {
            throw new Error("用户已取消向 GitHub 发表评论。");
          }
        }

        return this.callbacks.onGitHubIssueComment({
          ...(endpointId ? { endpointId } : {}),
          repo,
          issueNumber: Math.floor(issueNumber),
          body,
        });
      }

      case "github_issue_create": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可创建 GitHub Issue。");
        }
        if (!this.callbacks.onGitHubIssueCreate) {
          throw new Error("当前运行时未启用 GitHub 创建 Issue 能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const title = String(args.title ?? "").trim();
        if (!repo || !title) throw new Error("请提供 repo（owner/repo）和 Issue 标题 title。");
        const body = typeof args.body === "string" ? args.body.trim() : undefined;
        const labels = Array.isArray(args.labels) ? args.labels.map(String).map((s) => s.trim()).filter(Boolean) : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;

        const decision = await this.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "external_send",
          title: `确认在 GitHub ${repo} 创建 Issue：${title.slice(0, 60)}`,
          detail: {
            toolName: "github_issue_create",
            repo,
            title,
            ...(body ? { text: body } : {}),
            ...(labels?.length ? { labels } : {}),
            ...(endpointId ? { endpointId } : {}),
          },
        });
        if (decision !== "approved") {
          throw new Error("用户已取消创建 GitHub Issue。");
        }

        return this.callbacks.onGitHubIssueCreate({
          ...(endpointId ? { endpointId } : {}),
          repo,
          title,
          ...(body ? { body } : {}),
          ...(labels?.length ? { labels } : {}),
        });
      }

      case "github_watcher_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查看 GitHub 仓库监听规则。");
        }
        return this.store.background.listGitHubWatchers(grant.agent.orgId);
      }

      case "browser_open": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const url = String(args.url ?? "").trim();
        if (!url) throw new Error("请提供要打开的网页地址（url）。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        return this.callbacks.browser.open({
          url,
          ...(tabId ? { tabId } : {}),
          ...(args.newTab === true ? { newTab: true } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_list_tabs": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        return {
          tabs: this.callbacks.browser.listTabs({
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          }),
        };
      }

      case "browser_switch_tab": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = String(args.tabId ?? "").trim();
        if (!tabId) throw new Error("请提供要切换的页签 ID（tabId）。");
        return this.callbacks.browser.switchTab({
          tabId,
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_snapshot": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const maxElements = typeof args.maxElements === "number" ? args.maxElements : undefined;
        return this.callbacks.browser.snapshot({
          ...(tabId ? { tabId } : {}),
          ...(maxElements !== undefined ? { maxElements } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_click": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
        if (!ref && !selector) throw new Error("请提供要点击元素的 ref（如 'e12'）或 selector。");
        return this.callbacks.browser.click({
          ...(tabId ? { tabId } : {}),
          ...(ref ? { ref } : {}),
          ...(selector ? { selector } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_type": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
        if (!ref && !selector) throw new Error("请提供目标输入框的 ref 或 selector。");
        const text = typeof args.text === "string" ? args.text : "";
        return this.callbacks.browser.type({
          ...(tabId ? { tabId } : {}),
          ...(ref ? { ref } : {}),
          ...(selector ? { selector } : {}),
          text,
          ...(typeof args.clear === "boolean" ? { clear: args.clear } : {}),
          ...(typeof args.submit === "boolean" ? { submit: args.submit } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_scroll": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const rawDir = String(args.direction ?? "down");
        const direction: BrowserScrollDirection = rawDir === "up" || rawDir === "top" || rawDir === "bottom" ? rawDir : "down";
        const amountPx = typeof args.amountPx === "number" ? args.amountPx : undefined;
        return this.callbacks.browser.scroll({
          ...(tabId ? { tabId } : {}),
          direction,
          ...(amountPx !== undefined ? { amountPx } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_navigate": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const rawAction = String(args.action ?? "reload");
        const action: BrowserNavigateAction = rawAction === "url" || rawAction === "back" || rawAction === "forward" ? rawAction : "reload";
        const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
        return this.callbacks.browser.navigate({
          ...(tabId ? { tabId } : {}),
          action,
          ...(url ? { url } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_diagnostics": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        return this.callbacks.browser.getDiagnostics({
          ...(tabId ? { tabId } : {}),
          includeWarnings: args.includeWarnings === true,
          limit: typeof args.limit === "number" ? args.limit : 30,
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_screenshot": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const shot = await this.callbacks.browser.screenshot({
          ...(tabId ? { tabId } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
        const saveAsArtifact = args.saveAsArtifact !== false;
        if (saveAsArtifact) {
          const rawName = typeof args.name === "string" && args.name.trim()
            ? args.name.trim()
            : `browser-screenshot-${Date.now()}.png`;
          const safeName = rawName.toLowerCase().endsWith(".png") ? rawName : `${rawName}.png`;
          const bytes = Buffer.from(shot.base64, "base64");
          const artifact = this.store.putArtifact(grant.runId, safeName, "image/png", bytes);
          this.callbacks.onMatterChanged?.(grant.channelId);
          return {
            tabId: shot.tabId,
            mimeType: shot.mimeType,
            bytes: bytes.length,
            artifact,
            previewLink: `keyline://artifact/${artifact.id}`,
          };
        }
        return {
          tabId: shot.tabId,
          mimeType: shot.mimeType,
          base64: shot.base64,
        };
      }

      case "browser_request_takeover": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const rawReason = String(args.reason ?? "manual_step");
        const reason: BrowserTakeoverReason =
          rawReason === "login" || rawReason === "captcha" || rawReason === "payment" || rawReason === "confirm_submit"
            ? rawReason
            : "manual_step";
        const summary = String(args.summary ?? "").trim();
        if (!summary) throw new Error("请提供清晰的接管说明（summary），方便用户知道需要在网页中完成什么操作。");
        return this.callbacks.browser.requestHumanTakeover({
          ...(tabId ? { tabId } : {}),
          reason,
          summary,
          channelId: grant.channelId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
          runId: grant.runId,
          agentId: grant.agentId,
          signal: this.callbacks.getRunAbortSignal?.(grant.runId),
        });
      }

      case "browser_close": {
        if (!this.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        return this.callbacks.browser.closeTab({
          ...(tabId ? { tabId } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      default:
        throw new Error(`未知 MCP 工具：${name}`);
    }
  }
}
