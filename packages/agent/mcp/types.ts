import { getDeclaredReadOnlyTools, observePluginExtensions } from "../plugins/plugin-extensions.ts";
import type { BundledQrInput } from "../connectors/plugins/bundled-onboarding.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { computeScheduleStartsAt, resolveValidTimeZone } from "../automation-draft.ts";
import {
  inferDecisionQuestionKind,
  isDecisionQuestionKind,
  isDecisionReversibility,
  normalizeStructuredDecisionOptions,
} from "../autonomy-protocol.ts";
import { CREDENTIAL_IN_MEMORY } from "../memory.ts";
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
} from "../mofli-appearance.ts";
import { normalizeOrgNameMentionsToVariable } from "../org-prompt.ts";
import { runBuiltinToolHeadless } from "../builtin-tools.ts";
import {
  buildProjectWikiTree,
  ensureProjectWikiScaffold,
  readProjectWikiFile,
  resolveProjectWikiRoot,
  searchProjectWikiDirect,
  writeProjectWikiFile,
} from "../project-wiki.ts";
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
  type MicroToolHostApiBridge,
  type MicroToolSecretStore,
} from "../micro-tool-runner.ts";
import {
  isBuiltinAdminOnlySkill,
  renderSkillTemplateVars,
  resolveEffectiveAgentSkills,
} from "../skills.ts";
import { publishVibeMicroTool } from "../vibe-tool-builder.ts";
import {
  DEFAULT_SECRETARY_AGENT_ID, MAX_UPLOAD_BYTES, boundText, errorMessage,
  type AgentMcpPolicy, type AgentProfile, type AgentProfileInput, type ApprovalActionKind, type ApprovalDecisionResult,
  type BrowserTakeoverReason, type ChannelRole,
  type ConnectorReplyMode, type ConnectorTrustScope, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type ExecutionSafetyMode, type ExternalChannelLink, type HostToolResult,
  type KtoolImportPreview, type MatterDocument, type MatterDocumentFormat, type MatterDocumentKind, type MatterDocumentStatus, type MatterWorkingLedger,
  type McpServerTransport, type PartnerCapabilityKey, type QuickActionAcceptsInput, type QuickActionKind, type QuickActionRunMode,
  type QuickActionTransform, type RelayRuntimeContext, type ReviewVerdict, type RuntimeModelCatalog,
  type RuntimeProviderRecord, type ScheduleWorkflowMode,
  type SecretInputFieldSpec, type SecretInputTarget,
  type TaskSchedule, type TaskScheduleInput, type TaskScheduleCadence, type ToolDefinition, type ToolRegistryRecord, type ToolScopeMode,
} from "../protocol.ts";
import type { AsyncCommandManager } from "../async-command-manager.ts";
import type { AsyncWakeupManager } from "../async-wakeup-manager.ts";
import type { ControlledBrowserManager } from "../browser/browser-manager.ts";
import type { BrowserNavigateAction, BrowserScrollDirection } from "../browser/types.ts";
import type { SameGroupPeerInfo } from "../connectors/connector-manager.ts";
import { platformDisplayName } from "../connectors/outbound-renderer.ts";
import type {
  ConnectorPlatform,
  ConnectorSecretPayload,
  ConnectorVerifyResult,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
} from "../connectors/types.ts";
import type { MatterContextMode, MatterRelayIntent } from "../matter-relay.ts";
import { buildSkillMarkdown, discoverLocalFilesystemSkills } from "../skills.ts";
import type { AgentStore } from "../store.ts";
import { selectBestOwnerLocally } from "../task-router.ts";
import type { PartnerCapabilityProfile } from "../partner-capabilities.ts";
import type { RuntimeQuickHealth } from "../runtime-quota.ts";
import {
  resolveForgettableMemoryScopes,
  resolveReadableMemoryScopes,
  resolveWritableMemoryScope,
} from "../unified-memory.ts";
import type {
  IndependentVerifyRequest,
  IndependentVerifyResult,
} from "../independent-verify.ts";
import type {
  PiSubagentInput,
  RunEngineSubagentCallResult,
  RunEngineSubagentInput,
  RunEngineSubagentResult,
} from "../subagent-runner.ts";
import type { AsyncSubagentJobSnapshot } from "../async-subagent-manager.ts";
import type {
  KeylinePluginImportPreview,
  KeylinePluginRecord,
} from "../plugins/types.ts";
import type { KeylinePluginImportSource } from "../plugins/plugin-registry.ts";
import type {
  InstallKpackResult,
  KpackConflictMode,
  KpackInstallPreview,
} from "../template-pack.ts";
import {
  ensureMatterSharedDir, inferMimeType, listSharedWorkspaceFiles, materializeArtifactToDir,
  resolveAgentRuntimeSkillsDir, syncAgentRuntimeSkills,
} from "../workspace-isolation.ts";

export const UNHANDLED_MCP_TOOL = Symbol("UNHANDLED_MCP_TOOL");

export type McpToolsetId =
  | "chat_tools"
  | "browser"
  | "feishu"
  | "github"
  | "automation"
  | "micro_tool_dev"
  | "partner_admin"
  | "connectors"
  | "skills_admin"
  | "project_admin"
  | "team_advanced"
  | "apple";

export interface McpHotContextHints {
  /** Only a standalone salutation, not a reply, continuation or attached request. */
  standaloneGreeting?: boolean;
  /** Focused local coding/engineering turn on an external CLI/ACP: defer non-coding Layer-1 tools into the on-demand gateway. */
  focusedCoding?: boolean;
  /** Hot-mount embedded browser tools directly in tools/list for links or active tabs. */
  browser?: boolean;
  /** Hot-mount high-frequency Feishu doc/wiki/drive tools directly in tools/list. */
  feishu?: boolean;
  /** Hot-mount high-frequency GitHub repo/issue/PR tools directly in tools/list. */
  github?: boolean;
  /** Hot-mount Project Library write tool directly in tools/list when working inside a project. */
  project?: boolean;
  /** Explicit toolsets pre-unlocked for this run (e.g. explicit $skill, post-capability-grant resume, or prior unlock). */
  unlockedToolsets?: readonly McpToolsetId[];
}

export interface McpRunGrant {
  token: string;
  runId: string;
  channelId: string;
  agentId: string;
  /** Runtime provider ID executing the current turn (for cross-engine handoff & return matching). */
  runtimeProviderId?: string;
  /** Model ID executing the current turn (for cross-engine handoff return preservation). */
  runtimeModel?: string;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  spaceKey?: string;
  role: ChannelRole;
  agent: AgentProfile;
  taskDir: string;
  inputsDir?: string;
  outputsDir?: string;
  cwd: string;
  sharedDir?: string;
  externalTrustScope?: ConnectorTrustScope;
  privateChatTaskRouting?: import("../protocol.ts").BrokerMcpGrantSnapshot["privateChatTaskRouting"];
  externalLink?: ExternalChannelLink;
  /** The host enables scoped read-only terminal inspection for local runs. */
  workspaceInspection?: boolean;
  /** The host can issue temporary-file ownership for this local run. */
  workspaceTemporaryFiles?: boolean;
  externalInboundMessageId?: string;
  externalInboundInThread?: boolean;
  externalSupportsThreads?: boolean;
  relayContext?: RelayRuntimeContext;
  sameGroupPeers?: SameGroupPeerInfo[];
  rootHumanMessageId?: string;
  /** Set by the host only for a local, owner-initiated Pi run. */
  piAttachmentIds?: readonly string[];
  /** A bound repair worktree. The host must still validate the live task before every file operation. */
  piProjectEdit?: boolean;
  /** Host-defined tool ceiling for a specialized run. An empty list permits no tools. */
  nativeToolAllowlist?: readonly string[];
  /** Host-only login identity captured when an interactive media run starts. */
  mediaAccountId?: string;
  mediaSource?: string;
  /** External turns cannot use local execution, even with owner identity. */
  piHostMode?: "local" | "automation" | "external";
  /** Nesting depth for in-process Keyline AI subagents (0 = top-level run; >0 forbids recursive subagent calls). */
  piSubagentDepth?: number;
  /** True when the current run was triggered by an automation/schedule/watcher rather than direct human interaction. */
  automated?: boolean;
  /** Effective execution safety mode for this turn (may narrow agent default, e.g. readonly review/subtask). */
  executionSafetyMode?: ExecutionSafetyMode;
  /** Skill IDs explicitly invoked by the user via `$skill` in this turn. */
  explicitSkillIds?: readonly string[];
  /** Proxy third-party external MCP servers lazily through Keyline bridge to prevent eager CLI schema bloat. */
  lazyExternalMcpProxy?: boolean;
  /** Host-only. Interactive Shell review does not grant any additional MCP or automation rights. */
  piCommandPolicy?: {
    mode: () => ExecutionSafetyMode;
    request: (permission: import("../runtime-permissions.ts").RuntimePermissionRequest,
      mode: ExecutionSafetyMode) => Promise<ApprovalDecisionResult>;
  };
  /** Opaque references granted to the current turn, never their contents. */
  workbenchReferenceIds?: ReadonlySet<string>;
  hotContext?: McpHotContextHints;
  unlockedToolsets?: Set<McpToolsetId>;
}

export interface McpBridgeCallbacks {
  readWorkbenchContext?: (grant: McpRunGrant, id: string) => unknown;
  mediaCloud?: Pick<import("../keyline-cloud.ts").KeylineCloudService, "getMediaAccountId" | "requestMedia">
    & Partial<Pick<import("../keyline-cloud.ts").KeylineCloudService, "hasMediaCapability">>;
  /** Host/test-only override for async media poll timeout (ms). Defaults to `(waitSec + 120) * 1000`. */
  mediaPollTimeoutMs?: number;
  hostCall: (method: string, args: object) => Promise<unknown>;
  /** Optional heartbeat invoked whenever a run makes an MCP request/tool call to renew inactivity timers. */
  onToolActivity?: (runId: string) => void;
  onTaskCreated: (taskId: string, channelId: string) => void;
  onStopActiveRecoveries?: (
    rootTaskId: string,
    reason: string,
    opts?: { failedTaskId?: string; excludeTaskId?: string },
  ) => number;
  onMailSent: (mailId: string, channelId: string, toAgentId?: string, autoWake?: boolean) => void;
  onMatterHandoff?: (input: {
    channelId: string;
    rootTaskId: string;
    sourceTaskId?: string;
    projectId?: string;
    transferOwnership?: boolean;
    fromAgentId: string;
    toAgentId?: string;
    fromProviderId?: string;
    toProviderId?: string;
    toModel?: string;
    toReasoningEffort?: import("../protocol.ts").ReasoningEffortLevel;
    subject: string;
    summary: string;
    nextAction?: string;
    intent: MatterRelayIntent;
    contextMode?: MatterContextMode;
    freshContext?: boolean;
    returnToAgentId?: string;
    returnToProviderId?: string;
    returnToModel?: string;
    returnToReasoningEffort?: import("../protocol.ts").ReasoningEffortLevel;
    artifactIds?: string[];
    autoWake: boolean;
  }) => unknown;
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
    summary?: string;
    options?: DecisionOption[];
    detail: Record<string, unknown>;
  }) => Promise<"approved" | "rejected">;
  /** Returns true when `requestApproval` for `runId` is backed by Keyline's unified runtime permission gate (AI review + grants + policies). */
  hasUnifiedRuntimePermissionGate?: (runId: string) => boolean;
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
  microToolHostBridge?: MicroToolHostApiBridge;
  microToolTestHostBridge?: MicroToolHostApiBridge;
  hiddenBuiltinSkills?: (grant: McpRunGrant) => ReadonlySet<string>;
  listPluginSkills?: (grant:McpRunGrant) => ReturnType<typeof import("../plugins/skill-mounts.ts").listReadableSkills>;
  listPluginAgentTools?: (scope: Pick<McpRunGrant, "agentId" | "channelId" | "taskId">) => Array<{
    /** Set by the host for scoped actions, never by a v1 tool manifest. */
    capability?: boolean;
    /** Host-only identity of this enabled, checksum-verified legacy installation. */
    legacyInstallKey?: string;
    pluginSlug: string;
    pluginName: string;
    tool: {
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      riskLevel?: "read" | "write";
    };
  }>;
  callPluginAgentTool?: (
    pluginSlug: string,
    toolName: string,
    args: Record<string, unknown>,
    context?: Record<string, unknown>,
  ) => Promise<unknown>;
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
  editTrigger?: <T extends import("../trigger-evidence.ts").TriggerRule>(kind:"watcher"|"signal_flow",id:string|undefined,save:()=>T)=>T;
  updateSchedule?: (id: string, input: TaskScheduleInput) => TaskSchedule;
  onMatterChanged?: (channelId: string) => void;
  onWorkspaceSyncDirty?: () => void;
  onMatterDocumentWritten?: (doc: MatterDocument, meta: { agentId: string; runId?: string; taskId?: string }) => void;
  onProjectWikiWritten?: (params: {
    projectId: string;
    relativePath: string;
    rootTaskId?: string;
    taskId?: string;
    runId?: string;
  }) => void;
  onCurateMatterOverview?: (params: {
    rootTaskId: string;
    sourceTaskId?: string;
    instruction?: string;
    fullHistory?: boolean;
    allowModifyUserLocked?: boolean;
  }) => Promise<MatterWorkingLedger | undefined>;
  onIndependentVerify?: (
    grant: McpRunGrant,
    input: IndependentVerifyRequest,
  ) => Promise<IndependentVerifyResult>;
  onRunEngineSubagent?: (
    grant: McpRunGrant,
    input: RunEngineSubagentInput,
    opts?: { requestSignal?: AbortSignal },
  ) => Promise<RunEngineSubagentCallResult>;
  onSubagentReview?: (grant:McpRunGrant,args:{attemptId:string;decision:string;evidence:string}) => {attemptId:string;decision:string;recorded:boolean};
  onEngineSubagentStatus?: (
    grant: McpRunGrant,
    args: { jobId?: string },
  ) => { job: AsyncSubagentJobSnapshot | null } | { jobs: AsyncSubagentJobSnapshot[] };
  onEngineSubagentCancel?: (
    grant: McpRunGrant,
    args: { jobId: string; reason?: string },
  ) => { ok: boolean; job?: AsyncSubagentJobSnapshot };
  onUsageAnalyticsSummary?: (args: {
    days?: number;
    todayOnly?: boolean;
    includeSubagentRouting?: boolean;
  }) => unknown;
  onRunPiSubagent?: (
    grant: McpRunGrant,
    input: PiSubagentInput,
  ) => Promise<RunEngineSubagentResult>;
  onSubtaskSkipped?: (taskId: string, channelId: string, reason: string) => void;
  listRunningAgentCounts: () => Record<string, number>;
  listActiveRunDetails?: (orgId?: string) => ActiveRunDetail[];
  getPartnerCapabilities?: (agents: readonly AgentProfile[]) => Record<string, PartnerCapabilityProfile>;
  listRuntimeModels?: (providerId: string, refresh?: boolean) => Promise<RuntimeModelCatalog>;
  getRuntimeQuickHealth?: (provider: RuntimeProviderRecord) => RuntimeQuickHealth;
  getRuntimeFailover?: (input: Record<string, unknown>) => unknown;
  configureRuntimeFailover?: (
    input: Record<string, unknown>,
    confirmMeteredChange: (change: { engineName: string; targets: string[]; reservePercent: number }) => Promise<void>,
  ) => Promise<unknown>;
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
  connectorCatalog?: () => readonly import("../connectors/types.ts").ConnectorPlatformMeta[];
  onConnectorQrBegin?: (params: BundledQrInput) => Promise<unknown>;
  onConnectorQrPoll?: (params: { sessionId: string; agentId: string; label?: string }) => Promise<unknown>;
  onConnectorUpsert?: (input: PartnerConnectorUpsertInput) => Promise<PartnerConnectorRecord>;
  previewConnectorTest?: (params: {
    bindingId?: string;
    endpointId?: string;
    platform?: ConnectorPlatform;
    config?: Record<string, unknown>;
    secrets?: ConnectorSecretPayload;
    externalAppId?: string;
  }) => Promise<{ target: string; summary: string; verificationKey: string }>;
  onConnectorTest?: (params: {
    verificationKey?: string;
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
  onFeishuBitableInspect?: (params: {
    agentId?: string;
    endpointId?: string;
    urlOrToken: string;
    tableId?: string;
    viewId?: string;
    sampleCount?: number;
    authMode?: "auto" | "user" | "bot";
  }) => Promise<unknown>;
  managesProvider?: (slug:string, agentId:string) => boolean;
  onLegacyPluginAction?: (name:string,args:Record<string,unknown>,scope:Record<string,unknown>) => Promise<unknown> | undefined;
  onFeishuBitableUpdateRecord?: (params: {
    agentId?: string;
    endpointId?: string;
    urlOrToken: string;
    tableId?: string;
    recordId: string;
    fields: Record<string, unknown>;
    authMode?: "auto" | "user" | "bot";
  }) => Promise<unknown>;
  onFeishuBitableCreateRecord?: (params: {
    agentId?: string;
    endpointId?: string;
    urlOrToken: string;
    tableId?: string;
    fields: Record<string, unknown>;
    authMode?: "auto" | "user" | "bot";
  }) => Promise<unknown>;
  onFeishuDocComment?: (params: {
    agentId?: string;
    endpointId?: string;
    urlOrToken: string;
    fileType?: "doc" | "docx" | "sheet" | "file" | "slides";
    content: string;
    authMode?: "auto" | "user" | "bot";
  }) => Promise<unknown>;
  onSignalFlowsChanged?: () => void;
  onSignalFlowPollNow?: (flowId: string) => Promise<unknown>;
  onSignalFlowDryRun?: (params: { flowId?: string; flow?: Record<string, unknown>; limit?: number }) => Promise<unknown>;
  requestRepositoryMaintenanceApproval?: (grant: McpRunGrant, args: Record<string, unknown>) => Promise<unknown>;
  requestRepositoryRebaselineApproval?: (grant: McpRunGrant, args: Record<string, unknown>) => Promise<unknown>;
  onStagedActionsChanged?: () => void;
  onFeishuOAuthBegin?: (params: {
    agentId?: string;
    endpointId?: string;
    scopes?: string[];
    includeDefaultDocScopes?: boolean;
  }) => Promise<unknown>;
  onFeishuOAuthPoll?: (params: { sessionId: string }) => Promise<unknown>;
  onFeishuBridgeInspect?: (params: {
    agentId: string;
    endpointId?: string;
    profileName?: string;
  }) => Promise<{
    endpointId: string;
    alreadySynced: boolean;
    configPath: string;
    profileName: string;
    appId: string;
    brand: "feishu" | "lark";
    domain: string;
    cliInstalled: boolean;
    cliPath?: string;
  } | null>;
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
  openCapabilityPage?: (grant:McpRunGrant,receiptId:string,linkId:string|undefined,url:string,previewOnly?:boolean) => Promise<{tabId:string;url:string}>;
  asyncCommands?: AsyncCommandManager;
  // Optional host ceiling. It can narrow, never extend, the actual run grant.
  allowsNativeTool?: (grant: McpRunGrant, name: string, args?: Record<string, unknown>) => boolean;
  canEditPiProject?: (taskId: string, cwd: string) => boolean;
  resolvePiMcpServer?: (agent: AgentProfile, serverId: string) => Promise<import("../protocol.ts").AgentMcpServerConfig | undefined>;
  resolveWorkspaceEnv?: (runId: string) => Record<string, string> | undefined;
  onAsyncCommandChanged?: (channelId: string) => void;
  spacePeer?: {
    hasSpacePeers: (spaceKey: string) => boolean;
    listSpaceNodes: (spaceKey: string) => import("../protocol.ts").SpacePeerNodeSummary[];
    callPeerRpc: <T = unknown>(params: {
      targetDeviceId: string;
      spaceKey: string;
      method: string;
      payload: Record<string, unknown>;
      timeoutMs?: number;
    }) => Promise<T>;
    enqueuePeerJob: (input: import("../protocol.ts").SpacePeerQueuedJobInput) => {
      job: import("../protocol.ts").SpacePeerQueuedJob;
      deduplicated: boolean;
    };
    listQueuedJobs: (spaceKey: string) => import("../protocol.ts").SpacePeerQueuedJob[];
    cancelQueuedJob: (jobId: string) => import("../protocol.ts").SpacePeerQueuedJob | undefined;
    runLocalSpaceCommand: (params: {
      spaceKey: string;
      projectId?: string;
      channelId?: string;
      agentId?: string;
      rootTaskId?: string;
      cwd: string;
      command: string;
      timeoutSec: number;
    }) => Promise<import("../protocol.ts").SpacePeerExecResult>;
  };
  asyncWakeups?: AsyncWakeupManager;
  onWakeupWatchChanged?: (channelId: string, rootTaskId?: string) => void;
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
  onListPlugins?: () => KeylinePluginRecord[];
  onInspectPlugin?: (source: KeylinePluginImportSource) => KeylinePluginImportPreview;
  onInstallPlugin?: (source: KeylinePluginImportSource) => Promise<KeylinePluginRecord>;
  onTogglePlugin?: (slug: string, enabled: boolean) => Promise<KeylinePluginRecord>;
  onUninstallPlugin?: (slug: string, opts?: { purgeData?: boolean }) => Promise<{ removed: boolean }>;
  onInspectPack?: (params: {
    archivePath?: string;
    archiveBase64?: string;
    slug?: string;
  }) => Promise<{ source: "cloud" | "file"; archivePath?: string; preview: KpackInstallPreview }>;
  onInstallPack?: (params: {
    archivePath?: string;
    archiveBase64?: string;
    slug?: string;
    conflictMode?: KpackConflictMode;
    selectedPartnerKeys?: string[];
    selectedPlaybookKeys?: string[];
    selectedToolSlugs?: string[];
    selectedSkillIds?: string[];
    selectedAutomationKeys?: string[];
    selectedPluginSlugs?: string[];
  }) => Promise<InstallKpackResult>;
  onToolsetUnlocked?: (event: {
    runId: string;
    channelId: string;
    agentId: string;
    toolset: McpToolsetId;
  }) => void;
  /** Registers an active tool grant so out-of-process legacy plugin tools can request interactive approval via `host.approval.request`. */
  registerActiveToolGrant?: (grant: McpRunGrant, ctx: McpToolContext) => () => void;
}

export interface ActiveRunDetail {
  source: "run" | "async_command" | "async_subagent";
  kind: "chat" | "task" | "schedule" | "async_command" | "async_subagent";
  runId: string;
  jobId?: string;
  agentId: string;
  agentName?: string;
  channelId: string;
  channelTitle?: string;
  taskId?: string;
  rootTaskId?: string;
  scheduleId?: string;
  projectId?: string;
  projectName?: string;
  title: string;
  phase: string;
  startedAt: number;
  elapsedMs: number;
  runtimeProviderId?: string;
  runtimeModel?: string;
  stopRequested?: boolean;
  link?: string;
}

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export function isGrantReadonly(grant: Pick<McpRunGrant, "executionSafetyMode" | "agent">): boolean {
  return grant.executionSafetyMode === "readonly" || grant.agent.executionSafetyMode === "readonly";
}

const CORE_READ_ONLY_TOOLS = new Set([
  "keyline_toolset_help",
  "keyline_toolset_read",
  "team_list_agents",
  "team_list_active_runs",
  "runtime_list_providers",
  "runtime_failover_get",
  "team_get_task",
  "team_read_mail",
  "artifact_list",
  "workbench_context_read",
  "artifact_read",
  "view_image",
  "read_document",
  "shared_workspace_list",
  "matter_doc_list",
  "matter_doc_read",
  "independent_verify",
  "memory_search",
  "memory_audit_conflicts",
  "working_routine_inspect",
  "matter_get_trace_for_distill",
  "partner_list_channel_threads",
  "partner_search_channel_history",
  "keyline_list_tools",
  "keyline_render_tool",
  "keyline_inspect_tool_package",
  "keyline_list_plugins",
  "keyline_inspect_plugin",
  "keyline_inspect_pack",
  "schedule_list",
  "watcher_list",
  "quick_action_list",
  "project_list_files",
  "project_read_file",
  "read_file",
  "glob",
  "grep",
  "update_plan",
  "workspace_read_command",
  "project_list",
  "usage_analytics_summary",
  "project_wiki_list",
  "project_wiki_read",
  "project_wiki_search",
  "space_list_linked",
  "space_read_digest",
  "space_read_wiki",
  "space_node_list",
  "space_node_read",
  "space_node_capture",
  "channel_read_digest",
  "skill_list",
  "skill_read",
  "skill_search_remote",
  "skill_check_updates",
  "mcp_server_list",
  "mcp_server_test",
  "connector_list",
  "connector_list_chats",
  "web_watcher_list",
  "signal_flow_list",
  "signal_flow_dry_run",
  "signal_flow_entities",
  "action_stage_list",
  "apple_calendar_list",
  "apple_reminders_list",
  "apple_mail_search",
  "external_group_set_reply_mode",
  "browser_list_tabs",
  "browser_snapshot",
  "browser_diagnostics",
  "async_command_status",
  "wakeup_watch_list",
]);
export const MCP_READ_ONLY_TOOLS = new Set<string>();
observePluginExtensions(() => {
  MCP_READ_ONLY_TOOLS.clear();
  for (const name of CORE_READ_ONLY_TOOLS) MCP_READ_ONLY_TOOLS.add(name);
  for (const name of getDeclaredReadOnlyTools()) MCP_READ_ONLY_TOOLS.add(name);
});


export const MCP_OPEN_WORLD_TOOLS = new Set([
  "external_group_relay",
  "keyline_run_tool",
  "browser_open",
  "browser_tabs",
  "browser_switch_tab",
  "browser_click",
  "browser_type",
  "browser_upload_file",
  "browser_scroll",
  "browser_navigate",
  "browser_request_takeover",
  "browser_close",
]);

export function annotateKeylineMcpTool(tool: McpToolDescriptor): McpToolDescriptor {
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

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_KTOOL_ARCHIVE_BYTES = 32 * 1024 * 1024;

export function isPathInside(root: string, candidate: string): boolean {
  try {
    const resolvedRoot = realpathSync(root);
    const resolvedTarget = realpathSync(candidate);
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep);
  } catch {
    return false;
  }
}

export function isExternalChannelGrant(
  grant: Pick<McpRunGrant, "channelId" | "externalLink" | "piHostMode">,
): boolean {
  return Boolean(grant.externalLink) || grant.piHostMode === "external" || grant.channelId.startsWith("ext:");
}

export function resolveGrantOrgId(
  ctx: Pick<McpToolContext, "store">,
  grant: Pick<McpRunGrant, "channelId" | "agent">,
): string | undefined {
  return grant.agent.orgId ?? ctx.store.workspace.findChannel(grant.channelId)?.orgId;
}

export function resolveTaskOrgId(
  ctx: Pick<McpToolContext, "store">,
  target: { orgId?: string; channelId?: string },
): string | undefined {
  return target.orgId ?? (target.channelId ? ctx.store.workspace.findChannel(target.channelId)?.orgId : undefined);
}

/**
 * Unified read boundary for tasks and task artifacts:
 * - Cross-space (`orgId` mismatch) is always denied.
 * - External channel grants (`ext:*`, `externalLink`, or `piHostMode === "external"`) stay strictly scoped to their own `channelId`.
 * - Local workspace grants may read tasks across channels within the same space (`orgId`), e.g. checking a schedule-triggered task from a different local channel.
 */
export function assertTaskReadableByGrant(
  ctx: Pick<McpToolContext, "store">,
  grant: Pick<McpRunGrant, "channelId" | "agent" | "externalLink" | "piHostMode">,
  task: { orgId?: string; channelId?: string },
  errorMessage: string,
): void {
  const grantOrgId = resolveGrantOrgId(ctx, grant);
  const taskOrgId = resolveTaskOrgId(ctx, task);
  if (grantOrgId && taskOrgId && grantOrgId !== taskOrgId) {
    throw new Error(errorMessage);
  }
  if (!task.channelId || task.channelId === grant.channelId) return;
  if (isExternalChannelGrant(grant)) {
    throw new Error(errorMessage);
  }
  if (grantOrgId && taskOrgId && grantOrgId === taskOrgId) return;
  throw new Error(errorMessage);
}

export function assertScheduleAccessibleByGrant(
  ctx: Pick<McpToolContext, "store">,
  grant: Pick<McpRunGrant, "channelId" | "agent" | "externalLink" | "piHostMode">,
  schedule: { orgId?: string; channelId?: string },
): void {
  const grantOrgId = resolveGrantOrgId(ctx, grant);
  const scheduleOrgId = resolveTaskOrgId(ctx, schedule);
  if (grantOrgId && scheduleOrgId && grantOrgId !== scheduleOrgId) {
    throw new Error("不能跨空间操作该定时任务。");
  }
  if (isExternalChannelGrant(grant) && schedule.channelId && schedule.channelId !== grant.channelId) {
    throw new Error("不能跨频道操作该定时任务。");
  }
}

export function resolveGrantPath(grant: McpRunGrant, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return resolve(grant.cwd, trimmed);
}

export function resolveToolPackageSource(
  grant: McpRunGrant,
  args: Record<string, unknown>,
): { kind: "directory"; sourceDir: string; displayPath: string } | { kind: "archive"; data: Buffer; displayPath?: string } {
  if (typeof args.sourceDir === "string" && args.sourceDir.trim()) {
    const resolvedDir = resolveGrantPath(grant, args.sourceDir);
    if (!existsSync(resolvedDir)) {
      throw new Error(`找不到指定的小工具文件夹：${resolvedDir}`);
    }
    return { kind: "directory", sourceDir: resolvedDir, displayPath: resolvedDir };
  }
  if (typeof args.archivePath === "string" && args.archivePath.trim()) {
    const resolvedFile = resolveGrantPath(grant, args.archivePath);
    if (!existsSync(resolvedFile)) {
      throw new Error(`找不到指定的 .ktool 插件包文件：${resolvedFile}`);
    }
    const stat = statSync(resolvedFile);
    if (!stat.isFile()) {
      throw new Error(`指定路径不是有效的插件包文件：${resolvedFile}`);
    }
    if (stat.size <= 0 || stat.size > MAX_KTOOL_ARCHIVE_BYTES) {
      throw new Error(".ktool 文件为空或超出 32 MiB 大小限制。");
    }
    return { kind: "archive", data: readFileSync(resolvedFile), displayPath: resolvedFile };
  }
  if (typeof args.archiveBase64 === "string" && args.archiveBase64.trim()) {
    const data = Buffer.from(args.archiveBase64.trim(), "base64");
    if (data.length === 0 || data.length > MAX_KTOOL_ARCHIVE_BYTES) {
      throw new Error(".ktool 包内容为空或超出 32 MiB 大小限制。");
    }
    return { kind: "archive", data };
  }
  throw new Error("请提供 sourceDir（本地插件目录）、archivePath（.ktool 文件路径）或 archiveBase64。");
}

export function requiresToolImportApproval(
  preview: KtoolImportPreview,
  existing: ToolRegistryRecord | undefined,
  agentId: string,
): boolean {
  if (preview.riskLevel === "elevated") return true;
  if ((preview.exec?.scripts?.length ?? 0) > 0 || (preview.exec?.commands?.length ?? 0) > 0) return true;
  if (preview.isUpgrade && existing && existing.authorAgentId !== agentId) return true;
  return false;
}

export function formatToolImportApprovalReason(preview: KtoolImportPreview): string {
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

export function buildToolCardSnippet(tool: Pick<ToolRegistryRecord, "id" | "slug" | "title" | "description" | "version">, actionLabel = "打开工具") {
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

export function parseTimeOfDay(raw?: string): { hour: number; minute: number } | undefined {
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

export function resolveBridgeScript(moduleUrl: string | URL = import.meta.url): string {
  const besideRunner = resolve(fileURLToPath(new URL("./mcp-stdio-bridge.mjs", moduleUrl)));
  if (existsSync(besideRunner)) return besideRunner;
  const parentDir = resolve(fileURLToPath(new URL("../mcp-stdio-bridge.mjs", moduleUrl)));
  if (existsSync(parentDir)) return parentDir;
  const bundled = resolve(process.cwd(), "src-tauri", "runtime-dist", "mcp-stdio-bridge.mjs");
  if (existsSync(bundled)) return bundled;
  const sibling = resolve(fileURLToPath(new URL("../../../runtime/mcp-stdio-bridge.mjs", moduleUrl)));
  if (existsSync(sibling)) return sibling;
  const legacySibling = resolve(fileURLToPath(new URL("../../runtime/mcp-stdio-bridge.mjs", moduleUrl)));
  if (existsSync(legacySibling)) return legacySibling;
  return besideRunner;
}

export interface McpToolContext {
  store: AgentStore;
  callbacks: McpBridgeCallbacks;
  assertActiveGrant: (grant: McpRunGrant) => void;
  skillTemplateVars: () => Record<string, string>;
  syncPartnerSkills: (partner: AgentProfile) => ReturnType<typeof syncAgentRuntimeSkills>;
  refreshRunGrantAgent: (runId: string, agent: AgentProfile) => void;
  unlockRunGrantToolsets?: (runId: string, toolsets: readonly McpToolsetId[]) => void;
  requestSignal?: AbortSignal;
}

/**
 * Tool execution error that returns a machine-readable MCP `isError: true` content payload
 * instead of collapsing into an opaque JSON-RPC error string.
 */
export class McpStructuredToolError extends Error {
  readonly payload: Record<string, unknown>;

  constructor(message: string, payload: Record<string, unknown>) {
    super(message);
    this.name = "McpStructuredToolError";
    this.payload = { ok: false, error: message, ...payload };
  }
}

/** A refused operation still has a tools/call result for the caller. */
export class McpToolDenial extends McpStructuredToolError {
  constructor(code: "policy_denied" | "user_denied", message: string) {
    super(message, { code, status: "rejected" });
    this.name = "McpToolDenial";
  }
}
