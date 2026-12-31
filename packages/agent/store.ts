import { checkDelivery, type DeliveryInput } from "./delivery-check.ts";
import { progressText } from "./run-progress.ts";
import { groupRotationReason, type GroupContextAttempt, type GroupContextState } from "./group-context.ts";
import { buildGroupContextSummary } from "./group-context-summary.ts";
import type { MatterSessionTurn } from "./group-matter-context.ts";
import { groupMatterEvidence } from "./group-matter-evidence.ts";
import { ProactiveHelp } from "./proactive-help.ts";
import { WorkHistory } from "./work-history.ts";
import { indexWorkFiles, WORK_HISTORY_TRIGGERS, WORK_HISTORY_V21 } from "./work-history-schema.ts";
import { AutomationDeliveries, AUTOMATION_DELIVERIES_V20, SCHEDULE_RUN_RESULTS_V22, type AutomationDeliveryDeps } from "./automation-deliveries.ts";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BackgroundStore, type BackgroundTaskInput, type MatterListFilter, type ScheduleInput } from "./background-store.ts";
import { SecurityAuditStore } from "./audit-store.ts";
import { AsyncWakeupStore } from "./async-wakeup-manager.ts";
import { SignalFlowStore } from "./signal-flow-store.ts";
import { StagedActionStore } from "./staged-action-store.ts";
import { ProjectWikiVersionStore } from "./project-wiki-versions.ts";
import { SubagentRoutingStore } from "./subagent-telemetry.ts";
import { WebWatcherStore } from "./web-watcher.ts";
import { BUILTIN_TOOL_SYNC_ITEMS } from "./builtin-tools.ts";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import { runLocalMigrations, type MigrationRunReport } from "./migrations/index.ts";
import { ConnectorStore } from "./connectors/connector-store.ts";
import { WorkspaceFtsIndex } from "./fts-search.ts";
import { collectProjectWikiIndexEntries, searchProjectWikiDirect } from "./project-wiki.ts";
import { SkillSyncService } from "./skill-sync.ts";
import { SkillStore } from "./skills.ts";
import { WorkspaceStore } from "./workspace-store.ts";
import { CREDENTIAL_IN_MEMORY, MemoryStore, type MemoryChange } from "./memory.ts";
import { isCurrentDeviceMemoryScope, isDeviceMemoryScope } from "./memory-scope.ts";
import { WEB_SEARCH_HISTORY_NAMES, canonicalToolName } from "./tool-names.ts";
import {
  DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID,
  MAX_ARTIFACT_READ_BYTES, MAX_UPLOAD_BYTES, boundText, hasFilteredReply, normalizeReasoningEffort,
  type AbnormalExitReason, type AbnormalExitRecoveryItem, type AbnormalExitRecoveryRecord,
  type ActiveAsyncCommandSummary, type ActiveAsyncSubagentSummary, type ActiveWakeupWatchSummary, type Artifact, type ArtifactMediaProvenance, type AutomationRuleKind, type AutomationTaskCursor, type BackgroundTask, type BackgroundTaskDetail, type ChannelSession, type Checkpoint, type ConnectorPlatform, type ConversationMessage,
  type DetachedBrokerRunState, type ExecutionSafetyMode, type ExtensionHandoff, type InboxItem, type InterruptedRunResumeBrief,
  type ReasoningEffortLevel,
  type MailboxMessage, type MatterAutomationOrigin, type MatterDocument, type MatterEngineSessionSummary, type MatterNavigation, type MatterDisposition, type MatterExecutionPlan, type MatterInteractionState, type MatterLedgerPatchInput, type MatterPhase, type MatterRunSessionMode, type MatterRunSummary, type MatterSummary, type MatterTimelineItem, type MatterWaitingMeta, type MatterWorkingLedger, type MatterXray,
  type Memory, type MessageExternalOrigin, type MessageReference, type PlannedRestartCheckpoint, type PlannedRestartReason, type Run,
  type RunStatus, type RunTrace, type RunTraceDigest, type RuntimeKind, type RunUsage, type Send, type SendReceipt, type Snapshot, type TaskKind, type TaskProject, type TaskReview, type TaskScheduleCadence,
  type ThinkingStep, type ToolExecution, type FulltextWikiHit, type PartnerCreationState,
} from "./protocol.ts";
import { buildRunTraceDigest, mergeUsage, type TraceDigestToolRow } from "./execution-trace.ts";
import {
  compactSubagentProgressPayload,
  isSubagentToolName,
  parseSubagentProgressPayload,
} from "./subagent-protocol.ts";
import {
  extractExecutionPlanFromTool,
  isExecutionPlanSemanticallyEqual,
  mergeMatterExecutionPlan,
} from "./execution-plan.ts";
import {
  boundMediaAwareToolPayload,
  compactMediaToolForPagePreview,
  isMediaToolName,
  MEDIA_TOOL_CANDIDATE_SQL_NAMES,
} from "./media-provenance.ts";
import { submissionAttachments } from "./engine-helpers.ts";
import { assertStringArray, mailFromRow, parseJson, type MailboxRow } from "./workspace-store-mappers.ts";
import { applyMatterLedgerPatch } from "./matter-ledger.ts";
import { readMatterUsage } from "./matter-usage.ts";
import { isRelayTaskRequestId, usesTemporaryMatterSession } from "./matter-relay.ts";
import { formatSecretGuidanceMarkdown } from "./approval-links.ts";
import { extractReadableSummary, stripProactiveHints } from "./text-sanitize.ts";
import { legacyPartnerCreation, partnerCreationReply, partnerCreationTimeline, projectLegacyPartnerReply } from "./partner-creation-reply.ts";
import type { WorkspaceTaskActivity } from "./plugins/types.ts";

const FILE_COMPARE_CHUNK_BYTES = 256 * 1024;
const MAX_IN_MEMORY_ARTIFACT_READ_BYTES = 64 * 1024 * 1024;
const ABNORMAL_EXIT_RECOVERY_SETTING_KEY = "abnormal_exit_recovery_v1";
const PLANNED_RESTART_CHECKPOINT_SETTING_KEY = "planned_restart_checkpoint_v1";
const PLANNED_RESTART_CHECKPOINT_TTL_MS = 30 * 60 * 1000;
const ARTIFACT_MEDIA_PROVENANCE_SETTING_KEY = "keyline_media_artifact_provenance_v1";
const MAX_MEDIA_PROVENANCE_ENTRIES = 500;
const MEDIA_TOOL_SQL_IN = MEDIA_TOOL_CANDIDATE_SQL_NAMES.map((name) => `'${name}'`).join(", ");

export interface AgentStoreOptions {
  abnormalExitReason?: AbnormalExitReason | "none";
  launchSessionId?: string;
  previousSessionId?: string;
  previousSessionStartedAt?: number;
}

function filesEqualStreaming(pathA: string, pathB: string): boolean {
  const fdA = openSync(pathA, "r");
  const fdB = openSync(pathB, "r");
  try {
    const bufA = Buffer.allocUnsafe(FILE_COMPARE_CHUNK_BYTES);
    const bufB = Buffer.allocUnsafe(FILE_COMPARE_CHUNK_BYTES);
    let offset = 0;
    for (;;) {
      const readA = readSync(fdA, bufA, 0, FILE_COMPARE_CHUNK_BYTES, offset);
      const readB = readSync(fdB, bufB, 0, FILE_COMPARE_CHUNK_BYTES, offset);
      if (readA !== readB) return false;
      if (readA === 0) return true;
      if (Buffer.compare(bufA.subarray(0, readA), bufB.subarray(0, readB)) !== 0) {
        return false;
      }
      offset += readA;
    }
  } finally {
    closeSync(fdA);
    closeSync(fdB);
  }
}

function fileEqualsBufferStreaming(pathA: string, binary: Buffer): boolean {
  const fd = openSync(pathA, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(FILE_COMPARE_CHUNK_BYTES, Math.max(1, binary.length)));
    let offset = 0;
    while (offset < binary.length) {
      const want = Math.min(buf.length, binary.length - offset);
      const read = readSync(fd, buf, 0, want, offset);
      if (read !== want) return false;
      if (Buffer.compare(buf.subarray(0, read), binary.subarray(offset, offset + read)) !== 0) {
        return false;
      }
      offset += read;
    }
    return true;
  } finally {
    closeSync(fd);
  }
}

export function makeCheckpoint(
  ids: { userId: string; assistantId: string },
  request: string,
  completedText: string,
  unresolved: string[],
  artifacts: Artifact[],
  completedTools: string[] = [],
): Checkpoint {
  const lines = request.split(/[\n。！？?!]/u).filter((part) => part.trim().length > 0);
  const likelyConstraints = lines.filter((part) =>
    /必须|只|需要|请|不要|避免|保持|\b(?:must|only|always|never|keep|required|please|avoid)\b/i.test(part));
  const exactValues = [...request.matchAll(/`[^`\n]{1,160}`|https?:\/\/[^\s<>()]+|[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?%?/g)]
    .map(([value]) => value);
  return {
    range: { start: ids.userId, end: ids.assistantId },
    constraints: [...new Set([...lines.slice(0, 2), ...likelyConstraints])].slice(0, 5)
      .map((line) => boundText(line.trim(), 256)),
    exactValues: [...new Set(exactValues)].slice(0, 14).map((value) => boundText(value, 164)),
    completed: [boundText(completedText.trim(), 512), ...completedTools.slice(-8)].filter(Boolean),
    unresolved: unresolved.slice(0, 4).map((text) => boundText(text, 240)),
    refs: [...new Set(artifacts.map(({ id }) => id))].slice(-16),
  };
}

interface ArtifactRecord extends Artifact {
  runId: string | null;
}

interface ArchivedTurn {
  runId: string;
  userMessageId?: string;
  replyMessageId?: string;
  createdAt: number;
  status: RunStatus;
  request: string;
  reply?: string;
  refs: Artifact[];
}

export interface HistorySearchOptions {
  query?: string;
  scope?: "archive" | "current" | "all";
  role?: "user" | "assistant" | "both";
  order?: "oldest" | "newest";
  since?: number;
  until?: number;
  limit?: number;
  cursor?: string;
  continuePrevious?: boolean;
  /** Internal follow-up verification of the last page after all matches were visited. */
  recheckExhausted?: boolean;
}

interface HistoryBrowseState extends HistorySearchOptions {
  sourceRunId?: string;
  ceiling?: number;
  pageCursor?: string;
  totalMatches?: number;
}

interface HistoryPage {
  turns: ArchivedTurn[];
  totalMatches?: number;
  hasMore: boolean;
  nextCursor?: string;
  continuation?: "missing" | "exhausted" | "resumed" | "rechecked";
}

export interface ContextSummary {
  text: string;
  coveredRuns: string[];
  sourceRuns: string[];
}

export interface HistoricalRun extends Omit<Run, "tools" | "artifacts" | "thinking" | "phase" | "draftText"> {
  userId: string;
  assistantId: string;
  userText: string;
  assistantText: string | null;
  checkpoint: Checkpoint | null;
  inputRefs: Artifact[];
  refs: Artifact[];
  memoryScopes: string[];
}

function unpack<T>(value: string): T {
  return JSON.parse(value) as T;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INLINE_SEARCH_OUTPUT_BYTES = 6_144;
const CONVERSATION_PAGE_SIZE = 24;
const REMOTE_CONVERSATION_PAGE_SIZE = 8;
const NAVIGATION_PREVIEW_CHARS = 240;

type MessageRow = Omit<ConversationMessage, "attachments" | "replyTo" | "channelId" | "senderType" | "senderAgentId" | "mentions" | "externalOrigin"> & {
  attachments: string;
  replyTo: string | null;
  channelId: string | null;
  senderType: "user" | "agent" | "system" | null;
  senderAgentId: string | null;
  mentions: string | null;
  externalOrigin: string | null;
};

const messageColumns = `m.id, m.run_id AS runId, m.role, m.text, m.attachments, m.created_at AS createdAt, m.reply_to AS replyTo,
  m.channel_id AS channelId, m.sender_type AS senderType, m.sender_agent_id AS senderAgentId, m.mentions_json AS mentions, m.external_origin_json AS externalOrigin`;

const REINJECTABLE_RUN = `r.reinject = 1 AND r.rewound_at IS NULL AND r.status != 'running' AND NOT EXISTS (
  SELECT 1 FROM run_memory_versions rv LEFT JOIN memory_versions mv ON mv.version = rv.version
  WHERE rv.run_id = r.id AND (mv.version IS NULL OR mv.corrected = 1 OR mv.valid_until <= ?)
)`;
const MAIN_DISPLAY_RUN = "r.background_only = 0 AND r.topic_id IS NULL AND r.rewound_at IS NULL";
const LEGACY_MODEL_STATUS = new Set([
  "整理了本轮的回答。",
  "本轮未生成答复正文。",
  "本轮分析已停止。",
  "本轮分析未完成。",
]);

type RunRow = Omit<Run,
  "tools" | "artifacts" | "error" | "restartAfter" | "backgroundTaskId" | "taskId" | "topicId" |
  "channelId" | "agentId" | "runtimeKind" | "externalSessionId" | "workspacePath" | "parentRunId"
> & {
  error: string | null;
  restartAfter: number | null;
  backgroundTaskId: string | null;
  taskId: string | null;
  topicId: string | null;
  channelId: string | null;
  agentId: string | null;
  runtimeKind: RuntimeKind | null;
  externalSessionId: string | null;
  workspacePath: string | null;
  parentRunId: string | null;
};

const runFields = `r.id, r.status, r.error, r.created_at AS createdAt, r.updated_at AS updatedAt,
  r.background_task_id AS backgroundTaskId, COALESCE(r.foreground_task_id, r.background_task_id) AS taskId,
  r.topic_id AS topicId, r.channel_id AS channelId, r.agent_id AS agentId, r.runtime_kind AS runtimeKind,
  r.external_session_id AS externalSessionId, r.workspace_path AS workspacePath, r.parent_run_id AS parentRunId`;
const runColumns = `${runFields}, marker.created_at AS restartAfter`;

interface TaskRun {
  id: string;
  userId: string;
  backgroundTaskId: string | null;
  foregroundTaskId: string | null;
  topicId: string | null;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  error: string | null;
  text: string;
  attachments: string;
}

interface ComparisonMessage {
  role: ConversationMessage["role"];
  text: string;
  link: string;
  createdAt: number;
}

export interface TaskComparisonRecord {
  id: string;
  title: string;
  link: string;
  status: BackgroundTask["status"];
  updatedAt: number;
  finishedAt?: number;
  error?: string;
  objective?: string;
  source?: ComparisonMessage;
  latestRequest?: ComparisonMessage;
  discussion?: { request?: ComparisonMessage; reply?: ComparisonMessage };
  progress?: { operation: string; status: ToolExecution["status"] };
  result?: { text?: string; link: string; artifactCount?: number; artifacts?: Artifact[] };
}

interface ActivityEvent {
  seq: number;
  kind: "started" | "session_mode" | "runtime_failover" | "run_usage" | "model_request" | "model_finished" | "thinking_finished" | "tool_started" | "tool_finished";
  createdAt: number;
  payload: string;
}

function runActivityKinds(deferTrace: boolean) {
  return deferTrace
    ? "'started', 'session_mode', 'runtime_failover', 'run_usage'"
    : "'started', 'session_mode', 'runtime_failover', 'run_usage', 'model_request', 'model_finished', 'thinking_finished', 'answer_finished', 'tool_started', 'tool_finished'";
}

function parseActivitySessionMode(value: unknown): MatterRunSessionMode | undefined {
  return value === "clean" || value === "resumed" || value === "fresh" ? value : undefined;
}

function parseActivityReasoningEffort(data: Record<string, unknown>): ReasoningEffortLevel | undefined {
  const direct = normalizeReasoningEffort(data.reasoningEffort);
  if (direct) return direct;
  const legacyRouting = data.routing && typeof data.routing === "object" && !Array.isArray(data.routing)
    ? data.routing as Record<string, unknown>
    : undefined;
  return normalizeReasoningEffort(legacyRouting?.reasoningEffort);
}

function timeline(events: ActivityEvent[]) {
  const thinking = new Map<number, ThinkingStep>();
  const toolTiming = new Map<string, Pick<ToolExecution, "order" | "startedAt" | "finishedAt">>();
  let runtimeProviderId: string | undefined;
  let runtimeModel: string | undefined;
  let reasoningEffort: ReasoningEffortLevel | undefined;
  let sessionMode: MatterRunSessionMode | undefined;
  let usage: RunUsage | undefined;
  const resetProviderModel = (nextProvider: string | undefined) => {
    if (nextProvider && runtimeProviderId && nextProvider !== runtimeProviderId) {
      runtimeModel = undefined;
      reasoningEffort = undefined;
      if (usage?.model) {
        const { model: _staleModel, ...rest } = usage;
        usage = Object.keys(rest).length > 0 ? rest : undefined;
      }
    }
    if (nextProvider) {
      runtimeProviderId = nextProvider;
    }
  };
  for (const { seq, kind, createdAt, payload } of events) {
    let data: Record<string, unknown> | null;
    try {
      data = unpack(payload);
    } catch {
      continue;
    }
    if (!data || typeof data !== "object") continue;
    if (kind === "started") {
      const nextProvider = typeof data.provider === "string" && data.provider.trim()
        ? data.provider.trim()
        : undefined;
      resetProviderModel(nextProvider);
      if (typeof data.model === "string" && data.model.trim()) {
        runtimeModel = data.model.trim();
      }
      const nextEffort = parseActivityReasoningEffort(data);
      if (nextEffort) {
        reasoningEffort = nextEffort;
      }
      const nextSessionMode = parseActivitySessionMode(data.sessionMode);
      if (nextSessionMode) {
        sessionMode = nextSessionMode;
      }
      continue;
    }
    if (kind === "session_mode") {
      const nextSessionMode = parseActivitySessionMode(data.sessionMode);
      if (nextSessionMode) {
        sessionMode = nextSessionMode;
      }
      continue;
    }
    if (kind === "runtime_failover") {
      const nextProvider = typeof data.toProviderId === "string" && data.toProviderId.trim()
        ? data.toProviderId.trim()
        : undefined;
      resetProviderModel(nextProvider);
      if (typeof data.toModel === "string" && data.toModel.trim()) {
        runtimeModel = data.toModel.trim();
      }
      continue;
    }
    if (kind === "run_usage") {
      usage = mergeUsage(usage, data as RunUsage);
      if (typeof data.model === "string" && data.model.trim()) {
        runtimeModel = data.model.trim();
      }
      continue;
    }
    if (kind === "model_request" || kind === "model_finished" || kind === "thinking_finished") {
      const { ordinal, detail } = data;
      if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 1) continue;
      const step = thinking.get(ordinal);
      if (kind === "model_request") {
        if (!step) thinking.set(ordinal, { id: ordinal, startedAt: createdAt, order: seq });
      } else if (kind === "model_finished" || (typeof detail === "string" && LEGACY_MODEL_STATUS.has(detail))) {
        // Model requests still contribute to diagnostics. Replies and outcomes have their own UI.
        thinking.delete(ordinal);
      } else if (step && step.finishedAt === undefined) {
        step.finishedAt = createdAt;
        if (typeof detail === "string" && detail) step.detail = detail;
      } else if (!step && typeof detail === "string" && detail.trim()) {
        // External CLI / ACP adapters can emit reasoning steps directly without a prior model_request.
        thinking.set(ordinal, { id: ordinal, startedAt: createdAt, finishedAt: createdAt, order: seq, detail: detail.trim() });
      }
    } else if (typeof data.id === "string") {
      const timing = toolTiming.get(data.id) ?? { order: seq };
      if (kind === "tool_started") timing.startedAt ??= createdAt;
      else timing.finishedAt = createdAt;
      toolTiming.set(data.id, timing);
    }
  }
  return { thinking: [...thinking.values()], toolTiming, runtimeProviderId, runtimeModel, reasoningEffort, sessionMode, usage };
}

export class AgentStore {
  createAutomationDeliveries(deps: AutomationDeliveryDeps) {
    return new AutomationDeliveries(this.db, this, deps);
  }

  private readonly db: DatabaseSync;
  readonly dataDir: string;
  private readonly blobs: string;
  readonly background: BackgroundStore;
  readonly connectors: ConnectorStore;
  readonly memory: MemoryStore;
  readonly skills: SkillStore;
  readonly skillSync: SkillSyncService;
  readonly workspace: WorkspaceStore;
  readonly fts: WorkspaceFtsIndex;
  readonly audit: SecurityAuditStore;
  readonly webWatchers: WebWatcherStore;
  readonly asyncWakeups: AsyncWakeupStore;
  readonly signalFlows: SignalFlowStore;
  readonly stagedActions: StagedActionStore;
  readonly wikiVersions: ProjectWikiVersionStore;
  readonly proactive: ProactiveHelp;
  readonly workHistory: WorkHistory;
  readonly subagentRouting: SubagentRoutingStore;
  readonly migrationReport: MigrationRunReport;
  private readonly completedRunCache = new Map<string, { sig: string; run: Run; messages: ConversationMessage[] }>();
  private readonly completedMatterRunCache = new Map<string, {
    sig: string;
    tools: ToolExecution[];
    mediaTools?: ToolExecution[];
    cliLogCount: number;
    traceCount?: number;
    traceStepTimes?: number[];
    traceDigest?: RunTraceDigest;
    thinking: ThinkingStep[];
    runtimeProviderId?: string;
    runtimeModel?: string;
    reasoningEffort?: ReasoningEffortLevel;
    sessionMode?: MatterRunSessionMode;
    usage?: RunUsage;
  }>();
  private readonly matterUsageCache = new Map<string, { sig: string; usage: ReturnType<typeof readMatterUsage> }>();
  private activeAsyncCommandsResolver?: (rootTaskId: string) => ActiveAsyncCommandSummary[];
  private activeAsyncSubagentsResolver?: (rootTaskId: string) => ActiveAsyncSubagentSummary[];
  private activeWakeupWatchesResolver?: (rootTaskId: string) => ActiveWakeupWatchSummary[];

  setActiveAsyncCommandsResolver(resolver: (rootTaskId: string) => ActiveAsyncCommandSummary[]) {
    this.activeAsyncCommandsResolver = resolver;
  }

  setActiveAsyncSubagentsResolver(resolver: (rootTaskId: string) => ActiveAsyncSubagentSummary[]) {
    this.activeAsyncSubagentsResolver = resolver;
  }

  setActiveWakeupWatchesResolver(resolver: (rootTaskId: string) => ActiveWakeupWatchSummary[]) {
    this.activeWakeupWatchesResolver = resolver;
  }

  private invalidateRunCache(runId?: string) {
    this.matterUsageCache.clear();
    if (!runId) {
      this.completedRunCache.clear();
      this.completedMatterRunCache.clear();
      return;
    }
    this.completedRunCache.delete(`${runId}|0|full`);
    this.completedRunCache.delete(`${runId}|1|full`);
    this.completedRunCache.delete(`${runId}|0|page`);
    this.completedRunCache.delete(`${runId}|1|page`);
    this.completedMatterRunCache.delete(`${runId}|full`);
    this.completedMatterRunCache.delete(`${runId}|page`);
  }

  constructor(directory: string, options: AgentStoreOptions = {}) {
    this.dataDir = directory;
    this.blobs = join(directory, "artifacts");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(this.blobs, { recursive: true, mode: 0o700 });
    const dbPath = join(directory, "agent.sqlite");
    this.db = new DatabaseSync(dbPath);
    this.db.function("history_safe", { deterministic: true }, (text) => Number(!CREDENTIAL_IN_MEMORY.test(String(text ?? ""))));
    this.memory = new MemoryStore(this.db);
    this.skills = new SkillStore(this.db, join(directory, "skills"));
    this.skillSync = new SkillSyncService(this.skills, join(directory, "skill-sources"));
    this.background = new BackgroundStore(this.db);
    this.workspace = new WorkspaceStore(this.db, directory);
    this.connectors = new ConnectorStore(this.db);
    this.fts = new WorkspaceFtsIndex(this.db);
    this.audit = new SecurityAuditStore(this.db);
    this.webWatchers = new WebWatcherStore(this.db);
    this.asyncWakeups = new AsyncWakeupStore(this.db);
    this.signalFlows = new SignalFlowStore(this.db);
    this.stagedActions = new StagedActionStore(this.db);
    this.proactive = new ProactiveHelp(this.db, this);
    this.workHistory = new WorkHistory(this.db, this, (operation) => this.transaction(operation));
    this.wikiVersions = new ProjectWikiVersionStore(this.db);
    this.subagentRouting = new SubagentRoutingStore(this.db);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -64000;
      PRAGMA mmap_size = 268435456;
      PRAGMA wal_autocheckpoint = 2000;
    `);
    try {
      this.migrationReport = runLocalMigrations({
        db: this.db,
        dbPath,
        dataDir: directory,
        currentAppVersion: KEYLINE_APP_VERSION,
        ensureLatestBaseSchema: (options) => this.ensureLatestBaseSchema(options),
        stores: {
          workspace: this.workspace,
          memory: this.memory,
          skills: this.skills,
          wikiVersions: this.wikiVersions,
        },
      });
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Ignore close error on startup failure
      }
      throw error;
    }
    this.transaction(() => {
      // Idempotent runtime catalog sync (not schema migrations): keeps built-in 0-Token A2UI tools,
      // unified quick actions, and built-in read-only skills in sync on every boot.
      const now = Date.now();
      this.workspace.syncBuiltinTools(BUILTIN_TOOL_SYNC_ITEMS, now, true);
      this.workspace.seedQuickActions(now);
      this.skills.syncBuiltinSkills();
    });
    this.recover(options);
    this.cleanupStaleStagedUploads();
  }

  private ensureLatestBaseSchema(options?: { preMigration?: boolean }): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        reinject INTEGER NOT NULL DEFAULT 1, background_task_id TEXT, background_only INTEGER NOT NULL DEFAULT 0,
        foreground_task_id TEXT, topic_id TEXT REFERENCES background_tasks(id),
        channel_id TEXT REFERENCES channels(id), agent_id TEXT REFERENCES agents(id),
        runtime_kind TEXT, external_session_id TEXT, workspace_path TEXT,
        parent_run_id TEXT REFERENCES runs(id), rewound_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL,
        text TEXT NOT NULL, attachments TEXT NOT NULL, created_at INTEGER NOT NULL, reply_to TEXT,
        channel_id TEXT REFERENCES channels(id), sender_type TEXT NOT NULL DEFAULT 'user',
        sender_agent_id TEXT REFERENCES agents(id), mentions_json TEXT NOT NULL DEFAULT '[]',
        external_origin_json TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS conversation_restarts (
        after_run_id TEXT PRIMARY KEY REFERENCES runs(id), created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id), name TEXT NOT NULL,
        mime_type TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, org_id TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS search_result_archives (
        run_id TEXT NOT NULL REFERENCES runs(id), tool_call_id TEXT NOT NULL,
        artifact_id TEXT NOT NULL UNIQUE REFERENCES artifacts(id), PRIMARY KEY (run_id, tool_call_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tool_executions (
        run_id TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, name TEXT NOT NULL, label TEXT,
        status TEXT NOT NULL, error TEXT, input TEXT, output TEXT, PRIMARY KEY (run_id, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL,
        created_at INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS checkpoints (
        seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL,
        created_at INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS run_memory (
        run_id TEXT NOT NULL REFERENCES runs(id), scope TEXT NOT NULL, key TEXT NOT NULL,
        PRIMARY KEY (run_id, scope, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS run_memory_versions (
        run_id TEXT NOT NULL REFERENCES runs(id), version INTEGER NOT NULL,
        PRIMARY KEY (run_id, version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_entity_unknown_fields (
        entity_type TEXT NOT NULL,
        logical_key TEXT NOT NULL,
        extra_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (entity_type, logical_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS run_memory_versions_lookup ON run_memory_versions(version);
      CREATE INDEX IF NOT EXISTS runs_created_idx ON runs(created_at);
      CREATE INDEX IF NOT EXISTS runs_background_task_idx ON runs(background_task_id);
      CREATE INDEX IF NOT EXISTS runs_foreground_task_idx ON runs(foreground_task_id);
      CREATE INDEX IF NOT EXISTS runs_topic_idx ON runs(topic_id);
      CREATE INDEX IF NOT EXISTS runs_channel_idx ON runs(channel_id, created_at);
      CREATE INDEX IF NOT EXISTS runs_channel_main_idx ON runs(channel_id, background_only, topic_id, rewound_at);
      CREATE INDEX IF NOT EXISTS runs_agent_idx ON runs(agent_id, status);
      CREATE INDEX IF NOT EXISTS messages_run_idx ON messages(run_id);
      CREATE INDEX IF NOT EXISTS messages_channel_idx ON messages(channel_id, created_at);
      CREATE INDEX IF NOT EXISTS artifacts_run_idx ON artifacts(run_id);
      CREATE INDEX IF NOT EXISTS artifacts_org_idx ON artifacts(org_id);
      CREATE INDEX IF NOT EXISTS events_run_idx ON events(run_id, seq);
      CREATE INDEX IF NOT EXISTS events_run_kind_seq_idx ON events(run_id, kind, seq);
      CREATE INDEX IF NOT EXISTS checkpoints_run_idx ON checkpoints(run_id, kind, seq);
      CREATE INDEX IF NOT EXISTS run_memory_lookup_idx ON run_memory(scope, key);
    `);
    this.memory.initialize();
    this.skills.initialize();
    this.background.initialize({ deferPostV11Indexes: options?.preMigration });
    this.db.exec(AUTOMATION_DELIVERIES_V20);
    this.db.exec(SCHEDULE_RUN_RESULTS_V22);
    this.workspace.initialize({ deferPostV11Indexes: options?.preMigration });
    this.connectors.initialize();
    this.fts.initialize();
    this.audit.initialize();
    this.webWatchers.initialize();
    this.asyncWakeups.initialize();
    this.signalFlows.initialize();
    this.stagedActions.initialize();
    this.wikiVersions.initialize();
    this.subagentRouting.initialize();
    this.db.exec(WORK_HISTORY_V21);
    this.db.exec(WORK_HISTORY_TRIGGERS);
  }

  private cleanupStaleStagedUploads(maxAgeMs = 60 * 60 * 1000) {
    const dir = join(this.dataDir, "staged-uploads");
    if (!existsSync(dir)) return;
    const cutoff = Date.now() - maxAgeMs;
    try {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        try {
          const st = statSync(full);
          if (st.isFile() && st.mtimeMs < cutoff) {
            rmSync(full, { force: true });
          }
        } catch { /* ignore individual entry errors */ }
      }
    } catch { /* ignore cleanup failure */ }
  }

  /**
   * Keyline-managed internal software state root for an organization
   * (`<dataDir>/runtime-state/orgs/<folder>`). Holds artifacts, run configs/tokens,
   * and per-agent software state; never exposed as an agent cwd.
   */
  orgStateRoot(orgId?: string | null): string {
    const clean = typeof orgId === "string" ? orgId.trim() : "";
    if (!clean) return this.dataDir;
    const org = this.workspace.findOrganization(clean);
    if (!org || org.archived) return this.dataDir;
    return this.workspace.ensureOrgStateDir(org) ?? this.dataDir;
  }

  /**
   * Clean agent-operable workspace root for an organization
   * (`<dataDir>/workspaces/<folder>` by default, or a user-bound external directory).
   * Holds shared docs/files, persistent per-agent workstations, and Matter workspaces.
   */
  orgWorkspaceRoot(orgId?: string | null): string {
    const clean = typeof orgId === "string" ? orgId.trim() : "";
    if (!clean) return this.dataDir;
    const org = this.workspace.findOrganization(clean);
    if (!org || org.archived) return this.dataDir;
    return this.workspace.ensureOrgWorkspaceDir(org) ?? this.dataDir;
  }

  /** @deprecated Prefer explicit `orgStateRoot` or `orgWorkspaceRoot`. */
  orgDataRoot(orgId?: string | null): string {
    return this.orgWorkspaceRoot(orgId);
  }

  private resolveOrgIdForRun(runId: string | null): string | null {
    if (!runId) return null;
    const row = this.db.prepare(`
      SELECT COALESCE(c.org_id, a.org_id, t.org_id) AS orgId
      FROM runs r
      LEFT JOIN channels c ON c.id = r.channel_id
      LEFT JOIN agents a ON a.id = r.agent_id
      LEFT JOIN background_tasks t ON t.id = COALESCE(r.background_task_id, r.foreground_task_id, r.topic_id)
      WHERE r.id = ?
    `).get(runId) as { orgId?: string | null } | undefined;
    return typeof row?.orgId === "string" && row.orgId.trim() ? row.orgId.trim() : null;
  }

  private artifactBlobPath(artifactId: string, orgId?: string | null): string {
    if (orgId) {
      const orgState = this.orgStateRoot(orgId);
      if (orgState !== this.dataDir) {
        return join(orgState, "artifacts", artifactId);
      }
    }
    return join(this.blobs, artifactId);
  }

  /** Keep related local edits and their history in a single synchronous commit. */
  runAtomic<T>(work: () => T): T {
    return this.transaction(() => {
      const value = work();
      if (value instanceof Promise) throw new Error("Local commits must be synchronous");
      return value;
    });
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private recover(options: AgentStoreOptions = {}) {
    const activePlannedCheckpoint = this.getPendingPlannedRestartCheckpoint();
    const isPlannedRestart = Boolean(activePlannedCheckpoint);
    const protectedBrokerRunIds = new Set<string>(
      (activePlannedCheckpoint?.detachedBrokerRuns ?? []).map((r) => r.runId),
    );
    const protectedBrokerTaskIds = new Set<string>(
      (activePlannedCheckpoint?.detachedBrokerRuns ?? [])
        .map((r) => r.backgroundTaskId)
        .filter((id): id is string => Boolean(id)),
    );
    this.subagentRouting.work.recover(protectedBrokerRunIds);
    const interruptedMessage = isPlannedRestart
      ? "Keyline 正在平滑更新重启，即将自动续跑。已有进展已保留。"
      : "上次运行因进程退出而中断。已有内容已保留。";
    const interruptedMatterSummary = isPlannedRestart
      ? "正在平滑更新至新版本，即将自动续跑"
      : "应用关闭或重启导致任务中断，已有进展已保留，可继续运行";
    const interruptedSubtaskSummary = isPlannedRestart
      ? "正在平滑更新至新版本，即将自动续跑"
      : "应用关闭或重启导致步骤中断，已有进展已保留，可继续运行";

    const running = this.db.prepare(`
      SELECT r.id, r.channel_id AS channelId, r.agent_id AS agentId,
             r.background_task_id AS backgroundTaskId, r.background_only AS backgroundOnly,
             r.topic_id AS topicId, u.id AS userId, r.assistant_id AS assistantId,
             u.text, u.attachments, a.text AS assistantText
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      WHERE r.status = 'running'
      ORDER BY r.rowid ASC
    `).all() as unknown as {
      id: string;
      channelId: string | null;
      agentId: string | null;
      backgroundTaskId: string | null;
      backgroundOnly: number;
      topicId: string | null;
      userId: string;
      assistantId: string;
      text: string;
      attachments: string;
      assistantText: string | null;
    }[];
    const recoveredRuns: {
      runId: string;
      channelId: string;
      agentId: string | null;
      backgroundTaskId: string | null;
      backgroundOnly: boolean;
      topicId: string | null;
      userText: string;
      interruptedAt: number;
    }[] = [];
    for (const interrupted of running) {
      if (protectedBrokerRunIds.has(interrupted.id)) continue;
      this.transaction(() => {
        const { id, text, attachments, assistantText } = interrupted;
        const message = interruptedMessage;
        const at = Date.now();
        const run = this.db.prepare(`UPDATE runs SET status = 'interrupted', error = ?, updated_at = ?
          WHERE id = ? AND status = 'running' RETURNING background_task_id, topic_id`).get(message, at, id);
        if (!run) return;
        recoveredRuns.push({
          runId: id,
          channelId: interrupted.channelId ?? DEFAULT_CHANNEL_ID,
          agentId: interrupted.agentId ?? null,
          backgroundTaskId: run.background_task_id ? String(run.background_task_id) : null,
          backgroundOnly: interrupted.backgroundOnly === 1,
          topicId: run.topic_id ? String(run.topic_id) : null,
          userText: text,
          interruptedAt: at,
        });
        this.reconcileRunningSubagentRowsForRun(id, at);
        this.db.prepare("UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND status = 'running'")
          .run("执行结果未知。", id);
        const tools = this.db.prepare("SELECT name, status, error FROM tool_executions WHERE run_id = ? ORDER BY rowid")
          .all(id) as unknown as { name: string; status: string; error: string | null }[];
        const unresolved = [message, ...tools.flatMap(({ name, error }) => error ? [`${name}: ${error}`] : [])];
        const artifacts = [...unpack<Artifact[]>(attachments), ...this.runArtifacts(id)];
        this.checkpoint(id, "run", makeCheckpoint(interrupted, text, assistantText ?? "", unresolved, artifacts,
          tools.map(({ name, status }) => `${name}: ${status}`)));
        this.event(id, "interrupted", { error: message });
        this.background.finishRun(id, "interrupted", at, message);
        if (run.background_task_id) {
          const bgTask = this.background.findTask(String(run.background_task_id));
          if (bgTask) {
            if (bgTask.taskKind === "matter") {
              this.background.updateMatterMeta(bgTask.id, {
                matterPhase: "interrupted",
                disposition: "needs_action",
                lastDeliveredAt: at,
                waitingMeta: null,
                bossSummary: interruptedMatterSummary,
              }, at);
            } else if (bgTask.rootTaskId) {
              const root = this.background.findTask(bgTask.rootTaskId);
              const activeSiblings = this.db.prepare(`SELECT 1 FROM background_tasks
                WHERE root_task_id = ? AND id != ? AND status IN ('queued', 'running') LIMIT 1`)
                .get(bgTask.rootTaskId, bgTask.id);
              if (root && root.matterPhase !== "completed" && root.matterPhase !== "cancelled" && !activeSiblings) {
                this.background.updateMatterMeta(root.id, {
                  matterPhase: "interrupted",
                  disposition: "needs_action",
                  lastDeliveredAt: at,
                  waitingMeta: null,
                  bossSummary: interruptedSubtaskSummary,
                }, at);
              }
            }
          }
        }
        // Note: background `scheduleMemoryJobs()` is disabled, so avoid leaking rows into `memory_jobs`.
      });
    }
    const orphanRunningTasks = this.db.prepare(`
      SELECT id, run_id AS runId
      FROM background_tasks
      WHERE status = 'running' AND mode IS NULL
      ORDER BY rowid ASC
    `).all() as unknown as { id: string; runId: string | null }[];
    const recoveredOrphanTasks: { taskId: string; runId: string | null; interruptedAt: number }[] = [];
    for (const orphan of orphanRunningTasks) {
      if (protectedBrokerTaskIds.has(orphan.id)) continue;
      if (orphan.runId && protectedBrokerRunIds.has(orphan.runId)) continue;
      this.transaction(() => {
        const at = Date.now();
        const message = interruptedMessage;
        const updated = this.db.prepare(`UPDATE background_tasks
          SET status = 'interrupted', error = ?, finished_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running'`).run(message, at, at, orphan.id);
        if (updated.changes !== 1) return;
        recoveredOrphanTasks.push({ taskId: orphan.id, runId: orphan.runId, interruptedAt: at });
        const bgTask = this.background.findTask(orphan.id);
        if (!bgTask) return;
        if (bgTask.taskKind === "matter") {
          this.background.updateMatterMeta(bgTask.id, {
            matterPhase: "interrupted",
            disposition: "needs_action",
            lastDeliveredAt: at,
            waitingMeta: null,
            bossSummary: interruptedMatterSummary,
          }, at);
        } else if (bgTask.rootTaskId) {
          const root = this.background.findTask(bgTask.rootTaskId);
          const activeSiblings = this.db.prepare(`SELECT 1 FROM background_tasks
            WHERE root_task_id = ? AND id != ? AND status IN ('queued', 'running') LIMIT 1`)
            .get(bgTask.rootTaskId, bgTask.id);
          if (root && root.matterPhase !== "completed" && root.matterPhase !== "cancelled" && !activeSiblings) {
            this.background.updateMatterMeta(root.id, {
              matterPhase: "interrupted",
              disposition: "needs_action",
              lastDeliveredAt: at,
              waitingMeta: null,
              bossSummary: interruptedSubtaskSummary,
            }, at);
          }
        }
      });
    }
    this.reconcileOrphanRunningToolExecutions(protectedBrokerRunIds);
    this.reconcileStaleActiveMatters();
    this.backfillMatterDispositions();
    if (activePlannedCheckpoint) {
      const reconciledItems = this.buildAbnormalExitRecoveryItems(recoveredRuns, recoveredOrphanTasks);
      const merged = this.mergeRecoveryItems(activePlannedCheckpoint.items, reconciledItems);
      this.savePlannedRestartCheckpoint({
        ...activePlannedCheckpoint,
        items: merged,
      });
      this.workspace.deleteWorkspaceSetting(ABNORMAL_EXIT_RECOVERY_SETTING_KEY);
    } else if (options.abnormalExitReason === "app_crash" || options.abnormalExitReason === "worker_crash") {
      const items = this.buildAbnormalExitRecoveryItems(recoveredRuns, recoveredOrphanTasks);
      if (items.length > 0) {
        this.savePendingAbnormalExitRecovery({
          recoveryId: randomUUID(),
          reason: options.abnormalExitReason,
          detectedAt: Date.now(),
          ...(options.launchSessionId ? { launchSessionId: options.launchSessionId } : {}),
          ...(options.previousSessionId ? { previousSessionId: options.previousSessionId } : {}),
          ...(options.previousSessionStartedAt ? { previousSessionStartedAt: options.previousSessionStartedAt } : {}),
          items,
        });
      }
    } else if (options.launchSessionId) {
      const existing = this.workspace.getWorkspaceSettingJson<AbnormalExitRecoveryRecord>(
        ABNORMAL_EXIT_RECOVERY_SETTING_KEY,
      );
      if (existing && existing.launchSessionId !== options.launchSessionId) {
        this.workspace.deleteWorkspaceSetting(ABNORMAL_EXIT_RECOVERY_SETTING_KEY);
      }
    }
    const exists = this.db.prepare("SELECT 1 FROM artifacts WHERE id = ?");
    const sweepBlobDir = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const file of readdirSync(dir)) {
        if (UUID.test(file) && !exists.get(file)) rmSync(join(dir, file), { force: true });
      }
    };
    sweepBlobDir(this.blobs);
    for (const org of this.workspace.listOrganizations(false)) {
      if (org.stateDir) sweepBlobDir(join(org.stateDir, "artifacts"));
    }
  }

  private safeFindChannel(channelId: string) {
    try {
      return this.workspace.getChannel(channelId);
    } catch {
      return undefined;
    }
  }

  private describeInterruptedMatterTasks(rootTask: BackgroundTask, interruptedTasks: BackgroundTask[]): string {
    const childTasks = interruptedTasks.filter((t) => t.id !== rootTask.id);
    if (childTasks.length === 0) return "主任务执行中中断";
    const hasFollowup = childTasks.some((t) => t.taskKind === "followup");
    const nonFollowup = childTasks.filter((t) => t.taskKind !== "followup");
    if (hasFollowup && nonFollowup.length === 0) {
      return childTasks.length > 1 ? `${childTasks.length} 轮跟进执行中中断` : "跟进执行中中断";
    }
    if (childTasks.length === 1) {
      const only = childTasks[0]!;
      const label = CREDENTIAL_IN_MEMORY.test(only.title) ? "子步骤" : boundText(only.title, 48);
      if (only.taskKind === "review") return `复核「${label}」执行中中断`;
      if (only.taskKind === "recovery") return "异常恢复执行中中断";
      return `子步骤「${label}」执行中中断`;
    }
    const names = childTasks
      .slice(0, 2)
      .map((t) => (CREDENTIAL_IN_MEMORY.test(t.title) ? "子步骤" : boundText(t.title, 28)));
    const suffix = childTasks.length > 2 ? ` 等 ${childTasks.length} 项` : "";
    return `${childTasks.length} 个步骤执行中中断（${names.join("、")}${suffix}）`;
  }

  /** External group messages must re-enter through a validated connector, never an owner send. */
  isExternalGroupRun(runId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM runs r JOIN messages u ON u.id = r.user_id
      WHERE r.id = ? AND u.external_origin_json ->> 'sourceKind' = 'group'`).get(runId));
  }

  private buildAbnormalExitRecoveryItems(
    recoveredRuns: readonly {
      runId: string;
      channelId: string;
      agentId: string | null;
      backgroundTaskId: string | null;
      backgroundOnly: boolean;
      topicId: string | null;
      userText: string;
      interruptedAt: number;
    }[],
    recoveredOrphanTasks: readonly { taskId: string; runId: string | null; interruptedAt: number }[],
  ): AbnormalExitRecoveryItem[] {
    const matterGroups = new Map<string, {
      rootTask: BackgroundTask;
      taskIds: Set<string>;
      tasksById: Map<string, BackgroundTask>;
      runIds: Set<string>;
      interruptedAt: number;
    }>();

    const addBackgroundTask = (taskId: string, runId: string | null, interruptedAt: number) => {
      const bgTask = this.background.findTask(taskId);
      if (!bgTask) return;
      const rootId = bgTask.taskKind === "matter" ? bgTask.id : (bgTask.rootTaskId ?? bgTask.id);
      const rootTask = this.background.findTask(rootId) ?? bgTask;
      let group = matterGroups.get(rootTask.id);
      if (!group) {
        group = {
          rootTask,
          taskIds: new Set<string>(),
          tasksById: new Map<string, BackgroundTask>(),
          runIds: new Set<string>(),
          interruptedAt,
        };
        matterGroups.set(rootTask.id, group);
      }
      group.taskIds.add(bgTask.id);
      group.tasksById.set(bgTask.id, bgTask);
      if (runId) group.runIds.add(runId);
      if (interruptedAt > group.interruptedAt) group.interruptedAt = interruptedAt;
    };

    const directChatGroups = new Map<string, {
      runId: string;
      channelId: string;
      agentId: string | null;
      topicId: string | null;
      userText: string;
      interruptedAt: number;
    }>();

    for (const run of recoveredRuns) {
      if (run.backgroundTaskId) {
        addBackgroundTask(run.backgroundTaskId, run.runId, run.interruptedAt);
      } else if (!run.backgroundOnly) {
        const key = `${run.channelId}::${run.topicId ?? ""}`;
        directChatGroups.set(key, {
          runId: run.runId,
          channelId: run.channelId,
          agentId: run.agentId,
          topicId: run.topicId,
          userText: run.userText,
          interruptedAt: run.interruptedAt,
        });
      }
    }

    for (const orphan of recoveredOrphanTasks) {
      addBackgroundTask(orphan.taskId, orphan.runId, orphan.interruptedAt);
    }

    const items: AbnormalExitRecoveryItem[] = [];

    for (const group of matterGroups.values()) {
      const { rootTask } = group;
      const org = rootTask.orgId ? this.workspace.findOrganization(rootTask.orgId) : undefined;
      const project = rootTask.projectId ? this.workspace.findProject(rootTask.projectId) : undefined;
      const ownerAgentId = rootTask.assigneeAgentId;
      const agent = ownerAgentId ? this.workspace.findAgent(ownerAgentId) : undefined;
      const safeTitle = CREDENTIAL_IN_MEMORY.test(rootTask.title)
        ? "未命名任务"
        : (boundText(rootTask.title.trim(), 120) || "未命名任务");
      const interruptedTasks = [...group.tasksById.values()];
      items.push({
        id: `matter:${rootTask.id}`,
        kind: "matter",
        title: safeTitle,
        detail: this.describeInterruptedMatterTasks(rootTask, interruptedTasks),
        ...(rootTask.orgId ? { orgId: rootTask.orgId } : {}),
        ...(org?.name ? { orgName: org.name } : {}),
        ...(rootTask.projectId ? { projectId: rootTask.projectId } : {}),
        ...(project?.name ? { projectName: project.name } : {}),
        channelId: rootTask.channelId ?? DEFAULT_CHANNEL_ID,
        ...(ownerAgentId ? { agentId: ownerAgentId } : {}),
        ...(agent?.name ? { agentName: agent.name } : {}),
        rootTaskId: rootTask.id,
        interruptedTaskIds: [...group.taskIds],
        runIds: [...group.runIds],
        interruptedAt: group.interruptedAt,
      });
    }

    for (const chat of directChatGroups.values()) {
      if (this.isExternalGroupRun(chat.runId)) continue;
      const channel = this.safeFindChannel(chat.channelId);
      if (!channel || channel.archived) continue;
      const agentId = chat.agentId ?? channel.primaryAgentId;
      const agent = agentId ? this.workspace.findAgent(agentId) : undefined;
      const orgId = channel.orgId ?? agent?.orgId;
      const org = orgId ? this.workspace.findOrganization(orgId) : undefined;
      const hasSecret = CREDENTIAL_IN_MEMORY.test(chat.userText);
      const cleanLine = hasSecret ? "" : chat.userText.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
      const title = cleanLine
        ? boundText(cleanLine, 96)
        : (agent?.name ? `与 ${agent.name} 的对话` : (channel.title || "未完成对话"));
      items.push({
        id: `direct_chat:${chat.runId}`,
        kind: "direct_chat",
        title,
        detail: agent?.name ? `与 ${agent.name} 的对话回复中中断` : "对话回复中中断",
        ...(orgId ? { orgId } : {}),
        ...(org?.name ? { orgName: org.name } : {}),
        channelId: channel.id,
        ...(agentId ? { agentId } : {}),
        ...(agent?.name ? { agentName: agent.name } : {}),
        runIds: [chat.runId],
        ...(!hasSecret && chat.userText.trim() ? { originalUserText: boundText(chat.userText.trim(), 4_000) } : {}),
        ...(chat.topicId ? { topicId: chat.topicId } : {}),
        interruptedAt: chat.interruptedAt,
      });
    }

    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "matter" ? -1 : 1;
      return b.interruptedAt - a.interruptedAt;
    });
    return items;
  }

  savePendingAbnormalExitRecovery(record: AbnormalExitRecoveryRecord | null): void {
    if (!record || !Array.isArray(record.items) || record.items.length === 0) {
      this.workspace.deleteWorkspaceSetting(ABNORMAL_EXIT_RECOVERY_SETTING_KEY);
      return;
    }
    this.workspace.setWorkspaceSettingJson(ABNORMAL_EXIT_RECOVERY_SETTING_KEY, record);
  }

  private mergeRecoveryItems(
    base: readonly AbnormalExitRecoveryItem[],
    extra: readonly AbnormalExitRecoveryItem[],
  ): AbnormalExitRecoveryItem[] {
    const byId = new Map<string, AbnormalExitRecoveryItem>();
    for (const item of [...base, ...extra]) {
      const existing = byId.get(item.id);
      if (!existing) {
        byId.set(item.id, {
          ...item,
          ...(item.interruptedTaskIds ? { interruptedTaskIds: [...new Set(item.interruptedTaskIds)] } : {}),
          runIds: [...new Set(item.runIds ?? [])],
        });
        continue;
      }
      byId.set(item.id, {
        ...existing,
        ...item,
        interruptedTaskIds: existing.interruptedTaskIds || item.interruptedTaskIds
          ? [...new Set([...(existing.interruptedTaskIds ?? []), ...(item.interruptedTaskIds ?? [])])]
          : undefined,
        runIds: [...new Set([...(existing.runIds ?? []), ...(item.runIds ?? [])])],
        interruptedAt: Math.max(existing.interruptedAt, item.interruptedAt),
      });
    }
    return [...byId.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "matter" ? -1 : 1;
      return b.interruptedAt - a.interruptedAt;
    });
  }

  collectInterruptedRunResumeBrief(
    runId: string,
    reason: "planned_restart" | "abnormal_exit" = "planned_restart",
  ): InterruptedRunResumeBrief | null {
    const runRow = this.db.prepare(`
      SELECT r.id, r.updated_at AS updatedAt, r.workspace_path AS workspacePath,
             r.external_session_id AS externalSessionId, a.text AS assistantText
      FROM runs r LEFT JOIN messages a ON a.id = r.assistant_id
      WHERE r.id = ?
    `).get(runId) as {
      id: string;
      updatedAt: number;
      workspacePath: string | null;
      externalSessionId: string | null;
      assistantText: string | null;
    } | undefined;
    if (!runRow) return null;

    const toolRows = this.db.prepare(`
      SELECT name, label, status, error
      FROM tool_executions
      WHERE run_id = ?
      ORDER BY rowid ASC
    `).all(runId) as unknown as {
      name: string;
      label: string | null;
      status: string;
      error: string | null;
    }[];
    const completedTools: InterruptedRunResumeBrief["completedTools"] = [];
    const interruptedTools: InterruptedRunResumeBrief["interruptedTools"] = [];
    for (const tool of toolRows) {
      if (tool.status === "running" || tool.error === "执行结果未知。") {
        interruptedTools.push({
          name: tool.name,
          ...(tool.label ? { label: boundText(tool.label, 160) } : {}),
        });
      } else {
        completedTools.push({
          name: tool.name,
          ...(tool.label ? { label: boundText(tool.label, 160) } : {}),
          status: tool.status,
        });
      }
    }

    const approvalRows = this.workspace.listApprovals({ limit: 100 })
      .filter((ap) => ap.runId === runId && ap.actionKind !== "budget_override"
        && (ap.status === "pending" || ap.status === "expired"));
    const expiredApprovals: InterruptedRunResumeBrief["expiredApprovals"] = [];
    for (const ap of approvalRows) {
      let command: string | undefined;
      if (ap.detail && typeof ap.detail === "object") {
        const rawCmd = (ap.detail as Record<string, unknown>).command;
        if (typeof rawCmd === "string" && rawCmd.trim()) {
          command = boundText(rawCmd.trim(), 200);
        }
      }
      expiredApprovals.push({
        title: boundText(ap.title, 200),
        actionKind: ap.actionKind,
        ...(command ? { command } : {}),
      });
    }

    const thinkingRow = this.db.prepare(`
      SELECT payload FROM events
      WHERE run_id = ? AND kind = 'thinking_finished'
      ORDER BY seq DESC LIMIT 1
    `).get(runId) as { payload: string } | undefined;
    let lastThinking: string | undefined;
    if (thinkingRow?.payload) {
      try {
        const parsed = JSON.parse(thinkingRow.payload) as { detail?: unknown };
        if (typeof parsed.detail === "string" && parsed.detail.trim()) {
          lastThinking = boundText(parsed.detail.trim(), 600);
        }
      } catch { /* ignore */ }
    }

    const lastPartialText = runRow.assistantText?.trim()
      ? boundText(runRow.assistantText.trim(), 800)
      : undefined;

    return {
      runId: runRow.id,
      interruptedAt: runRow.updatedAt || Date.now(),
      reason,
      completedTools: completedTools.slice(-24),
      interruptedTools: interruptedTools.slice(-8),
      expiredApprovals: expiredApprovals.slice(-8),
      ...(lastThinking ? { lastThinking } : {}),
      ...(lastPartialText ? { lastPartialText } : {}),
      ...(runRow.workspacePath ? { workspacePath: runRow.workspacePath } : {}),
      ...(runRow.externalSessionId ? { externalSessionId: runRow.externalSessionId } : {}),
    };
  }

  collectLatestInterruptedResumeBriefForTask(
    taskId: string,
    reason: "planned_restart" | "abnormal_exit" = "planned_restart",
  ): InterruptedRunResumeBrief | null {
    const row = this.db.prepare(`
      SELECT id FROM runs
      WHERE background_task_id = ? AND status IN ('interrupted', 'running')
      ORDER BY rowid DESC LIMIT 1
    `).get(taskId) as { id: string } | undefined;
    if (!row?.id) return null;
    return this.collectInterruptedRunResumeBrief(row.id, reason);
  }

  markRunInterruptedForRecovery(runId: string, message = "Keyline 平滑重启后无法重新接管原进程，已自动转为断点续跑。"): void {
    const row = this.db.prepare(`
      SELECT r.id, r.background_task_id AS backgroundTaskId, r.topic_id AS topicId,
             u.id AS userId, r.assistant_id AS assistantId, u.text, u.attachments, a.text AS assistantText
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      WHERE r.id = ? AND r.status = 'running'
    `).get(runId) as {
      id: string;
      backgroundTaskId: string | null;
      topicId: string | null;
      userId: string;
      assistantId: string;
      text: string;
      attachments: string;
      assistantText: string | null;
    } | undefined;
    if (!row) return;
    this.invalidateRunCache(runId);
    this.transaction(() => {
      const at = Date.now();
      this.db.prepare("UPDATE runs SET status = 'interrupted', error = ?, updated_at = ? WHERE id = ? AND status = 'running'")
        .run(message, at, runId);
      this.db.prepare("UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND status = 'running'")
        .run("执行结果未知。", runId);
      const pendingApprovals = this.workspace.listApprovals({ status: "pending", limit: 100 })
        .filter((ap) => ap.runId === runId);
      for (const ap of pendingApprovals) {
        try {
          this.workspace.resolveApproval(ap.id, "expired", "原运行已中断。", at);
        } catch { /* ignore */ }
      }
      const tools = this.db.prepare("SELECT name, status, error FROM tool_executions WHERE run_id = ? ORDER BY rowid")
        .all(runId) as unknown as { name: string; status: string; error: string | null }[];
      const unresolved = [message, ...tools.flatMap(({ name, error }) => error ? [`${name}: ${error}`] : [])];
      const artifacts = [...unpack<Artifact[]>(row.attachments), ...this.runArtifacts(runId)];
      this.checkpoint(runId, "run", makeCheckpoint(row, row.text, row.assistantText ?? "", unresolved, artifacts,
        tools.map(({ name, status }) => `${name}: ${status}`)));
      this.event(runId, "interrupted", { error: message });
      this.background.finishRun(runId, "interrupted", at, message);
      if (row.backgroundTaskId) {
        const bgTask = this.background.findTask(row.backgroundTaskId);
        if (bgTask?.taskKind === "matter") {
          this.background.updateMatterMeta(bgTask.id, {
            matterPhase: "interrupted",
            disposition: "needs_action",
            lastDeliveredAt: at,
            waitingMeta: null,
            bossSummary: "正在平滑更新至新版本，即将自动续跑",
          }, at);
        }
      }
    });
  }

  getRunSubmissionMeta(runId: string): {
    id: string;
    userId: string;
    assistantId: string;
    channelId: string;
    agentId: string;
    topicId?: string;
    backgroundTaskId?: string;
    text: string;
    artifacts: Artifact[];
    at: number;
  } | null {
    const row = this.db.prepare(`
      SELECT r.id, r.user_id AS userId, r.assistant_id AS assistantId,
             r.channel_id AS channelId, r.agent_id AS agentId,
             r.topic_id AS topicId, r.background_task_id AS backgroundTaskId,
             r.created_at AS createdAt, u.text, u.attachments
      FROM runs r JOIN messages u ON u.id = r.user_id
      WHERE r.id = ?
    `).get(runId) as {
      id: string;
      userId: string;
      assistantId: string;
      channelId: string | null;
      agentId: string | null;
      topicId: string | null;
      backgroundTaskId: string | null;
      createdAt: number;
      text: string;
      attachments: string;
    } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      userId: row.userId,
      assistantId: row.assistantId,
      channelId: row.channelId ?? DEFAULT_CHANNEL_ID,
      agentId: row.agentId ?? DEFAULT_AGENT_ID,
      ...(row.topicId ? { topicId: row.topicId } : {}),
      ...(row.backgroundTaskId ? { backgroundTaskId: row.backgroundTaskId } : {}),
      text: row.text,
      artifacts: unpack<Artifact[]>(row.attachments),
      at: row.createdAt,
    };
  }

  capturePlannedRestartCheckpoint(opts: {
    reason: PlannedRestartReason;
    autoResume: boolean;
    targetVersion?: string;
    targetRevision?: string;
    preservedAsyncCommandIds?: string[];
    detachedBrokerRuns?: DetachedBrokerRunState[];
  }): PlannedRestartCheckpoint {
    const now = Date.now();
    const detachedBrokerRuns = opts.detachedBrokerRuns ?? [];
    const detachedRunIds = new Set(detachedBrokerRuns.map((r) => r.runId));
    const detachedTaskIds = new Set(
      detachedBrokerRuns.map((r) => r.backgroundTaskId).filter((id): id is string => Boolean(id)),
    );
    const running = this.db.prepare(`
      SELECT r.id, r.channel_id AS channelId, r.agent_id AS agentId,
             r.background_task_id AS backgroundTaskId, r.background_only AS backgroundOnly,
             r.topic_id AS topicId, u.text
      FROM runs r JOIN messages u ON u.id = r.user_id
      WHERE r.status = 'running'
      ORDER BY r.rowid ASC
    `).all() as unknown as {
      id: string;
      channelId: string | null;
      agentId: string | null;
      backgroundTaskId: string | null;
      backgroundOnly: number;
      topicId: string | null;
      text: string;
    }[];
    const runningTasks = this.db.prepare(`
      SELECT id, run_id AS runId
      FROM background_tasks
      WHERE status = 'running' AND mode IS NULL
      ORDER BY rowid ASC
    `).all() as unknown as { id: string; runId: string | null }[];

    const nonDetachedRunning = running.filter((r) => !detachedRunIds.has(r.id));
    const nonDetachedTasks = runningTasks.filter(
      (t) => !detachedTaskIds.has(t.id) && !(t.runId && detachedRunIds.has(t.runId)),
    );

    const resumeBriefByTaskId: Record<string, InterruptedRunResumeBrief> = {};
    const resumeBriefByRunId: Record<string, InterruptedRunResumeBrief> = {};
    for (const r of nonDetachedRunning) {
      if (!r.backgroundTaskId && this.isExternalGroupRun(r.id)) continue;
      const brief = this.collectInterruptedRunResumeBrief(r.id, "planned_restart");
      if (!brief) continue;
      resumeBriefByRunId[r.id] = brief;
      if (r.backgroundTaskId) {
        resumeBriefByTaskId[r.backgroundTaskId] = brief;
      }
    }

    const items = this.buildAbnormalExitRecoveryItems(
      nonDetachedRunning.map((r) => ({
        runId: r.id,
        channelId: r.channelId ?? DEFAULT_CHANNEL_ID,
        agentId: r.agentId ?? null,
        backgroundTaskId: r.backgroundTaskId ?? null,
        backgroundOnly: r.backgroundOnly === 1,
        topicId: r.topicId ?? null,
        userText: r.text,
        interruptedAt: now,
      })),
      nonDetachedTasks.map((t) => ({
        taskId: t.id,
        runId: t.runId ?? null,
        interruptedAt: now,
      })),
    );

    const checkpoint: PlannedRestartCheckpoint = {
      checkpointId: randomUUID(),
      createdAt: now,
      reason: opts.reason,
      autoResume: opts.autoResume,
      ...(opts.targetVersion ? { targetVersion: opts.targetVersion } : {}),
      ...(opts.targetRevision ? { targetRevision: opts.targetRevision } : {}),
      items,
      ...(opts.preservedAsyncCommandIds?.length ? { preservedAsyncCommandIds: [...opts.preservedAsyncCommandIds] } : {}),
      ...(detachedBrokerRuns.length > 0 ? { detachedBrokerRuns } : {}),
      ...(Object.keys(resumeBriefByTaskId).length > 0 ? { resumeBriefByTaskId } : {}),
      ...(Object.keys(resumeBriefByRunId).length > 0 ? { resumeBriefByRunId } : {}),
    };
    this.savePlannedRestartCheckpoint(checkpoint);
    return checkpoint;
  }

  savePlannedRestartCheckpoint(checkpoint: PlannedRestartCheckpoint | null): void {
    if (!checkpoint) {
      this.workspace.deleteWorkspaceSetting(PLANNED_RESTART_CHECKPOINT_SETTING_KEY);
      return;
    }
    this.workspace.setWorkspaceSettingJson(PLANNED_RESTART_CHECKPOINT_SETTING_KEY, checkpoint);
  }

  getPendingPlannedRestartCheckpoint(): PlannedRestartCheckpoint | null {
    const raw = this.workspace.getWorkspaceSettingJson<PlannedRestartCheckpoint>(
      PLANNED_RESTART_CHECKPOINT_SETTING_KEY,
    );
    if (!raw || typeof raw !== "object" || typeof raw.checkpointId !== "string" || !Array.isArray(raw.items)) {
      return null;
    }
    if (typeof raw.createdAt !== "number" || Date.now() - raw.createdAt > PLANNED_RESTART_CHECKPOINT_TTL_MS) {
      this.workspace.deleteWorkspaceSetting(PLANNED_RESTART_CHECKPOINT_SETTING_KEY);
      return null;
    }
    return raw;
  }

  consumePlannedRestartCheckpoint(checkpointId?: string): PlannedRestartCheckpoint | null {
    const pending = this.getPendingPlannedRestartCheckpoint();
    if (!pending) return null;
    if (checkpointId && pending.checkpointId !== checkpointId) return null;
    this.workspace.deleteWorkspaceSetting(PLANNED_RESTART_CHECKPOINT_SETTING_KEY);
    return pending;
  }

  dismissAbnormalExitRecovery(recoveryId?: string): boolean {
    const raw = this.workspace.getWorkspaceSettingJson<AbnormalExitRecoveryRecord>(ABNORMAL_EXIT_RECOVERY_SETTING_KEY);
    if (!raw) return false;
    if (recoveryId && raw.recoveryId !== recoveryId) return false;
    this.workspace.deleteWorkspaceSetting(ABNORMAL_EXIT_RECOVERY_SETTING_KEY);
    return true;
  }

  getPendingAbnormalExitRecovery(): AbnormalExitRecoveryRecord | null {
    const raw = this.workspace.getWorkspaceSettingJson<AbnormalExitRecoveryRecord>(ABNORMAL_EXIT_RECOVERY_SETTING_KEY);
    if (!raw || typeof raw !== "object" || typeof raw.recoveryId !== "string" || !Array.isArray(raw.items)) {
      return null;
    }

    const liveItems: AbnormalExitRecoveryItem[] = [];
    let mutated = false;

    for (const item of raw.items) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") {
        mutated = true;
        continue;
      }
      if (item.kind === "matter") {
        const rootId = item.rootTaskId;
        if (!rootId) {
          mutated = true;
          continue;
        }
        const root = this.background.findTask(rootId);
        if (!root || root.matterPhase === "completed" || root.matterPhase === "cancelled") {
          mutated = true;
          continue;
        }
        const candidateIds = new Set<string>(item.interruptedTaskIds ?? []);
        if (root.status === "interrupted") candidateIds.add(root.id);
        const liveTaskIds: string[] = [];
        const liveTasks: BackgroundTask[] = [];
        for (const tid of candidateIds) {
          const found = this.background.findTask(tid);
          if (found && found.status === "interrupted" && !found.mode) {
            const runStartedAt = found.runId ? (this.getRunCreatedAt(found.runId) ?? found.createdAt) : found.createdAt;
            if (this.hasDispatchedRelayChildSince(rootId, found.id, runStartedAt, { includeInterrupted: true })) {
              continue;
            }
            liveTaskIds.push(found.id);
            liveTasks.push(found);
          }
        }
        if (liveTaskIds.length === 0) {
          mutated = true;
          continue;
        }
        if (liveTaskIds.length !== (item.interruptedTaskIds?.length ?? 0)) {
          mutated = true;
        }
        const org = root.orgId ? this.workspace.findOrganization(root.orgId) : undefined;
        const project = root.projectId ? this.workspace.findProject(root.projectId) : undefined;
        const ownerAgentId = root.assigneeAgentId;
        const agent = ownerAgentId ? this.workspace.findAgent(ownerAgentId) : undefined;
        const safeTitle = CREDENTIAL_IN_MEMORY.test(root.title)
          ? "未命名任务"
          : (boundText(root.title.trim(), 120) || item.title);
        liveItems.push({
          ...item,
          title: safeTitle,
          detail: this.describeInterruptedMatterTasks(root, liveTasks),
          ...(root.orgId ? { orgId: root.orgId } : {}),
          ...(org?.name ? { orgName: org.name } : {}),
          ...(root.projectId ? { projectId: root.projectId } : {}),
          ...(project?.name ? { projectName: project.name } : {}),
          channelId: root.channelId ?? item.channelId,
          ...(ownerAgentId ? { agentId: ownerAgentId } : {}),
          ...(agent?.name ? { agentName: agent.name } : {}),
          interruptedTaskIds: liveTaskIds,
        });
      } else if (item.kind === "direct_chat") {
        const runId = item.runIds?.[0];
        if (!runId) {
          mutated = true;
          continue;
        }
        const channel = this.safeFindChannel(item.channelId);
        if (!channel || channel.archived) {
          mutated = true;
          continue;
        }
        const runRow = this.db.prepare("SELECT rowid, status FROM runs WHERE id = ?")
          .get(runId) as { rowid: number; status: string } | undefined;
        if (!runRow || runRow.status !== "interrupted" || this.isExternalGroupRun(runId)) {
          mutated = true;
          continue;
        }
        const newerRun = this.db.prepare(`
          SELECT 1 FROM runs
          WHERE channel_id = ?
            AND background_task_id IS NULL
            AND COALESCE(background_only, 0) = 0
            AND COALESCE(topic_id, '') = COALESCE(?, '')
            AND rowid > ?
          LIMIT 1
        `).get(channel.id, item.topicId ?? null, runRow.rowid);
        if (newerRun) {
          mutated = true;
          continue;
        }
        const agentId = item.agentId ?? channel.primaryAgentId;
        const agent = agentId ? this.workspace.findAgent(agentId) : undefined;
        const orgId = channel.orgId ?? agent?.orgId ?? item.orgId;
        const org = orgId ? this.workspace.findOrganization(orgId) : undefined;
        liveItems.push({
          ...item,
          ...(orgId ? { orgId } : {}),
          ...(org?.name ? { orgName: org.name } : {}),
          ...(agentId ? { agentId } : {}),
          ...(agent?.name ? { agentName: agent.name } : {}),
          detail: agent?.name ? `与 ${agent.name} 的对话回复中中断` : "对话回复中中断",
        });
      } else {
        mutated = true;
      }
    }

    if (liveItems.length === 0) {
      this.workspace.deleteWorkspaceSetting(ABNORMAL_EXIT_RECOVERY_SETTING_KEY);
      return null;
    }

    const result: AbnormalExitRecoveryRecord = {
      ...raw,
      reason: raw.reason === "worker_crash" ? "worker_crash" : "app_crash",
      items: liveItems,
    };
    if (mutated) {
      this.workspace.setWorkspaceSettingJson(ABNORMAL_EXIT_RECOVERY_SETTING_KEY, result);
    }
    return result;
  }

  event(runId: string, kind: string, payload: unknown = {}) {
    this.invalidateRunCache(runId);
    this.db.prepare("INSERT INTO events (run_id, kind, created_at, payload) VALUES (?, ?, ?, ?)")
      .run(runId, kind, Date.now(), JSON.stringify(payload));
  }

  thinkingEnd(runId: string, ordinal: number, detail?: string) {
    this.event(runId, "thinking_finished", { ordinal, ...(detail ? { detail: boundText(detail, 2_000) } : {}) });
  }

  findRequest(requestId: string): SendReceipt | undefined {
    const row = this.db.prepare("SELECT id AS runId, topic_id AS topicId FROM runs WHERE request_id = ?")
      .get(requestId) as { runId: string; topicId: string | null } | undefined;
    return row ? { runId: row.runId, ...(row.topicId ? { topicId: row.topicId } : {}) } : undefined;
  }

  restart(channelId = DEFAULT_CHANNEL_ID) {
    this.invalidateRunCache();
    this.transaction(() => {
      const channel = this.workspace.getChannel(channelId);
      if (this.db.prepare("SELECT 1 FROM runs WHERE status = 'running' AND background_task_id IS NULL AND channel_id = ? LIMIT 1").get(channel.id)) {
        throw new Error("请等当前回复结束后再重新开始。");
      }
      const now = Date.now();
      this.db.prepare(`INSERT OR IGNORE INTO conversation_restarts (after_run_id, created_at)
        SELECT r.id, ? FROM runs r WHERE ${MAIN_DISPLAY_RUN} AND r.channel_id = ? ORDER BY r.rowid DESC LIMIT 1`)
        .run(now, channel.id);
      this.workspace.resetChannelSessions(channel.id, undefined, now);
    });
  }

  /**
   * Soft-rewind a foreground channel conversation from `targetRunId` onward (for "编辑并重发"):
   * marks the target run and any subsequent main-display runs in that channel as rewound,
   * resets external CLI session handles so stale CLI state cannot leak, and preserves all
   * SQLite foreign keys and audit integrity cleanly.
   */
  rewindChannelFromRun(
    channelId: string,
    targetRunId: string,
  ): {
    rewoundRunIds: string[];
    rewoundCount: number;
    originalText: string;
    originalAttachments: Artifact[];
  } {
    this.invalidateRunCache();
    return this.transaction(() => {
      const channel = this.workspace.getChannel(channelId);
      if (this.db.prepare("SELECT 1 FROM runs WHERE status = 'running' AND background_task_id IS NULL AND channel_id = ? AND rewound_at IS NULL LIMIT 1").get(channel.id)) {
        throw new Error("请等待当前回复结束后再编辑重发。");
      }
      const target = this.db.prepare(`
        SELECT r.rowid AS seq, r.id, u.text AS userText, u.attachments
        FROM runs r
        JOIN messages u ON u.id = r.user_id
        WHERE r.id = ? AND r.channel_id = ? AND ${MAIN_DISPLAY_RUN}
      `).get(targetRunId, channel.id) as { seq: number; id: string; userText: string; attachments: string } | undefined;
      if (!target) {
        throw new Error("找不到可编辑重发的对话轮次。");
      }
      const affected = this.db.prepare(`
        SELECT r.id
        FROM runs r
        WHERE r.channel_id = ? AND ${MAIN_DISPLAY_RUN} AND r.rowid >= ?
        ORDER BY r.rowid ASC
      `).all(channel.id, target.seq) as { id: string }[];
      const now = Date.now();
      this.db.prepare(`
        UPDATE runs
        SET rewound_at = ?, reinject = 0, updated_at = ?
        WHERE channel_id = ? AND background_only = 0 AND topic_id IS NULL AND rewound_at IS NULL AND rowid >= ?
      `).run(now, now, channel.id, target.seq);
      this.workspace.resetChannelSessions(channel.id, undefined, now);
      return {
        rewoundRunIds: affected.map((row) => String(row.id)),
        rewoundCount: affected.length,
        originalText: String(target.userText ?? ""),
        originalAttachments: unpack<Artifact[]>(target.attachments),
      };
    });
  }

  runStatus(runId: string): RunStatus | undefined {
    return (this.db.prepare("SELECT status FROM runs WHERE id = ?").get(runId) as
      | { status: RunStatus }
      | undefined)?.status;
  }

  private isBackgroundOnly(runId: string) {
    return this.db.prepare("SELECT background_only FROM runs WHERE id = ?").get(runId)?.background_only === 1;
  }

  topicForRun(runId: string): string | undefined {
    return (this.db.prepare("SELECT topic_id AS topicId FROM runs WHERE id = ?").get(runId) as
      { topicId: string | null } | undefined)?.topicId ?? undefined;
  }

  channelForRun(runId: string): string {
    return (this.db.prepare("SELECT channel_id AS channelId FROM runs WHERE id = ?").get(runId) as
      { channelId: string | null } | undefined)?.channelId ?? DEFAULT_CHANNEL_ID;
  }

  contextStart(runId: string): number {
    if (this.isBackgroundOnly(runId)) return 0;
    const channelId = this.channelForRun(runId);
    const row = this.db.prepare(`SELECT COALESCE(MAX(anchor.rowid), 0) AS boundary
      FROM conversation_restarts marker JOIN runs anchor ON anchor.id = marker.after_run_id
      WHERE anchor.channel_id = ? AND anchor.rowid < (SELECT rowid FROM runs WHERE id = ?)`).get(channelId, runId);
    return Number(row?.boundary ?? 0);
  }

  begin(request: Send, text: string, backgroundTaskId?: string) {
    const id = randomUUID();
    const userId = randomUUID();
    const assistantId = randomUUID();
    const at = Date.now();
    const written: string[] = [];
    try {
      const posted = this.transaction(() => {
        if (request.topicAnchorId !== undefined && (request.taskId !== undefined || backgroundTaskId)) {
          throw new Error("请只选择一个话题入口。");
        }
        const topic = request.topicAnchorId !== undefined ? this.ensureTopic(request.topicAnchorId, at)
          : request.taskId !== undefined ? this.workTask(request.taskId) : undefined;
        const backgroundTask = backgroundTaskId ? this.background.task(backgroundTaskId) : undefined;
        const channelId = request.channelId ?? backgroundTask?.channelId ?? topic?.channelId ?? DEFAULT_CHANNEL_ID;
        const channel = this.workspace.getChannel(channelId);
        const preferredAgentId = request.agentId ?? backgroundTask?.assigneeAgentId ?? channel.primaryAgentId;
        const agent = this.workspace.resolveAgent(preferredAgentId, channel.orgId ?? backgroundTask?.orgId);
        const provider = this.workspace.findProvider(agent.runtimeProviderId);
        const mentions = Array.isArray(request.mentions)
          ? [...new Set(request.mentions.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()))]
          : [];
        const original = request.replyTo === undefined ? undefined : this.messageReference(request.replyTo);
        const replyTo = original && JSON.stringify({
          id: original.id, role: original.role,
          excerpt: boundText(original.text.trim().replace(/\s+/g, " ") || original.attachments.map(({ name }) => name).join("、"), 480),
        } satisfies MessageReference);
        const topicId = !backgroundTaskId && topic?.mode === "foreground" && this.topicAnchorRunId(topic) ? topic.id : null;
        const workspacePath = backgroundTask?.workspacePath ?? channel.defaultCwd ?? agent.defaultCwd ?? null;
        this.db.prepare(`INSERT INTO runs
          (id, request_id, user_id, assistant_id, status, created_at, updated_at, background_task_id, background_only, foreground_task_id, topic_id,
           channel_id, agent_id, runtime_kind, workspace_path)
          VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, request.requestId, userId, assistantId, at, at, backgroundTaskId ?? null, Number(Boolean(backgroundTaskId)),
            topic?.id ?? null, topicId, channel.id, agent.id, provider?.kind ?? "cli_process", workspacePath);
        if (backgroundTaskId) this.background.start(backgroundTaskId, id, at);
        if (topic?.discussionOnly) this.background.recordDiscussionActivity(topic.id, at);
        else if (topic?.mode === "foreground") this.background.continueForegroundTask(topic.id, id, at);
        const orgId = channel.orgId ?? agent.orgId ?? null;
        const attachments = this.saveAttachments(id, request.attachments, written, orgId);
        if (request.topicAnchorId !== undefined && !text.trim() && !attachments.length) {
          throw new Error("请输入消息或添加附件。");
        }
        const senderType = request.senderType === "system" ? "system" : "user";
        this.db.prepare(`INSERT INTO messages
          (id, run_id, role, text, attachments, created_at, reply_to, channel_id, sender_type, mentions_json, external_origin_json)
          VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            userId,
            id,
            text,
            JSON.stringify(attachments),
            at,
            replyTo ?? null,
            channel.id,
            senderType,
            JSON.stringify(mentions),
            request.externalOrigin ? JSON.stringify(request.externalOrigin) : null,
          );
        this.workspace.touchChannel(channel.id, at);
        this.event(id, "submitted", { userId, channelId: channel.id, agentId: agent.id, attachments: attachments.map(({ id }) => id) });
        return { artifacts: attachments, channelId: channel.id, agentId: agent.id, ...(topicId ? { topicId } : {}) };
      });
      return { id, userId, assistantId, at, ...posted };
    } catch (error) {
      for (const filename of written) rmSync(filename, { force: true });
      throw error;
    }
  }

  private saveAttachments(
    runId: string | null,
    inputs: Send["attachments"],
    written: string[],
    orgId?: string | null,
  ): Artifact[] {
    let base64Bytes = 0;
    const files = (inputs ?? []).map((attachment) => {
      if (typeof attachment === "string") {
        return this.artifact(attachment, orgId);
      }
      if ("artifactId" in attachment) {
        return this.artifact(attachment.artifactId, orgId);
      }
      if ("stagedPath" in attachment) {
        return this.putArtifactFromStagedFile(
          runId,
          attachment.name,
          attachment.mimeType,
          attachment.stagedPath,
          written,
          orgId,
        );
      }
      const artifact = this.putArtifact(
        runId,
        attachment.name,
        attachment.mimeType,
        decodeUpload(attachment.base64, MAX_UPLOAD_BYTES - base64Bytes),
        written,
        orgId,
      );
      base64Bytes += artifact.size;
      if (base64Bytes > MAX_UPLOAD_BYTES) throw new Error("附件总大小不能超过 16 MB。");
      return artifact;
    });
    if (files.length) indexWorkFiles(this.db, files);
    return files;
  }

  saveInputAttachments(
    inputs: Send["attachments"],
    orgId?: string | null,
    runId: string | null = null,
  ): Artifact[] {
    if (!inputs?.length) return [];
    const written: string[] = [];
    try {
      return this.transaction(() => this.saveAttachments(runId, inputs, written, orgId));
    } catch (error) {
      for (const filename of written) rmSync(filename, { force: true });
      throw error;
    }
  }

  matterHandoffArtifacts(matter: BackgroundTask, input: {
    artifactIds?: string[];
    channelId: string;
    fromAgentId: string;
    toAgentId?: string;
    sourceTaskId?: string;
    autoWake: boolean;
  }): string[] {
    if (!input.artifactIds?.length) return [];
    const artifactIds = assertStringArray(input.artifactIds, "产物列表", 32);
    if (input.autoWake) submissionAttachments(artifactIds, "");
    const source = input.sourceTaskId ? this.background.task(input.sourceTaskId) : matter;
    const from = this.workspace.getAgent(input.fromAgentId);
    const to = input.toAgentId ? this.workspace.getAgent(input.toAgentId) : undefined;
    if (input.channelId !== (matter.channelId ?? DEFAULT_CHANNEL_ID)
      || (source.rootTaskId ?? source.id) !== matter.id
      || from.orgId !== matter.orgId || (to && (to.archived || to.orgId !== matter.orgId))) {
      throw new Error("仅可在当前任务和组织内交接附件。");
    }
    // Live run outputs may not be in the task result yet. In-turn uploads may
    // exist only on a user instruction. Partner mail alone never grants access.
    const allowed = this.db.prepare(`
      WITH tasks AS (
        SELECT id, attachments FROM background_tasks
        WHERE (id = $root OR root_task_id = $root) AND channel_id = $channel
      )
      SELECT id FROM artifacts
      WHERE id IN (SELECT value FROM json_each($ids))
        AND (org_id IS NULL OR org_id = $org)
        AND (
          run_id IN (SELECT r.id FROM runs r JOIN tasks t ON r.background_task_id = t.id)
          OR id IN (SELECT a.value FROM tasks t, json_each(t.attachments) a)
          OR id IN (
            SELECT a.value FROM agent_mailbox m, json_each(m.artifact_ids_json) a
            WHERE m.root_task_id = $root AND m.channel_id = $channel
              AND m.kind = 'boss_instruction' AND m.from_agent_id IS NULL
          )
        )
    `).all({
      $root: matter.id,
      $channel: matter.channelId ?? DEFAULT_CHANNEL_ID,
      $org: matter.orgId ?? null,
      $ids: JSON.stringify(artifactIds),
    });
    if (allowed.length !== artifactIds.length) throw new Error("仅可交接当前任务已授权的附件和产物。");
    for (const id of artifactIds) this.resolveArtifactBlobPath(id);
    return artifactIds;
  }

  findBackgroundRequest(requestId: string) {
    const task = this.background.findRequest(requestId);
    return task ? this.withTaskResults(task) : undefined;
  }

  private insertBackgroundTask(
    input: Omit<BackgroundTaskInput, "attachments"> & { attachments?: Send["attachments"] },
    written: string[],
  ) {
    const existing = this.findBackgroundRequest(input.requestId);
    if (existing) return existing;
    this.background.ensureQueueCapacity();
    const taskOrgId = input.orgId
      ?? (input.channelId
        ? ((this.db.prepare("SELECT org_id FROM channels WHERE id = ?").get(input.channelId) as { org_id?: string | null } | undefined)?.org_id ?? null)
        : null);
    const attachments = this.saveAttachments(null, input.attachments, written, taskOrgId).map(({ id }) => id);
    return this.background.createTask({ ...input, attachments }, Date.now());
  }

  createBackgroundTask(input: Omit<BackgroundTaskInput, "attachments"> & { attachments?: Send["attachments"] }) {
    const written: string[] = [];
    try {
      return this.transaction(() => this.insertBackgroundTask(input, written));
    } catch (error) {
      for (const filename of written) rmSync(filename, { force: true });
      throw error;
    }
  }

  commitMatterHandoff(input: {
    rootTaskId: string;
    projectId?: string;
    transferOwnership?: boolean;
    wakeTask?: BackgroundTaskInput;
    mail: Parameters<WorkspaceStore["sendMail"]>[0];
  }) {
    return this.transaction(() => {
      const root = this.background.task(input.rootTaskId);
      let nextOwnerId: string | undefined;
      if (input.transferOwnership) {
        const currentOwnerId = root.assigneeAgentId;
        if (!input.mail.fromAgentId || input.mail.fromAgentId !== currentOwnerId) {
          throw new Error("仅当前任务负责人可以交接整个任务。");
        }
        if (!input.mail.toAgentId || input.mail.toAgentId === currentOwnerId) {
          throw new Error("请将整个任务交由另一位伙伴接手。");
        }
        nextOwnerId = this.changeMatterOwner(root, input.mail.toAgentId).assigneeAgentId;
      }
      let assignedProject: ReturnType<WorkspaceStore["findProject"]>;
      if (input.projectId && !root.projectId) {
        const project = this.workspace.findProject(input.projectId);
        if (!project || project.archived || project.orgId !== root.orgId) {
          throw new Error("只能归入当前空间的有效项目。");
        }
        this.background.setMatterProject(root.id, project.id);
        assignedProject = project;
      }
      const projectId = root.projectId ?? assignedProject?.id;
      // Relay attachments are authorized references to existing artifacts.
      const wokenTask = input.wakeTask ? this.insertBackgroundTask({ ...input.wakeTask, projectId }, []) : undefined;
      const mail = this.workspace.sendMail({
        ...input.mail,
        taskId: wokenTask?.id ?? input.mail.taskId,
        metadata: {
          ...input.mail.metadata,
          ...(nextOwnerId ? { systemNotice: "matter_owner_changed" } : {}),
          ...(assignedProject ? { assignedProjectId: assignedProject.id } : {}),
          ...(wokenTask ? { wokenTaskId: wokenTask.id } : {}),
          ...(wokenTask && input.mail.kind === "review_request" ? { systemReviewDispatch: true, reviewTaskId: wokenTask.id } : {}),
        },
      }, wokenTask?.createdAt);
      return { mail, wokenTask, assignedProject, nextOwnerId };
    });
  }

  startPartnerCreation(_input: Record<string, unknown>, _state: unknown): never {
    throw new Error("Keyline 已收敛为单一总伙伴，不再支持创建专业助手。请直接配置总伙伴或新建「空间」。");
  }

  attachPartnerDraft(_rootId: string, _state: unknown, _expectedRevision?: number): boolean {
    return false;
  }

  transitionPartnerCreation(_taskId: string, _revision: number, _change: unknown): never {
    throw new Error("Keyline 已收敛为单一总伙伴，不再支持创建专业助手。");
  }

  private workTask(taskId: string) {
    if (typeof taskId !== "string" || !UUID.test(taskId)) throw new Error("任务标识无效。");
    return this.background.task(taskId);
  }

  private topicAnchorRunId(task: BackgroundTask): string | undefined {
    if (task.sourceRunId) return task.sourceRunId;
    if (task.sourceMessageId) {
      const source = this.db.prepare("SELECT run_id AS runId FROM messages WHERE id = ?").get(task.sourceMessageId);
      if (typeof source?.runId === "string") return source.runId;
    }
    return task.runId;
  }

  private taskRun(runId: string) {
    return this.db.prepare(`SELECT r.id, r.user_id AS userId, r.status, r.error, r.created_at AS createdAt,
      r.updated_at AS updatedAt, r.background_task_id AS backgroundTaskId, r.foreground_task_id AS foregroundTaskId, r.topic_id AS topicId,
      u.text, u.attachments FROM runs r JOIN messages u ON u.id = r.user_id WHERE r.id = ?`).get(runId) as
      TaskRun | undefined;
  }

  trackForegroundTask(runId: string, title: string) {
    return this.transaction(() => {
      const run = this.taskRun(runId);
      if (!run || run.status !== "running") throw new Error("当前回复已经结束。");
      if (run.backgroundTaskId) return this.background.task(run.backgroundTaskId);
      const at = Date.now();
      if (run.foregroundTaskId) return this.background.continueForegroundTask(run.foregroundTaskId, runId, at);
      const task = this.background.createForegroundTask({
        requestId: `foreground:${runId}`, title: boundText(title.trim(), 320) || "正在处理",
        text: run.text, sourceRunId: runId, sourceMessageId: run.userId,
        channelId: this.channelForRun(runId),
        attachments: unpack<Artifact[]>(run.attachments).map(({ id }) => id),
      }, run, at);
      this.db.prepare("UPDATE runs SET foreground_task_id = ? WHERE id = ?").run(task.id, runId);
      this.invalidateRunCache(runId);
      return task;
    });
  }

  createTopic(messageId: string, title?: string) {
    return this.transaction(() => this.ensureTopic(messageId, Date.now(), title));
  }

  private ensureTopic(messageId: string, at: number, title?: string) {
    const message = this.messageReference(messageId);
    const run = this.taskRun(message.runId);
    if (!run) throw new Error("找不到这条消息关联的工作。");
    if (run.topicId || this.isBackgroundOnly(run.id) || (run.backgroundTaskId && message.role === "assistant")) {
      throw new Error("请选择主对话里的原消息。");
    }
    const existing = run.foregroundTaskId ? this.background.task(run.foregroundTaskId) : undefined;
    if (existing?.mode === "foreground" && existing.sourceMessageId === messageId) return existing;
    const anchored = this.background.foregroundAtMessage(run.id, messageId);
    if (anchored) return anchored;
    const task = this.background.createForegroundTask({
      // Older versions could convert a topic request into the background task.
      requestId: `topic:anchor:${messageId}`,
      title: boundText(title?.trim() || message.text.trim().split(/\r?\n/, 1)[0] ||
        message.attachments[0]?.name || "新主题", 180),
      text: message.text, sourceRunId: run.id, sourceMessageId: message.id,
      channelId: this.channelForRun(run.id),
      attachments: unpack<Artifact[]>(run.attachments).map(({ id }) => id),
    }, run, at);
    if (existing?.mode !== "foreground") {
      this.db.prepare("UPDATE runs SET foreground_task_id = ? WHERE id = ?").run(task.id, run.id);
      this.invalidateRunCache(run.id);
    }
    return task;
  }

  moveRunToBackground(runId: string, taskTitle?: string, opts?: { autoTitle?: boolean }) {
    return this.transaction(() => {
      const run = this.taskRun(runId);
      if (run?.backgroundTaskId) return this.withTaskResults(this.background.task(run.backgroundTaskId));
      if (!run || run.status !== "running") throw new Error("这条消息已结束，无法移到后台。");
      const at = Date.now();
      const attachments = unpack<Artifact[]>(run.attachments).map(({ id }) => id);
      const foreground = run.foregroundTaskId && !run.topicId ? this.background.task(run.foregroundTaskId) : undefined;
      const moved = foreground && !foreground.discussionOnly
        ? this.background.moveForegroundTask(foreground.id, runId, { text: run.text, attachments }, at) : undefined;
      const title = taskTitle ?? boundText(run.text.trim().split(/\r?\n/, 1)[0] || "处理附件", 180);
      const titleSource = !taskTitle && opts?.autoTitle !== false ? "auto_pending" : "explicit";
      const task = moved ?? this.background.createTask({
        requestId: `moved:${runId}`, sourceRunId: runId, sourceMessageId: run.userId,
        title, titleSource, text: run.text,
        channelId: this.channelForRun(runId), attachments,
      }, at);
      this.db.prepare("UPDATE runs SET background_task_id = ? WHERE id = ?").run(task.id, runId);
      this.invalidateRunCache(runId);
      if (!moved) this.background.start(task.id, runId, at);
      return this.background.task(task.id);
    });
  }

  nextBackgroundTask() {
    return this.background.nextTask();
  }

  queuedBackgroundTasks(limit = 32) {
    return this.background.queuedTasks(limit);
  }

  requeueTaskWithFeedback(id: string, feedback: string) {
    return this.transaction(() => this.background.requeueWithFeedback(id, feedback, Date.now()));
  }

  reassignBackgroundTask(id: string, assigneeAgentId: string, feedback?: string) {
    return this.transaction(() => this.background.reassignTask(id, assigneeAgentId, feedback, Date.now()));
  }

  skipBackgroundTask(id: string, note: string) {
    return this.transaction(() => this.background.markSkipped(id, note, Date.now()));
  }

  markTaskEscalated(id: string, reason: string) {
    return this.transaction(() => this.background.markEscalated(id, reason, Date.now()));
  }

  updateMatterMeta(
    rootTaskId: string,
    patch: Parameters<BackgroundStore["updateMatterMeta"]>[1],
  ) {
    return this.transaction(() => this.background.updateMatterMeta(rootTaskId, patch, Date.now()));
  }

  markMatterViewed(taskOrRootId: string, at = Date.now()): MatterSummary | undefined {
    return this.transaction(() => {
      const updated = this.background.markMatterViewed(taskOrRootId, at);
      return updated ? this.buildMatterSummary(updated, true) : undefined;
    });
  }

  setMatterDisposition(
    taskOrRootId: string,
    disposition: MatterDisposition,
    opts?: {
      waitingMeta?: MatterWaitingMeta | null;
      bossSummary?: string | null;
      at?: number;
    },
  ): MatterSummary {
    const at = opts?.at ?? Date.now();
    return this.transaction(() => {
      const target = this.background.task(taskOrRootId);
      const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
      const root = rootId === target.id ? target : this.background.task(rootId);
      const patch: Parameters<BackgroundStore["updateMatterMeta"]>[1] = {
        disposition,
        ...(opts?.bossSummary !== undefined ? { bossSummary: opts.bossSummary } : {}),
        ...(disposition !== "closed" && root.matterPhase === "cancelled"
          ? { matterPhase: "interrupted" as const }
          : {}),
        ...(disposition === "closed" && root.matterPhase === "stopped"
          ? { matterPhase: "completed" as const }
          : {}),
      };
      if (disposition === "waiting") {
        patch.waitingMeta = opts?.waitingMeta ?? { setAt: at };
        patch.closedAt = null;
      } else if (disposition === "closed") {
        patch.waitingMeta = null;
        patch.closedAt = at;
      } else if (disposition === "needs_action") {
        patch.waitingMeta = null;
        patch.closedAt = null;
        patch.lastDeliveredAt = at;
      } else {
        patch.waitingMeta = null;
        patch.closedAt = null;
      }
      const updated = this.background.updateMatterMeta(rootId, patch, at);
      if (!updated) throw new Error("找不到这项任务。");
      if (disposition === "closed") {
        this.workspace.dismissInboxItem(`inbox:matter:${rootId}`, at);
      }
      return this.buildMatterSummary(updated, true);
    });
  }

  listWaitingMatters(orgId?: string): BackgroundTask[] {
    return this.background.listWaitingMatters(orgId);
  }

  recomputeMatterProgress(rootTaskId: string) {
    return this.transaction(() => this.background.recomputeMatterProgress(rootTaskId, Date.now()));
  }

  incrementMatterRecoveryAttempts(rootTaskId: string) {
    return this.transaction(() => this.background.incrementRecoveryAttempts(rootTaskId, Date.now()));
  }

  listSubtasksForMatter(rootTaskId: string, includeInternal = false) {
    return this.background.listSubtasksForMatter(rootTaskId, includeInternal).map((t) => this.withTaskResults(t, true));
  }

  listFollowupsForMatter(rootTaskId: string, preview = false) {
    return this.background.listFollowupsForMatter(rootTaskId).map((t) => this.withTaskResults(t, preview));
  }

  hasRunningFollowup(rootTaskId: string) {
    return this.background.hasRunningFollowup(rootTaskId);
  }

  hasActiveMatterTurn(rootTaskId: string) {
    return this.background.hasActiveMatterTurn(rootTaskId);
  }

  hasActiveMatterAgentTurn(rootTaskId: string, agentId: string) {
    return this.background.hasActiveMatterAgentTurn(rootTaskId, agentId);
  }

  hasActiveFollowupOrRecovery(rootTaskId: string) {
    return this.background.hasActiveFollowupOrRecovery(rootTaskId);
  }

  hasActiveRecovery(rootTaskId: string, excludeTaskId?: string, failedTaskId?: string) {
    return this.background.hasActiveRecovery(rootTaskId, excludeTaskId, failedTaskId);
  }

  listActiveRecoveries(rootTaskId: string, failedTaskId?: string, excludeTaskId?: string) {
    return this.background.listActiveRecoveries(rootTaskId, failedTaskId, excludeTaskId);
  }

  hasDispatchedRelayChildSince(
    rootTaskId: string,
    parentTaskId: string,
    sinceAt: number,
    opts?: { includeInterrupted?: boolean },
  ) {
    return this.background.hasDispatchedRelayChildSince(rootTaskId, parentTaskId, sinceAt, opts);
  }

  supersedeInterruptedTask(id: string, nextStatus: "completed" | "stopped" = "stopped"): boolean {
    const at = Date.now();
    return this.transaction(() => {
      const task = this.background.findTask(id);
      if (!task || task.status !== "interrupted") return false;
      const updated = this.background.supersedeInterruptedTask(id, nextStatus, at);
      if (updated && task.rootTaskId && task.rootTaskId !== task.id && task.taskKind === "subtask") {
        this.background.recomputeMatterProgress(task.rootTaskId, at);
      }
      return updated;
    });
  }

  getRunCreatedAt(runId: string): number | undefined {
    const row = this.db.prepare("SELECT created_at AS createdAt FROM runs WHERE id = ?").get(runId) as
      | { createdAt?: number }
      | undefined;
    return typeof row?.createdAt === "number" && Number.isFinite(row.createdAt) ? row.createdAt : undefined;
  }

  hasActiveReviews(rootTaskId: string, excludeTaskId?: string) {
    return this.background.hasActiveReviews(rootTaskId, excludeTaskId);
  }

  cancelQueuedRecoveries(rootTaskId: string, reason: string, failedTaskId?: string) {
    return this.transaction(() => this.background.cancelQueuedRecoveries(rootTaskId, reason, Date.now(), failedTaskId));
  }

  hasActiveMatterWork(rootTaskId: string, excludeTaskIds?: string | readonly string[]) {
    return this.background.hasActiveMatterWork(rootTaskId, excludeTaskIds);
  }

  hasActiveChildWork(rootTaskId: string, excludeTaskId?: string) {
    return this.background.hasActiveChildWork(rootTaskId, excludeTaskId);
  }

  hasBlockedQueuedSubtask(rootTaskId: string) {
    return this.background.hasBlockedQueuedSubtask(rootTaskId);
  }

  private resolveIdleMatterPhase(task: BackgroundTask, pendingDecisionCount: number): MatterPhase {
    if (pendingDecisionCount > 0 && task.matterPhase !== "cancelled") return "needs_boss";
    const blocked = this.background.hasBlockedQueuedSubtask(task.id);
    if (blocked.blocked) {
      return !blocked.hasFailed && blocked.hasInterrupted ? "interrupted" : "needs_boss";
    }
    if (task.status === "completed") return "completed";
    const hasCompletedFollowup = Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ? AND id != ? AND task_kind = 'followup' AND status = 'completed'
      LIMIT 1`).get(task.id, task.id));
    if (hasCompletedFollowup) return "completed";
    if (task.status === "stopped") return "stopped";
    if (task.status === "interrupted") return "interrupted";
    if (task.status === "failed") return "needs_boss";
    return "completed";
  }

  /**
   * Reconcile a single Matter if its `matter_phase` is still an active phase
   * (`triaged` / `planning` / `running` / `recovering` / `finalizing`) even
   * though no running or runnable work remains in its task tree.
   */
  reconcileIdleMatter(rootTaskId: string): BackgroundTask | undefined {
    return this.transaction(() => {
      const matter = this.background.findTask(rootTaskId);
      if (!matter || matter.taskKind !== "matter") return matter;
      const isRawActive = matter.matterPhase === "triaged"
        || matter.matterPhase === "planning"
        || matter.matterPhase === "running"
        || matter.matterPhase === "recovering"
        || matter.matterPhase === "finalizing";
      if (!isRawActive) return matter;
      const activeAsync = this.activeAsyncCommandsResolver?.(matter.id) ?? [];
      const activeSubagents = this.activeAsyncSubagentsResolver?.(matter.id) ?? [];
      const activeWakeups = this.activeWakeupWatchesResolver?.(matter.id) ?? [];
      if (
        this.background.hasActiveMatterWork(matter.id)
        || activeAsync.some((c) => c.wakeOnComplete)
        || activeSubagents.some((s) => s.wakeOnComplete)
        || activeWakeups.some((w) => w.status === "active")
      ) return matter;
      const pendingRow = this.db.prepare(`SELECT COUNT(*) AS n FROM approval_requests
        WHERE (root_task_id = ? OR task_id = ?) AND status = 'pending'`).get(matter.id, matter.id) as { n: number };
      const pendingDecisionCount = Number(pendingRow?.n ?? 0);
      const nextPhase = this.resolveIdleMatterPhase(matter, pendingDecisionCount);
      return this.background.updateMatterMeta(matter.id, {
        matterPhase: nextPhase,
        ...(nextPhase === "completed" && matter.status === "completed" ? { error: null } : {}),
      }, Date.now());
    });
  }

  private static readonly UNKNOWN_RESULT_ERROR = "执行结果未知。";
  private static readonly SUBAGENT_INTERRUPTED_ERROR = "应用或后台服务已重启，后台子代理已中断。";

  private pickSubagentError(...candidates: (string | null | undefined)[]): string {
    for (const candidate of candidates) {
      const trimmed = typeof candidate === "string" ? candidate.trim() : "";
      if (trimmed && trimmed !== AgentStore.UNKNOWN_RESULT_ERROR) return trimmed;
    }
    return AgentStore.SUBAGENT_INTERRUPTED_ERROR;
  }

  /**
   * Reconciles a single subagent tool_executions row belonging to a non-running parent run.
   * Returns true if the row was updated.
   */
  private reconcileSubagentToolRow(
    row: {
      runId: string;
      id: string;
      name: string;
      status: string;
      error: string | null;
      output: string | null;
      runUpdatedAt: number | null;
    },
    now: number,
    stmts: {
      updateFailedWithOutput: ReturnType<DatabaseSync["prepare"]>;
      updateFailedKeepOutput: ReturnType<DatabaseSync["prepare"]>;
      updateCompletedWithOutput: ReturnType<DatabaseSync["prepare"]>;
      updateCompletedPlain: ReturnType<DatabaseSync["prepare"]>;
    },
  ): boolean {
    const payload = parseSubagentProgressPayload(row.output);
    if (payload && payload.status === "running") {
      let maxStepTs = payload.startedAt;
      for (const step of payload.steps) {
        const ts = step.finishedAt ?? step.startedAt;
        if (Number.isFinite(ts) && ts > maxStepTs) maxStepTs = ts;
      }
      const finishedAt = (typeof row.runUpdatedAt === "number" && Number.isFinite(row.runUpdatedAt) && row.runUpdatedAt >= maxStepTs)
        ? row.runUpdatedAt
        : Math.max(maxStepTs, now);
      const resolvedError = this.pickSubagentError(payload.error, row.error);
      const patchedPayload = {
        ...payload,
        status: "failed" as const,
        finishedAt,
        durationMs: Math.max(0, finishedAt - payload.startedAt),
        error: resolvedError,
        steps: payload.steps.map((step) => (
          step.status === "running"
            ? { ...step, status: "failed" as const, finishedAt }
            : step
        )),
      };
      delete patchedPayload.activeLabel;
      stmts.updateFailedWithOutput.run(resolvedError, JSON.stringify(patchedPayload), row.runId, row.id);
      return true;
    }

    if (payload && payload.status === "completed") {
      const needsPayloadCleanup =
        Boolean(payload.error)
        || Boolean(payload.activeLabel)
        || payload.steps.some((step) => step.status === "running");
      const needsSqlSync = row.status !== "completed" || row.error !== null;
      if (!needsPayloadCleanup && !needsSqlSync) return false;
      if (needsPayloadCleanup) {
        let maxStepTs = payload.finishedAt ?? payload.startedAt;
        for (const step of payload.steps) {
          const ts = step.finishedAt ?? step.startedAt;
          if (Number.isFinite(ts) && ts > maxStepTs) maxStepTs = ts;
        }
        const finishedAt = typeof payload.finishedAt === "number" && Number.isFinite(payload.finishedAt)
          ? payload.finishedAt
          : maxStepTs;
        const patchedPayload = {
          ...payload,
          finishedAt,
          durationMs: payload.durationMs > 0 ? payload.durationMs : Math.max(0, finishedAt - payload.startedAt),
          steps: payload.steps.map((step) => (
            step.status === "running"
              ? { ...step, status: "completed" as const, finishedAt }
              : step
          )),
        };
        delete patchedPayload.activeLabel;
        delete patchedPayload.error;
        stmts.updateCompletedWithOutput.run(JSON.stringify(patchedPayload), row.runId, row.id);
      } else {
        stmts.updateCompletedPlain.run(row.runId, row.id);
      }
      return true;
    }

    if (payload && payload.status === "failed") {
      const resolvedError = this.pickSubagentError(payload.error, row.error);
      const needsPayloadPatch =
        payload.error !== resolvedError
        || Boolean(payload.activeLabel)
        || payload.steps.some((step) => step.status === "running");
      const needsSqlSync = row.status !== "failed" || row.error !== resolvedError;
      if (!needsPayloadPatch && !needsSqlSync) return false;
      if (needsPayloadPatch) {
        let maxStepTs = payload.finishedAt ?? payload.startedAt;
        for (const step of payload.steps) {
          const ts = step.finishedAt ?? step.startedAt;
          if (Number.isFinite(ts) && ts > maxStepTs) maxStepTs = ts;
        }
        const finishedAt = typeof payload.finishedAt === "number" && Number.isFinite(payload.finishedAt)
          ? payload.finishedAt
          : Math.max(maxStepTs, now);
        const patchedPayload = {
          ...payload,
          finishedAt,
          durationMs: payload.durationMs > 0 ? payload.durationMs : Math.max(0, finishedAt - payload.startedAt),
          error: resolvedError,
          steps: payload.steps.map((step) => (
            step.status === "running"
              ? { ...step, status: "failed" as const, finishedAt }
              : step
          )),
        };
        delete patchedPayload.activeLabel;
        stmts.updateFailedWithOutput.run(resolvedError, JSON.stringify(patchedPayload), row.runId, row.id);
      } else {
        stmts.updateFailedKeepOutput.run(resolvedError, row.runId, row.id);
      }
      return true;
    }

    if (row.status === "running") {
      stmts.updateFailedKeepOutput.run(this.pickSubagentError(row.error), row.runId, row.id);
      return true;
    }
    if (row.status === "failed" && row.error === AgentStore.UNKNOWN_RESULT_ERROR) {
      stmts.updateFailedKeepOutput.run(AgentStore.SUBAGENT_INTERRUPTED_ERROR, row.runId, row.id);
      return true;
    }
    return false;
  }

  /**
   * Reconciles subagent tool_executions rows for a single crashed parent run before the
   * generic non-subagent tool failure sweep runs.
   */
  private reconcileRunningSubagentRowsForRun(runId: string, at: number) {
    const rows = this.db.prepare(`
      SELECT run_id AS runId, id, name, status, error, output, ? AS runUpdatedAt
      FROM tool_executions
      WHERE run_id = ?
        AND (status = 'running' OR name LIKE '%subagent%' OR output LIKE '%__keylineSubagent%')
    `).all(at, runId) as unknown as {
      runId: string;
      id: string;
      name: string;
      status: string;
      error: string | null;
      output: string | null;
      runUpdatedAt: number | null;
    }[];
    if (rows.length === 0) return;

    const stmts = {
      updateFailedWithOutput: this.db.prepare(
        "UPDATE tool_executions SET status = 'failed', error = ?, output = ? WHERE run_id = ? AND id = ?",
      ),
      updateFailedKeepOutput: this.db.prepare(
        "UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND id = ?",
      ),
      updateCompletedWithOutput: this.db.prepare(
        "UPDATE tool_executions SET status = 'completed', error = NULL, output = ? WHERE run_id = ? AND id = ?",
      ),
      updateCompletedPlain: this.db.prepare(
        "UPDATE tool_executions SET status = 'completed', error = NULL WHERE run_id = ? AND id = ?",
      ),
    };
    for (const row of rows) {
      if (!isSubagentToolName(row.name)) continue;
      this.reconcileSubagentToolRow(row, at, stmts);
    }
  }

  /**
   * Startup self-healing: finalize any orphaned `running` tool_executions rows belonging to
   * already-finished parent runs (e.g. an async cross-engine subagent that was running in memory
   * when the daemon restarted or crashed after its parent turn had already completed).
   */
  private reconcileOrphanRunningToolExecutions(protectedRunIds: ReadonlySet<string>) {
    const orphanRows = this.db.prepare(`
      SELECT te.run_id AS runId, te.id, te.name, te.status, te.error, te.output, r.updated_at AS runUpdatedAt
      FROM tool_executions te
      JOIN runs r ON r.id = te.run_id
      WHERE r.status != 'running'
        AND (
          te.status = 'running'
          OR (
            (te.name LIKE '%subagent%' OR te.output LIKE '%__keylineSubagent%')
            AND (
              te.output LIKE '%running%'
              OR te.output LIKE '%\\u00%'
              OR te.error = '执行结果未知。'
              OR te.output LIKE '%执行结果未知。%'
            )
          )
        )
    `).all() as unknown as {
      runId: string;
      id: string;
      name: string;
      status: string;
      error: string | null;
      output: string | null;
      runUpdatedAt: number | null;
    }[];
    if (orphanRows.length === 0) return;

    const now = Date.now();
    const touchedRunIds = new Set<string>();
    this.transaction(() => {
      const stmts = {
        updateFailedWithOutput: this.db.prepare(
          "UPDATE tool_executions SET status = 'failed', error = ?, output = ? WHERE run_id = ? AND id = ?",
        ),
        updateFailedKeepOutput: this.db.prepare(
          "UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND id = ?",
        ),
        updateCompletedWithOutput: this.db.prepare(
          "UPDATE tool_executions SET status = 'completed', error = NULL, output = ? WHERE run_id = ? AND id = ?",
        ),
        updateCompletedPlain: this.db.prepare(
          "UPDATE tool_executions SET status = 'completed', error = NULL WHERE run_id = ? AND id = ?",
        ),
      };
      const updatePlain = this.db.prepare(
        "UPDATE tool_executions SET status = 'failed', error = COALESCE(error, ?) WHERE run_id = ? AND id = ? AND status = 'running'",
      );
      for (const row of orphanRows) {
        if (protectedRunIds.has(row.runId)) continue;
        if (isSubagentToolName(row.name)) {
          if (this.reconcileSubagentToolRow(row, now, stmts)) {
            touchedRunIds.add(row.runId);
          }
        } else if (row.status === "running") {
          updatePlain.run(AgentStore.UNKNOWN_RESULT_ERROR, row.runId, row.id);
          touchedRunIds.add(row.runId);
        }
      }
    });
    for (const runId of touchedRunIds) {
      this.invalidateRunCache(runId);
    }
  }

  /**
   * Startup self-healing: fix any Matters stuck in an active phase (`running`,
   * `planning`, `triaged`, `recovering`, `finalizing`) with zero live/runnable
   * tasks left (e.g. historical failed/interrupted subtasks superseded by later
   * follow-ups), without perturbing `updated_at` ordering.
   */
  private reconcileStaleActiveMatters() {
    this.transaction(() => {
      const staleCandidates = this.db.prepare(`SELECT id FROM background_tasks
        WHERE task_kind = 'matter'
          AND matter_phase IN ('triaged', 'planning', 'running', 'recovering', 'finalizing')`)
        .all() as { id: string }[];
      for (const { id } of staleCandidates) {
        const matter = this.background.findTask(id);
        if (!matter) continue;
        if (this.background.hasActiveMatterWork(matter.id)) continue;
        const pendingRow = this.db.prepare(`SELECT COUNT(*) AS n FROM approval_requests
          WHERE (root_task_id = ? OR task_id = ?) AND status = 'pending'`).get(matter.id, matter.id) as { n: number };
        const pendingDecisionCount = Number(pendingRow?.n ?? 0);
        const nextPhase = this.resolveIdleMatterPhase(matter, pendingDecisionCount);
        if (nextPhase === "completed" && matter.status === "completed") {
          this.db.prepare(`UPDATE background_tasks
            SET matter_phase = ?, error = NULL
            WHERE id = ?`).run(nextPhase, matter.id);
        } else {
          this.db.prepare(`UPDATE background_tasks
            SET matter_phase = ?
            WHERE id = ?`).run(nextPhase, matter.id);
        }
      }
      // Clear lingering interruption errors on already-completed matters.
      this.db.prepare(`UPDATE background_tasks
        SET error = NULL
        WHERE task_kind = 'matter'
          AND status = 'completed'
          AND matter_phase = 'completed'
          AND error IS NOT NULL`).run();
    });
  }

  /**
   * One-time safe backfill for legacy Matters created before ball-ownership `disposition` existed.
   * Keeps recent un-dismissed completed matters in `needs_action` and moves older/dismissed ones to `closed`.
   */
  private backfillMatterDispositions() {
    this.transaction(() => {
      const legacy = this.db.prepare(`SELECT id, matter_phase AS matterPhase, status, finished_at AS finishedAt, updated_at AS updatedAt
        FROM background_tasks
        WHERE task_kind = 'matter' AND disposition IS NULL`)
        .all() as { id: string; matterPhase: MatterPhase | null; status: string; finishedAt: number | null; updatedAt: number }[];
      if (legacy.length === 0) return;
      const dismissed = this.workspace.listDismissedInboxIds();
      const recentCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const updateStmt = this.db.prepare(`UPDATE background_tasks
        SET disposition = ?, last_delivered_at = ?, closed_at = ?
        WHERE id = ?`);
      for (const row of legacy) {
        const phase = row.matterPhase;
        const ts = row.finishedAt ?? row.updatedAt;
        if (
          phase === "triaged"
          || phase === "planning"
          || phase === "running"
          || phase === "recovering"
          || phase === "finalizing"
        ) {
          updateStmt.run("in_progress", null, null, row.id);
        } else if (phase === "needs_boss" || phase === "interrupted") {
          updateStmt.run("needs_action", row.updatedAt, null, row.id);
        } else if (phase === "completed" || row.status === "completed") {
          const isRecentUnread = ts >= recentCutoff && !dismissed.has(`inbox:matter:${row.id}`);
          if (isRecentUnread) {
            updateStmt.run("needs_action", ts, null, row.id);
          } else {
            updateStmt.run("closed", ts, ts, row.id);
          }
        } else {
          updateStmt.run("closed", ts, ts, row.id);
        }
      }
    });
  }

  private prefetchMatterSummaryBatch(tasks: readonly BackgroundTask[]) {
    const rootIds = [...new Set(tasks.map((t) => t.id))];
    const scope = JSON.stringify(rootIds);
    const pendingDecisionCounts = new Map<string, number>();
    const subtaskStats = new Map<string, { total: number; activeTotal: number; done: number }>();
    const activeMatterIds = new Set<string>();
    const childArtRowsByRoot = new Map<string, { artifactId: string; name: string; createdAt: number; runId: string; attachments: string }[]>();
    const subtasksPreviewByRoot = new Map<string, { id: string; title: string; status: BackgroundTask["status"]; taskKind: TaskKind | null; assigneeAgentId: string | null }[]>();
    const childParticipantsByRoot = new Map<string, { assigneeAgentId: string | null }[]>();
    const mailParticipantsByRoot = new Map<string, { fromAgentId: string | null; toAgentId: string | null; instructionAt: number | null; isUserFollowup: number }[]>();
    const latestDocsByRoot = new Map<string, { id: string; title: string; revision: number; updatedAt: number }[]>();
    const pendingStagedCounts = new Map<string, number>();
    const linkedSignalEntities = rootIds.length > 0
      ? this.signalFlows.findEntitiesByLinkedTargets("matter", rootIds, true)
      : new Map<string, NonNullable<ReturnType<SignalFlowStore["findEntityByLinkedTarget"]>>>();

    if (rootIds.length === 0) {
      return {
        pendingDecisionCounts,
        subtaskStats,
        activeMatterIds,
        childArtRowsByRoot,
        subtasksPreviewByRoot,
        childParticipantsByRoot,
        mailParticipantsByRoot,
        latestDocsByRoot,
        pendingStagedCounts,
        linkedSignalEntities,
      };
    }

    const rootSet = new Set(rootIds);
    const approvalRows = this.db.prepare(`SELECT id, root_task_id AS rootTaskId, task_id AS taskId
      FROM approval_requests
      WHERE status = 'pending'
        AND (root_task_id IN (SELECT value FROM json_each(?)) OR task_id IN (SELECT value FROM json_each(?)))`)
      .all(scope, scope) as { id: string; rootTaskId: string | null; taskId: string | null }[];
    const seenApprovalPerRoot = new Map<string, Set<string>>();
    for (const row of approvalRows) {
      const targets = new Set<string>();
      if (row.rootTaskId && rootSet.has(row.rootTaskId)) targets.add(row.rootTaskId);
      if (row.taskId && rootSet.has(row.taskId)) targets.add(row.taskId);
      for (const rid of targets) {
        let seen = seenApprovalPerRoot.get(rid);
        if (!seen) {
          seen = new Set();
          seenApprovalPerRoot.set(rid, seen);
        }
        seen.add(row.id);
      }
    }
    for (const [rid, seen] of seenApprovalPerRoot) pendingDecisionCounts.set(rid, seen.size);

    const subRows = this.db.prepare(`SELECT root_task_id AS rootId,
      COUNT(*) AS total,
      SUM(CASE WHEN status != 'stopped' THEN 1 ELSE 0 END) AS activeTotal,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
      FROM background_tasks
      WHERE root_task_id IN (SELECT value FROM json_each(?)) AND id != root_task_id AND task_kind = 'subtask'
      GROUP BY root_task_id`).all(scope) as { rootId: string; total: number; activeTotal: number | null; done: number | null }[];
    for (const row of subRows) {
      subtaskStats.set(row.rootId, {
        total: Number(row.total ?? 0),
        activeTotal: Number(row.activeTotal ?? 0),
        done: Number(row.done ?? 0),
      });
    }

    const activeRows = this.db.prepare(`SELECT DISTINCT CASE WHEN t.id IN (SELECT value FROM json_each(?)) THEN t.id ELSE t.root_task_id END AS rootId
      FROM background_tasks t
      WHERE (t.id IN (SELECT value FROM json_each(?)) OR t.root_task_id IN (SELECT value FROM json_each(?)))
        AND (
          t.status = 'running'
          OR (
            t.status = 'queued'
            AND NOT EXISTS (
              SELECT 1 FROM task_dependencies d
              JOIN background_tasks dep ON dep.id = d.depends_on_task_id
              WHERE d.task_id = t.id AND dep.status != 'completed'
            )
          )
        )`).all(scope, scope, scope) as { rootId: string | null }[];
    for (const row of activeRows) {
      if (row.rootId) activeMatterIds.add(row.rootId);
    }

    const artRows = this.db.prepare(`SELECT bt.root_task_id AS rootId, a.id AS artifactId, a.name, a.created_at AS createdAt, a.run_id AS runId, u.attachments AS attachments
      FROM background_tasks bt
      JOIN artifacts a ON a.run_id = bt.run_id
      JOIN runs r ON r.id = a.run_id
      JOIN messages u ON u.id = r.user_id
      WHERE bt.root_task_id IN (SELECT value FROM json_each(?)) AND bt.id != bt.root_task_id AND bt.run_id IS NOT NULL`)
      .all(scope) as { rootId: string; artifactId: string; name: string; createdAt: number; runId: string; attachments: string }[];
    for (const row of artRows) {
      const list = childArtRowsByRoot.get(row.rootId);
      if (list) list.push(row);
      else childArtRowsByRoot.set(row.rootId, [row]);
    }

    const childRows = this.db.prepare(`SELECT root_task_id AS rootId, id, title, status, task_kind AS taskKind,
      assignee_agent_id AS assigneeAgentId
      FROM background_tasks
      WHERE root_task_id IN (SELECT value FROM json_each(?)) AND id != root_task_id
      ORDER BY created_at ASC, rowid ASC`).all(scope) as {
      rootId: string; id: string; title: string; status: BackgroundTask["status"];
      taskKind: TaskKind | null; assigneeAgentId: string | null;
    }[];
    for (const row of childRows) {
      const participants = childParticipantsByRoot.get(row.rootId);
      if (participants) participants.push(row);
      else childParticipantsByRoot.set(row.rootId, [row]);
      if (row.taskKind === "subtask" || row.taskKind === "review") {
        let preview = subtasksPreviewByRoot.get(row.rootId);
        if (!preview) {
          preview = [];
          subtasksPreviewByRoot.set(row.rootId, preview);
        }
        if (preview.length < 24) preview.push(row);
      }
    }

    const mailRows = this.db.prepare(`SELECT root_task_id AS rootId, from_agent_id AS fromAgentId, to_agent_id AS toAgentId,
      CASE WHEN kind = 'boss_instruction' THEN created_at END AS instructionAt,
      CASE WHEN kind = 'boss_instruction' AND from_agent_id IS NULL
        AND CASE WHEN json_valid(metadata_json) THEN COALESCE(json_extract(metadata_json, '$.triggerKind'), '') ELSE '' END
          NOT IN ('async_command_completed', 'async_subagent_completed', 'async_wakeup_triggered', 'signal_flow_wake')
        THEN 1 ELSE 0 END AS isUserFollowup
      FROM agent_mailbox
      WHERE root_task_id IN (SELECT value FROM json_each(?))`).all(scope) as {
      rootId: string; fromAgentId: string | null; toAgentId: string | null; instructionAt: number | null; isUserFollowup: number;
    }[];
    for (const row of mailRows) {
      const list = mailParticipantsByRoot.get(row.rootId);
      if (list) list.push(row);
      else mailParticipantsByRoot.set(row.rootId, [row]);
    }

    const docRows = this.db.prepare(`SELECT root_task_id AS rootId, id, title, current_revision AS revision, updated_at AS updatedAt
      FROM matter_documents
      WHERE root_task_id IN (SELECT value FROM json_each(?)) AND author_type != 'user'
      ORDER BY updated_at DESC`).all(scope) as {
      rootId: string; id: string; title: string; revision: number; updatedAt: number;
    }[];
    for (const row of docRows) {
      const list = latestDocsByRoot.get(row.rootId);
      if (list) list.push(row);
      else latestDocsByRoot.set(row.rootId, [row]);
    }

    const stagedRows = this.db.prepare(`SELECT matter_id AS rootId, COUNT(*) AS cnt
      FROM staged_actions
      WHERE matter_id IN (SELECT value FROM json_each(?)) AND status IN ('staged', 'failed')
      GROUP BY matter_id`).all(scope) as { rootId: string; cnt: number }[];
    for (const row of stagedRows) pendingStagedCounts.set(row.rootId, Number(row.cnt ?? 0));

    return {
      pendingDecisionCounts,
      subtaskStats,
      activeMatterIds,
      childArtRowsByRoot,
      subtasksPreviewByRoot,
      childParticipantsByRoot,
      mailParticipantsByRoot,
      latestDocsByRoot,
      pendingStagedCounts,
      linkedSignalEntities,
    };
  }

  private buildMatterSummaries(tasks: readonly BackgroundTask[], preview = true, omitAttempts = false): MatterSummary[] {
    if (tasks.length === 0) return [];
    if (tasks.length === 1) return [this.buildMatterSummary(tasks[0]!, preview, omitAttempts)];
    const batch = this.prefetchMatterSummaryBatch(tasks);
    return tasks.map((t) => this.buildMatterSummary(t, preview, omitAttempts, batch));
  }

  private buildMatterSummary(
    task: BackgroundTask,
    preview = true,
    omitAttempts = false,
    batch?: ReturnType<AgentStore["prefetchMatterSummaryBatch"]>,
  ): MatterSummary {
    const enriched = this.withTaskResults(task, preview, omitAttempts);
    const isSavedWork = this.background.taskRequestId(enriched.id)?.startsWith("saved-work:");
    const resolvedOwner = enriched.assigneeAgentId
      ? this.workspace.findResolvedAgent(enriched.assigneeAgentId, enriched.orgId)
      : (isSavedWork ? undefined : this.workspace.findPrimaryPartner(enriched.orgId));
    const ownerAgentId = resolvedOwner?.id
      ?? (isSavedWork ? "" : (enriched.assigneeAgentId ?? this.workspace.findPrimaryPartner()?.id ?? DEFAULT_AGENT_ID));
    const pendingDecisionCount = batch
      ? (batch.pendingDecisionCounts.get(task.id) ?? 0)
      : Number((this.db.prepare(`SELECT COUNT(*) AS n FROM approval_requests
          WHERE (root_task_id = ? OR task_id = ?) AND status = 'pending'`).get(task.id, task.id) as { n: number })?.n ?? 0);
    const subRow = batch
      ? batch.subtaskStats.get(task.id)
      : (this.db.prepare(`SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status != 'stopped' THEN 1 ELSE 0 END) AS activeTotal,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
          FROM background_tasks
          WHERE root_task_id = ? AND id != ? AND task_kind = 'subtask'`).get(task.id, task.id) as {
          total: number;
          activeTotal: number | null;
          done: number | null;
        });
    const subtaskCount = Number(subRow?.total ?? 0);
    const activeSubtaskCount = Number(subRow?.activeTotal ?? 0);
    const completedSubtaskCount = Number(subRow?.done ?? 0);
    const activeAsyncCommands = this.activeAsyncCommandsResolver?.(task.id) ?? [];
    const hasWakeAsyncCommands = activeAsyncCommands.some((c) => c.wakeOnComplete);
    const activeAsyncSubagents = this.activeAsyncSubagentsResolver?.(task.id) ?? [];
    const hasWakeAsyncSubagents = activeAsyncSubagents.some((s) => s.wakeOnComplete);
    const activeWakeupWatches = this.activeWakeupWatchesResolver?.(task.id) ?? [];
    const hasActiveWakeupWatches = activeWakeupWatches.some((w) => w.status === "active");
    const hasDbLiveWork = batch
      ? batch.activeMatterIds.has(task.id)
      : this.background.hasActiveMatterWork(task.id);
    const hasLiveWork = hasDbLiveWork || hasWakeAsyncCommands || hasWakeAsyncSubagents || hasActiveWakeupWatches;
    const rawPhase = enriched.matterPhase;
    const normalizedRawPhase: MatterPhase | undefined = rawPhase === "planning" || rawPhase === "triaged"
      ? "running"
      : rawPhase;
    const isRawActivePhase = normalizedRawPhase === "running"
      || normalizedRawPhase === "recovering"
      || normalizedRawPhase === "finalizing";
    const matterPhase: MatterPhase = (
      pendingDecisionCount > 0 && normalizedRawPhase !== "cancelled"
    )
      ? "needs_boss"
      : ((hasWakeAsyncCommands || hasWakeAsyncSubagents || hasActiveWakeupWatches) && normalizedRawPhase !== "cancelled")
        ? (isRawActivePhase ? normalizedRawPhase : "running")
        : (!hasLiveWork && (!normalizedRawPhase || isRawActivePhase))
          ? this.resolveIdleMatterPhase(enriched, pendingDecisionCount)
          : (normalizedRawPhase ?? (
            enriched.status === "completed" ? "completed"
              : enriched.status === "stopped" ? (enriched.disposition === "closed" ? "cancelled" : "stopped")
              : enriched.status === "failed" ? "needs_boss"
              : enriched.status === "interrupted" ? "interrupted"
              : "running"
          ));
    const progressTotal = activeSubtaskCount > 0
      ? activeSubtaskCount
      : (subtaskCount > 0 ? 1 : (enriched.progressTotal ?? 1));
    const progressDone = activeSubtaskCount > 0
      ? completedSubtaskCount
      : (subtaskCount > 0
        ? (enriched.status === "completed" ? 1 : 0)
        : (enriched.progressDone ?? (enriched.status === "completed" ? progressTotal : 0)));

    const artifactIds = new Set<string>();
    let latestArtifact: Pick<Artifact, "id" | "name" | "createdAt"> | undefined;
    for (const art of enriched.result?.artifacts ?? []) {
      artifactIds.add(art.id);
      if (!latestArtifact || art.createdAt >= latestArtifact.createdAt) latestArtifact = art;
    }
    const childArtRows = batch
      ? (batch.childArtRowsByRoot.get(task.id) ?? [])
      : (this.db.prepare(`SELECT a.id AS artifactId, a.name, a.created_at AS createdAt, a.run_id AS runId, u.attachments AS attachments
          FROM artifacts a
          JOIN runs r ON r.id = a.run_id
          JOIN messages u ON u.id = r.user_id
          WHERE a.run_id IN (
            SELECT run_id FROM background_tasks
            WHERE root_task_id = ? AND id != ? AND run_id IS NOT NULL
          )`).all(task.id, task.id) as { artifactId: string; name: string; createdAt: number; runId: string; attachments: string }[]);
    if (childArtRows.length > 0) {
      const inputIdsByRun = new Map<string, Set<string>>();
      for (const row of childArtRows) {
        let inputs = inputIdsByRun.get(row.runId);
        if (!inputs) {
          inputs = new Set(unpack<Artifact[]>(row.attachments).map(({ id }) => id));
          inputIdsByRun.set(row.runId, inputs);
        }
        if (!inputs.has(row.artifactId)) {
          artifactIds.add(row.artifactId);
          if (!latestArtifact || row.createdAt >= latestArtifact.createdAt) {
            latestArtifact = { id: row.artifactId, name: row.name, createdAt: row.createdAt };
          }
        }
      }
    }

    const fallbackSummary = (() => {
      if (pendingDecisionCount > 0) return "执行暂停，等待你的授权或确认后继续";
      if (matterPhase === "needs_boss") return "任务遇到阻塞，待你确认处理方式";
      if (matterPhase === "recovering") return "负责人正在排查内部异常并重新调度";
      if (matterPhase === "completed") {
        const excerpt = extractReadableSummary(enriched.result?.text, 140);
        return excerpt || "已全部完成并整理最终交付";
      }
      if (matterPhase === "stopped") return "已停止当前回复，可继续补充或重试";
      if (matterPhase === "interrupted") return enriched.error || "应用关闭或重启导致任务中断，已有进展已保留，可重启继续";
      if (matterPhase === "cancelled") return "已按你的指令终止该事项";
      if (matterPhase === "finalizing") return "所有子步骤已完成，负责人正在汇总交付";
      if (!hasDbLiveWork && hasWakeAsyncSubagents) {
        const wakeSubagents = activeAsyncSubagents.filter((s) => s.wakeOnComplete);
        return wakeSubagents.length === 1
          ? `正在后台执行 ${wakeSubagents[0]!.providerName} 子代理：${wakeSubagents[0]!.title}（完成后自动续跑）`
          : `正在后台执行 ${wakeSubagents.length} 个跨引擎子代理（完成后自动续跑）`;
      }
      if (!hasDbLiveWork && hasWakeAsyncCommands) {
        const wakeJobs = activeAsyncCommands.filter((c) => c.wakeOnComplete);
        return wakeJobs.length === 1
          ? `正在后台执行命令：${wakeJobs[0]!.label}（完成后自动续跑）`
          : `正在后台执行 ${wakeJobs.length} 项命令（完成后自动续跑）`;
      }
      if (!hasDbLiveWork && hasActiveWakeupWatches) {
        const activeWatches = activeWakeupWatches.filter((w) => w.status === "active");
        if (activeWatches.length === 1) {
          const only = activeWatches[0]!;
          const activeTriggerCount = (only.triggers ?? []).filter((t) => t.status === "active").length;
          return activeTriggerCount > 1
            ? `等待唤醒中：${only.label}（${activeTriggerCount} 路监听，命中后自动续跑）`
            : `等待唤醒中：${only.label}（命中后自动续跑）`;
        }
        return `等待唤醒中（${activeWatches.length} 项监听，命中后自动续跑）`;
      }
      if (activeSubtaskCount > 0) return `已完成 ${progressDone}/${progressTotal} 项内部协作步骤`;
      return "负责人正在推进执行";
    })();

    const cleanBossSummary = extractReadableSummary(enriched.bossSummary, 140);

    const subtasksPreview = (batch
      ? (batch.subtasksPreviewByRoot.get(task.id) ?? [])
      : (this.db.prepare(`SELECT id, title, status, task_kind AS taskKind, assignee_agent_id AS assigneeAgentId
          FROM background_tasks
          WHERE root_task_id = ? AND id != ? AND task_kind IN ('subtask', 'review')
          ORDER BY created_at ASC, rowid ASC LIMIT 24`).all(task.id, task.id) as {
          id: string; title: string; status: BackgroundTask["status"]; taskKind: TaskKind | null; assigneeAgentId: string | null;
        }[])).map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      ...(row.taskKind ? { taskKind: row.taskKind } : {}),
      ...(row.assigneeAgentId ? { assigneeAgentId: row.assigneeAgentId } : {}),
    }));

    const collaboratorSet = new Set<string>();
    const childParticipants = batch
      ? (batch.childParticipantsByRoot.get(task.id) ?? [])
      : (this.db.prepare(`SELECT assignee_agent_id AS assigneeAgentId
          FROM background_tasks
          WHERE root_task_id = ? AND id != ?`).all(task.id, task.id) as {
          assigneeAgentId: string | null;
        }[]);
    for (const row of childParticipants) {
      if (row.assigneeAgentId && row.assigneeAgentId !== ownerAgentId) collaboratorSet.add(row.assigneeAgentId);
    }
    let turnStartedAt = task.createdAt;
    let userIntervened = false;
    const mailParticipants = batch
      ? (batch.mailParticipantsByRoot.get(task.id) ?? [])
      : (this.db.prepare(`SELECT from_agent_id AS fromAgentId, to_agent_id AS toAgentId,
          CASE WHEN kind = 'boss_instruction' THEN created_at END AS instructionAt,
          CASE WHEN kind = 'boss_instruction' AND from_agent_id IS NULL
            AND CASE WHEN json_valid(metadata_json) THEN COALESCE(json_extract(metadata_json, '$.triggerKind'), '') ELSE '' END
              NOT IN ('async_command_completed', 'async_subagent_completed', 'async_wakeup_triggered', 'signal_flow_wake')
            THEN 1 ELSE 0 END AS isUserFollowup
          FROM agent_mailbox
          WHERE root_task_id = ?`).all(task.id) as {
          fromAgentId: string | null; toAgentId: string | null; instructionAt: number | null; isUserFollowup: number;
        }[]);
    for (const row of mailParticipants) {
      if (row.instructionAt) turnStartedAt = Math.max(turnStartedAt, row.instructionAt);
      if (row.isUserFollowup) userIntervened = true;
      if (row.fromAgentId && row.fromAgentId !== ownerAgentId) collaboratorSet.add(row.fromAgentId);
      if (row.toAgentId && row.toAgentId !== ownerAgentId) collaboratorSet.add(row.toAgentId);
    }

    const effectiveMatterPhase: MatterPhase = pendingDecisionCount > 0 && matterPhase !== "completed" && matterPhase !== "cancelled"
      ? "needs_boss"
      : matterPhase;
    const isEffectiveActive = effectiveMatterPhase === "triaged"
      || effectiveMatterPhase === "planning"
      || effectiveMatterPhase === "running"
      || effectiveMatterPhase === "recovering"
      || effectiveMatterPhase === "finalizing";
    const interactionState: MatterInteractionState = effectiveMatterPhase === "cancelled"
      ? "closed"
      : pendingDecisionCount > 0
        ? "awaiting_approval"
        : isEffectiveActive
          ? "in_progress"
          : enriched.disposition === "closed"
            ? "closed"
            : enriched.disposition === "waiting"
              ? "waiting"
              : "needs_review";
    const resolvedDisposition: MatterDisposition = interactionState === "awaiting_approval" || interactionState === "needs_review"
      ? "needs_action"
      : interactionState;

    // A text-only follow-up must not advertise a previous turn's file as a new result.
    // Only read indexed metadata of the most recent document, never its full contents.
    let latestDeliverable: MatterSummary["latestDeliverable"];
    if (interactionState === "needs_review" && effectiveMatterPhase === "completed") {
      const doc = batch
        ? (batch.latestDocsByRoot.get(task.id) ?? []).find((d) => d.updatedAt >= turnStartedAt)
        : (this.db.prepare(`SELECT id, title, current_revision AS revision, updated_at AS updatedAt
            FROM matter_documents WHERE root_task_id = ? AND updated_at >= ? AND author_type != 'user'
            ORDER BY updated_at DESC LIMIT 1`).get(task.id, turnStartedAt) as
            { id: string; title: string; revision: number; updatedAt: number } | undefined);
      if (doc && (!latestArtifact || doc.updatedAt > latestArtifact.createdAt)) {
        latestDeliverable = { kind: "document", id: doc.id, title: doc.title, revision: doc.revision };
      } else if (latestArtifact && latestArtifact.createdAt >= turnStartedAt) {
        latestDeliverable = { kind: "artifact", id: latestArtifact.id, name: latestArtifact.name };
      }
    }

    const pendingStagedActionCount = batch
      ? (batch.pendingStagedCounts.get(task.id) ?? 0)
      : this.stagedActions.list({
          matterId: task.id,
          status: ["staged", "failed"],
          limit: 50,
        }).length;
    const linkedSignalEntity = batch
      ? batch.linkedSignalEntities.get(task.id)
      : this.signalFlows.findEntityByLinkedTarget("matter", task.id, true);
    const linkedFlow = linkedSignalEntity?.flowId ? this.signalFlows.getFlow(linkedSignalEntity.flowId) : undefined;
    const resolvedTask = linkedSignalEntity?.flowId
      && (!enriched.automationSource
        || (enriched.automationSource.kind === "signal_flow" && enriched.automationSource.ruleId !== linkedSignalEntity.flowId))
      ? { ...enriched, automationSource: { kind: "signal_flow" as const, ruleId: linkedSignalEntity.flowId } }
      : enriched;
    const rawAutomationSource = resolvedTask.automationSource
      ?? (resolvedTask.scheduleId ? { kind: "schedule" as const, ruleId: resolvedTask.scheduleId } : undefined);
    let automationOrigin: MatterAutomationOrigin | undefined;
    if (rawAutomationSource && !linkedSignalEntity) {
      if (rawAutomationSource.kind === "schedule") {
        const schedRow = this.db.prepare(
          `SELECT title, cadence, starts_at AS startsAt, enabled FROM task_schedules WHERE id = ?`,
        ).get(rawAutomationSource.ruleId) as {
          title: string; cadence: TaskScheduleCadence; startsAt: number; enabled: number;
        } | undefined;
        automationOrigin = {
          kind: "schedule",
          ruleId: rawAutomationSource.ruleId,
          ...(schedRow?.title ? { ruleTitle: schedRow.title } : {}),
          ...(schedRow ? {
            scheduleCadence: schedRow.cadence,
            scheduleStartsAt: schedRow.startsAt,
            scheduleEnabled: Boolean(schedRow.enabled),
          } : { ruleDeleted: true }),
          triggeredAt: enriched.scheduledAt ?? enriched.createdAt,
        };
      } else if (rawAutomationSource.kind === "watcher") {
        const watchRow = this.db.prepare(
          `SELECT title, folder_path AS folderPath FROM folder_watchers WHERE id = ?`,
        ).get(rawAutomationSource.ruleId) as { title: string; folderPath: string } | undefined;
        automationOrigin = {
          kind: "watcher",
          ruleId: rawAutomationSource.ruleId,
          ...(watchRow?.title ? { ruleTitle: watchRow.title } : {}),
          ...(watchRow?.folderPath ? { ruleTarget: watchRow.folderPath } : {}),
          ...(!watchRow ? { ruleDeleted: true } : {}),
          triggeredAt: enriched.createdAt,
        };
      } else if (rawAutomationSource.kind === "github_watcher") {
        const ghRow = this.db.prepare(
          `SELECT title, repo FROM github_watchers WHERE id = ?`,
        ).get(rawAutomationSource.ruleId) as { title: string; repo: string } | undefined;
        automationOrigin = {
          kind: "github_watcher",
          ruleId: rawAutomationSource.ruleId,
          ...(ghRow?.title ? { ruleTitle: ghRow.title } : {}),
          ...(ghRow?.repo ? { ruleTarget: ghRow.repo } : {}),
          ...(!ghRow ? { ruleDeleted: true } : {}),
          triggeredAt: enriched.createdAt,
        };
      } else {
        const flow = this.signalFlows.getFlow(rawAutomationSource.ruleId);
        automationOrigin = {
          kind: "signal_flow",
          ruleId: rawAutomationSource.ruleId,
          ...(flow?.title ? { ruleTitle: flow.title } : {}),
          ...(!flow ? { ruleDeleted: true } : {}),
          triggeredAt: enriched.createdAt,
        };
      }
    }

    return {
      task: resolvedTask,
      ...(resolvedTask.matterRole ? { matterRole: resolvedTask.matterRole } : {}),
      ...(resolvedTask.sourceMatterId ? { sourceMatterId: resolvedTask.sourceMatterId } : {}),
      ownerAgentId,
      collaboratorIds: [...collaboratorSet],
      matterPhase: effectiveMatterPhase,
      disposition: resolvedDisposition,
      interactionState,
      ...(enriched.lastDeliveredAt !== undefined ? { lastDeliveredAt: enriched.lastDeliveredAt } : {}),
      ...(enriched.lastViewedAt !== undefined ? { lastViewedAt: enriched.lastViewedAt } : {}),
      ...(enriched.closedAt !== undefined ? { closedAt: enriched.closedAt } : {}),
      ...(enriched.waitingMeta ? { waitingMeta: enriched.waitingMeta } : {}),
      ...(enriched.workingLedger ? { workingLedger: enriched.workingLedger } : {}),
      ...(enriched.executionPlan ? { executionPlan: enriched.executionPlan } : {}),
      progressDone,
      progressTotal,
      bossSummary: cleanBossSummary || fallbackSummary,
      pendingDecisionCount,
      subtaskCount,
      artifactCount: artifactIds.size,
      ...(latestDeliverable ? { latestDeliverable } : {}),
      ...(subtasksPreview.length ? { subtasksPreview } : {}),
      hasActiveTaskWork: hasDbLiveWork,
      ...(activeAsyncCommands.length > 0 ? { activeAsyncCommands } : {}),
      ...(activeAsyncSubagents.length > 0 ? { activeAsyncSubagents } : {}),
      ...(activeWakeupWatches.length > 0 ? { activeWakeupWatches } : {}),
      ...(pendingStagedActionCount > 0 ? { pendingStagedActionCount } : {}),
      ...(userIntervened ? { userIntervened: true } : {}),
      ...(automationOrigin ? { automationOrigin } : {}),
      ...(linkedSignalEntity ? {
        signalOrigin: {
          ...(linkedSignalEntity.flowId ? { flowId: linkedSignalEntity.flowId } : {}),
          ...(linkedFlow?.title ? { flowTitle: linkedFlow.title } : {}),
          sourceId: linkedSignalEntity.sourceId,
          ...(linkedSignalEntity.sourceKind ? { sourceKind: linkedSignalEntity.sourceKind } : {}),
          entityKey: linkedSignalEntity.entityKey,
          ...(linkedSignalEntity.sourceUrl ? { sourceUrl: linkedSignalEntity.sourceUrl } : {}),
          ...(linkedSignalEntity.title ? { title: linkedSignalEntity.title } : {}),
          ...(linkedSignalEntity.originRef ? { originRef: linkedSignalEntity.originRef } : {}),
        },
      } : {}),
    };
  }

  listMatters(filter: MatterListFilter = {}): MatterSummary[] {
    return this.buildMatterSummaries(this.background.listMatters(filter), true);
  }

  listAutomationMatters(filter: {
    orgId?: string;
    projectId?: string;
    ruleKind?: AutomationRuleKind;
    ruleId?: string;
    limit?: number;
    page?: { after?: AutomationTaskCursor };
  } = {}): MatterSummary[] {
    return this.buildMatterSummaries(this.background.listAutomationMatters(filter), true);
  }

  setMatterProject(taskOrRootId: string, projectId: string | null): MatterSummary {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const rootTask = this.background.task(rootId);
    const cleanProjectId = projectId && projectId.trim() ? projectId.trim() : null;
    if (cleanProjectId) {
      const project = this.workspace.getProject(cleanProjectId);
      if (rootTask.orgId && project.orgId !== rootTask.orgId) {
        throw new Error("只能将任务移动到同一组织下的项目。");
      }
    }
    const updated = this.background.setMatterProject(rootId, cleanProjectId);
    if (!updated) throw new Error("找不到这项任务。");
    return this.buildMatterSummary(updated, true);
  }

  private changeMatterOwner(root: BackgroundTask, ownerAgentId: string): BackgroundTask {
    if (root.taskKind !== "matter") throw new Error("只能更新主任务的执行伙伴。");
    const previousOwnerId = root.assigneeAgentId;
    const owner = this.workspace.findAgent(ownerAgentId);
    const orgId = root.orgId ?? this.workspace.getChannel(root.channelId ?? DEFAULT_CHANNEL_ID).orgId;
    if (!owner || owner.archived || owner.orgId !== orgId) {
      throw new Error("请选择当前工作空间可用的伙伴。");
    }
    if (previousOwnerId === owner.id) return root;

    const at = Date.now();
    const updated = this.background.setMatterOwner(root, owner.id, at);
    // A user's explicit recipient and turns already started keep their original partner.
    const moved = this.db.prepare(`UPDATE background_tasks SET assignee_agent_id = ?, updated_at = MAX(updated_at, ?)
      WHERE root_task_id = ? AND status = 'queued' AND task_kind = 'followup' AND assignee_agent_id = ?
        AND id IN (SELECT json_extract(metadata_json, '$.followupTaskId') FROM agent_mailbox
          WHERE root_task_id = ? AND kind = 'boss_instruction' AND json_extract(metadata_json, '$.followMatterOwner') = 1)
      RETURNING id`).all(owner.id, at, root.id, previousOwnerId ?? null, root.id) as { id: string }[];
    if (moved.length) {
      this.db.prepare(`UPDATE agent_mailbox SET to_agent_id = ? WHERE root_task_id = ? AND kind = 'boss_instruction'
        AND json_extract(metadata_json, '$.followupTaskId') IN (SELECT value FROM json_each(?))`)
        .run(owner.id, root.id, JSON.stringify(moved.map(({ id }) => id)));
    }
    return updated;
  }

  setMatterOwner(taskId: string, ownerAgentId: string): MatterSummary {
    return this.transaction(() => {
      const task = this.background.task(taskId);
      const rootId = task.taskKind === "matter" ? task.id : (task.rootTaskId ?? task.id);
      const root = rootId === task.id ? task : this.background.task(rootId);
      const updated = this.changeMatterOwner(root, ownerAgentId);
      const previousOwnerId = root.assigneeAgentId;
      if (previousOwnerId !== ownerAgentId) {
        const nextOwner = this.workspace.getAgent(ownerAgentId);
        this.workspace.sendMail({
          channelId: root.channelId ?? DEFAULT_CHANNEL_ID,
          taskId: root.id,
          rootTaskId: root.id,
          ...(previousOwnerId && this.workspace.findAgent(previousOwnerId) ? { fromAgentId: previousOwnerId } : {}),
          toAgentId: ownerAgentId,
          kind: "handoff",
          subject: `负责人已更换为「${nextOwner.name}」`,
          body: "用户更换了任务负责人。",
          metadata: { systemNotice: "matter_owner_changed", ownerChangeSource: "user" },
        });
      }
      return this.buildMatterSummary(updated, true);
    });
  }

  setMatterSafetyMode(taskOrRootId: string, mode: ExecutionSafetyMode | null): MatterSummary {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const updated = this.background.setMatterSafetyMode(rootId, mode);
    if (!updated) throw new Error("找不到这项任务。");
    return this.buildMatterSummary(updated, true);
  }

  setMatterReasoningEffort(taskOrRootId: string, effort: ReasoningEffortLevel | null): MatterSummary {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const updated = this.background.setMatterReasoningEffort(rootId, effort);
    if (!updated) throw new Error("找不到这项任务。");
    return this.buildMatterSummary(updated, true);
  }

  setMatterRuntime(
    taskOrRootId: string,
    patch: {
      runtimeProviderId?: string | null;
      runtimeModel?: string | null;
      reasoningEffort?: ReasoningEffortLevel | null;
      runtimeRoutingMeta?: import("./protocol.ts").RuntimeRoutingMeta | null;
    },
  ): MatterSummary {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const updated = this.background.setMatterRuntime(rootId, patch);
    if (!updated) throw new Error("找不到这项任务。");
    return this.buildMatterSummary(updated, true);
  }

  setMatterWorkspacePath(taskOrRootId: string, workspacePath: string | null): MatterSummary {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const cleanPath = workspacePath && workspacePath.trim() ? resolve(workspacePath.trim()) : null;
    if (cleanPath) {
      if (!existsSync(cleanPath)) {
        throw new Error(`目标工作区目录不存在：${cleanPath}`);
      }
      if (!statSync(cleanPath).isDirectory()) {
        throw new Error(`目标路径不是目录：${cleanPath}`);
      }
    }
    const updated = this.background.setMatterWorkspacePath(rootId, cleanPath);
    if (!updated) throw new Error("找不到这项任务。");
    return this.buildMatterSummary(updated, true);
  }

  renameMatter(taskOrRootId: string, title: string): MatterSummary {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const cleanTitle = boundText(title.trim(), 240);
    if (!cleanTitle) throw new Error("任务标题不能为空。");
    const updated = this.background.renameMatter(rootId, cleanTitle);
    if (!updated) throw new Error("找不到这项任务。");
    return this.buildMatterSummary(updated, true);
  }

  applyAutoGeneratedMatterTitle(taskOrRootId: string, title: string): BackgroundTask | undefined {
    const target = this.background.findTask(taskOrRootId);
    if (!target) return undefined;
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const cleanTitle = boundText(title.trim(), 240);
    if (!cleanTitle) return undefined;
    return this.background.applyAutoGeneratedMatterTitle(rootId, cleanTitle);
  }

  /** Read the entire turn index without fetching earlier pages, execution prompts or traces. */
  getMatterNavigation(taskOrRootId: string): MatterNavigation {
    const target = this.db.prepare(`SELECT CASE WHEN task_kind = 'matter' THEN id ELSE root_task_id END AS rootId
      FROM background_tasks WHERE id = ?`).get(taskOrRootId);
    if (typeof target?.rootId !== "string") throw new Error("找不到这项任务。");
    const rootId = target.rootId;
    const root = this.background.task(rootId);
    if (root.taskKind !== "matter") throw new Error("找不到这项任务。");

    // Only the original instruction belongs in a preview. A follow-up's task text
    // is an execution prompt and can include the entire previous conversation.
    const rows = this.db.prepare(`SELECT t.id, t.status, t.created_at AS createdAt, t.updated_at AS updatedAt,
      t.finished_at AS finishedAt, t.attachments, t.error = '已取消排队' AS cancelled,
      r.id AS runId, r.status AS runStatus, r.created_at AS startedAt, r.updated_at AS runUpdatedAt,
      r.error AS runError, substr(a.text, 1, ?) AS reply
      FROM background_tasks t LEFT JOIN runs r ON r.id = t.run_id LEFT JOIN messages a ON a.id = r.assistant_id
      WHERE t.id = ? OR (t.root_task_id = ? AND (t.task_kind = 'followup' OR substr(t.request_id, 1, 14) = 'boss-instruct:'))
      ORDER BY t.created_at, t.rowid`).all(NAVIGATION_PREVIEW_CHARS, rootId, rootId) as unknown as Array<{
        id: string; status: BackgroundTask["status"]; createdAt: number; updatedAt: number;
        finishedAt: number | null; attachments: string; cancelled: number | null;
        runId: string | null; runStatus: RunStatus | null; startedAt: number | null; runUpdatedAt: number | null;
        runError: string | null; reply: string | null;
      }>;
    const mailRows = this.db.prepare(`SELECT id, channel_id, task_id, root_task_id, from_agent_id, to_agent_id,
      kind, subject, substr(body, 1, ?) AS body, artifact_ids_json, metadata_json, read_at, hop_count, created_at
      FROM agent_mailbox WHERE (root_task_id = ? OR task_id = ?) AND kind = 'boss_instruction'
      ORDER BY created_at, rowid`).all(NAVIGATION_PREVIEW_CHARS, rootId, rootId) as unknown as MailboxRow[];
    const mailItems = this.matterMailItems(mailRows.map(mailFromRow));
    for (const item of mailItems.values()) {
      // Leave classification to the same renderer as a hydrated page. Do not
      // copy arbitrary action payloads or internal context into the index.
      const meta: Record<string, unknown> = { createdAt: item.at };
      for (const key of ["followupTaskId", "deliveryMode", "steeredTaskId", "reviewTaskId", "approvalId",
        "actionId", "triggerKind", "retryRuntimeProviderId", "retryRuntimeName", "emptyText", "displayAt"]) {
        const value = item.metadata?.[key];
        if (typeof value === "string") meta[key] = value.slice(0, 160);
        else if (typeof value === "boolean" || typeof value === "number") meta[key] = value;
      }
      item.metadata = meta;
      // These system turns carry host wake-up prompts instead of user text.
      // The trigger and task IDs alone preserve their place in the thread.
      if (
        meta.triggerKind === "async_command_completed"
        || meta.triggerKind === "async_subagent_completed"
        || meta.triggerKind === "async_wakeup_triggered"
      ) {
        item.body = "";
      }
    }

    const outputRows = this.db.prepare(`SELECT f.run_id AS runId, f.id, f.name, f.mime_type AS mimeType, f.size, f.created_at AS createdAt
      FROM artifacts f JOIN runs r ON r.id = f.run_id JOIN messages u ON u.id = r.user_id
      WHERE f.run_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM json_each(u.attachments) input WHERE input.value ->> 'id' = f.id)
      ORDER BY f.rowid`).all(JSON.stringify(rows.flatMap(row => row.runId ? [row.runId] : []))) as unknown as ArtifactRecord[];
    const outputs = new Map<string, Artifact[]>();
    for (const { runId, ...file } of outputRows) {
      if (!runId) continue;
      const files = outputs.get(runId) ?? [];
      files.push(file);
      outputs.set(runId, files);
    }
    const task: BackgroundTask = {
      id: root.id, title: root.title, text: root.text.slice(0, NAVIGATION_PREVIEW_CHARS),
      status: root.status, createdAt: root.createdAt, updatedAt: root.updatedAt,
      ...(root.attachmentIds ? { attachmentIds: root.attachmentIds } : {}),
      ...(root.finishedAt !== undefined ? { finishedAt: root.finishedAt } : {}),
      ...(root.result ? { result: root.result } : {}),
    };
    const runsByTask: Record<string, MatterRunSummary> = {};
    const followups: BackgroundTask[] = [];
    for (const row of rows) {
      const turn: BackgroundTask = row.id === rootId ? task : {
        id: row.id, status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt, title: "", text: "",
        attachmentIds: parseJson<string[]>(row.attachments, []),
        ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
        ...(row.cancelled ? { error: "已取消排队" } : {}),
      };
      if (turn !== task) followups.push(turn);
      if (!row.runId || !row.runStatus || row.startedAt === null || row.runUpdatedAt === null) continue;
      runsByTask[turn.id] = {
        runId: row.runId, taskId: turn.id, status: row.runStatus, startedAt: row.startedAt, updatedAt: row.runUpdatedAt,
        durationMs: Math.max(0, (row.finishedAt ?? row.runUpdatedAt) - row.startedAt), tools: [], cliLogCount: 0,
      };
      if (row.finishedAt !== null || (turn !== task && row.status === "running")) {
        const text = hasFilteredReply(row.runStatus, row.runError) ? "" : row.reply ?? "";
        const artifacts = outputs.get(row.runId) ?? [];
        if (text || artifacts.length) turn.result = { text, artifacts };
      }
    }
    const legacy = partnerCreationTimeline(root).map(item => ({ ...item, body: item.body.slice(0, NAVIGATION_PREVIEW_CHARS) }));
    // projectMatterTurns advances the sort time after every follow-up. This preserves
    // the SQL cursor order even when many turns share a millisecond or finish out of order.
    const timeline = this.projectMatterTurns({ task }, followups, runsByTask, [...legacy, ...mailItems.values()], mailItems, { page: {} });
    // Sorting needs the start/end of every run, but the rail only needs run
    // presence for queued, cancelled and live items. Completed traces stay on their pages.
    for (const row of rows) {
      if (row.status !== "queued" && row.status !== "stopped" && row.status !== "running") delete runsByTask[row.id];
    }
    const inputIds = new Set(task.attachmentIds ?? []);
    for (const item of mailItems.values()) for (const id of item.artifactIds ?? []) inputIds.add(id);
    const inputArtifacts = this.db.prepare(`SELECT id, name, mime_type AS mimeType, size, created_at AS createdAt
      FROM artifacts WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
      .all(JSON.stringify([...inputIds])) as unknown as Artifact[];
    return { task, timeline, runsByTask, inputArtifacts, artifacts: [...outputs.values()].flat(), pageSize: REMOTE_CONVERSATION_PAGE_SIZE };
  }

  getMatterUsage(taskId: string, now = Date.now()) {
    const task = this.background.task(taskId);
    const rootId = task.rootTaskId ?? task.id;
    const sigRow = this.db.prepare(`SELECT
      (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), 0) || ':' || SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END)
        FROM background_tasks WHERE id = ? OR root_task_id = ?) AS tasksSig,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(COALESCE(resolved_at, created_at)), 0) || ':' || SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END)
        FROM approval_requests WHERE root_task_id = ? OR task_id = ?) AS approvalsSig,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(created_at), 0)
        FROM usage_ledger WHERE root_task_id = ?) AS ledgerSig`).get(rootId, rootId, rootId, rootId, rootId) as {
      tasksSig: string; approvalsSig: string; ledgerSig: string;
    };
    const sig = `${sigRow.tasksSig}|${sigRow.approvalsSig}|${sigRow.ledgerSig}`;
    const hit = this.matterUsageCache.get(rootId);
    if (hit && hit.sig === sig && !hit.usage.running && !hit.usage.waitingForHuman) {
      this.matterUsageCache.delete(rootId);
      this.matterUsageCache.set(rootId, hit);
      return hit.usage;
    }
    const usage = readMatterUsage(this.db, rootId, now, (runIds) => {
      const result = new Map<string, ReturnType<typeof timeline>>();
      if (!runIds.length) return result;
      const rows = this.db.prepare(`SELECT run_id AS runId, seq, kind, created_at AS createdAt, payload FROM events
        WHERE run_id IN (SELECT value FROM json_each(?)) AND kind IN (${runActivityKinds(true)})
        ORDER BY seq`).all(JSON.stringify(runIds)) as unknown as (ActivityEvent & { runId: string })[];
      const grouped = new Map<string, ActivityEvent[]>();
      for (const row of rows) {
        const list = grouped.get(row.runId);
        if (list) list.push(row);
        else grouped.set(row.runId, [row]);
      }
      for (const [rid, evs] of grouped) result.set(rid, timeline(evs));
      return result;
    });
    if (!usage.running && !usage.waitingForHuman) {
      this.matterUsageCache.set(rootId, { sig, usage });
      if (this.matterUsageCache.size > 128) {
        const oldest = this.matterUsageCache.keys().next().value;
        if (oldest !== undefined) this.matterUsageCache.delete(oldest);
      }
    } else {
      this.matterUsageCache.delete(rootId);
    }
    return usage;
  }

  getMatterXray(taskOrRootId: string, threadPage?: { before?: string }): MatterXray {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const rootTask = this.background.task(rootId);
    const page = threadPage && this.background.listFollowupPage(rootId, threadPage.before, REMOTE_CONVERSATION_PAGE_SIZE);
    const window = page && {
      since: page.since,
      before: page.beforeAt,
      followupIds: page.followups.map(({ id }) => id),
    };
    const rootTurnIncluded = page?.rootTurnIncluded ?? true;
    const matter = this.buildMatterSummary(rootTask, !rootTurnIncluded, Boolean(page));
    if (!rootTurnIncluded) {
      matter.task.text = "";
      if (matter.task.result) matter.task.result = { text: "", artifacts: matter.task.result.artifacts };
    }
    const subtasks = this.background.listSubtasksForMatter(rootId, false, window)
      .map((subtask) => this.withTaskResults(subtask, false, Boolean(page)));
    const followups = (page?.followups ?? this.background.listFollowupsForMatter(rootId)).map((f) => {
      const result = f.runId && (f.finishedAt !== undefined || f.status === "running") ? this.taskResult(f.runId) : undefined;
      return result ? { ...f, result } : f;
    });
    const headPage = Boolean(page?.nextCursor && !threadPage?.before);
    const subtasksById = headPage ? new Map(subtasks.map((subtask) => [subtask.id, subtask])) : undefined;
    const overviewSubtasks = subtasksById
      ? this.background.listMatterSubtaskMetadata(rootId).map((subtask) => subtasksById.get(subtask.id) ?? subtask)
      : subtasks;
    const allIds = [rootId, ...subtasks.map((s) => s.id), ...followups.map((f) => f.id)];
    const edgeTaskIds = overviewSubtasks === subtasks
      ? [rootId, ...subtasks.map((s) => s.id)]
      : [rootId, ...overviewSubtasks.map(({ id }) => id)];
    const edges = this.workspace.listDependenciesForTasks(edgeTaskIds);
    const approvals = this.workspace.listApprovals({ rootTaskId: rootId, limit: 50 });
    const pending = page && !threadPage.before
      ? this.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 50 })
      : [];
    const decisions = page
      ? [...new Map([...pending, ...approvals.filter((decision) => {
          const at = decision.resolvedAt ?? decision.createdAt;
          return at >= (page.since ?? 0) && at < (page.beforeAt ?? Infinity);
        })].map((decision) => [decision.id, decision])).values()]
      : approvals;
    const mails = this.workspace.listMail({ rootTaskId: rootId, limit: 200, threadWindow: window });
    const reviews = this.workspace.listReviewsForTasks(allIds)
      .filter((review) => !page || review.createdAt >= (page.since ?? 0) && review.createdAt < (page.beforeAt ?? Infinity));

    // Lightweight pages hydrate timing for the selected rounds and defer tool payloads.
    const allTasks = [...(rootTurnIncluded ? [matter.task] : []), ...subtasks, ...followups];
    const runIds = [...new Set(allTasks.map((t) => t.runId).filter((id): id is string => Boolean(id)))];
    const runsByTask: Record<string, MatterRunSummary> = {};
    if (runIds.length > 0) {
      const runRows = this.db.prepare(`SELECT id, background_task_id AS taskId, agent_id AS agentId,
        status, runtime_kind AS runtimeKind, created_at AS createdAt, updated_at AS updatedAt, error
        FROM runs WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(runIds)) as {
        id: string; taskId: string | null; agentId: string | null; status: RunStatus;
        runtimeKind: RuntimeKind | null; createdAt: number; updatedAt: number; error: string | null;
      }[];

      const cachedMetaByRun = new Map<string, {
        tools: ToolExecution[];
        mediaTools?: ToolExecution[];
        cliLogCount: number;
        traceCount?: number;
        traceStepTimes?: number[];
        traceDigest?: RunTraceDigest;
        thinking: ThinkingStep[];
        runtimeProviderId?: string;
        runtimeModel?: string;
        reasoningEffort?: ReasoningEffortLevel;
        sessionMode?: MatterRunSessionMode;
        usage?: RunUsage;
      }>();
      const cacheVariant = page ? "page" : "full";
      const uncachedRunIds: string[] = [];
      const runningRunIds: string[] = [];
      for (const r of runRows) {
        if (r.status === "running") {
          runningRunIds.push(r.id);
          uncachedRunIds.push(r.id);
          continue;
        }
        const cacheKey = `${r.id}|${cacheVariant}`;
        const sig = `${r.status}|${r.updatedAt}|${r.error ?? ""}`;
        const hit = this.completedMatterRunCache.get(cacheKey);
        if (hit && hit.sig === sig) {
          // Promote to MRU position
          this.completedMatterRunCache.delete(cacheKey);
          this.completedMatterRunCache.set(cacheKey, hit);
          cachedMetaByRun.set(r.id, hit);
        } else {
          uncachedRunIds.push(r.id);
        }
      }
      const traceSummaries = page && uncachedRunIds.length > 0 ? this.readTraceSummaries(uncachedRunIds) : undefined;
      const pagedMediaToolsByRun = page && uncachedRunIds.length > 0 ? this.readPagedMediaTools(uncachedRunIds) : undefined;

      const activityByRun = new Map<string, ReturnType<typeof timeline>>();
      const toolsByRun = new Map<string, ToolExecution[]>();
      const cliCountByRun = new Map<string, number>();

      if (uncachedRunIds.length > 0) {
        const uncachedJson = JSON.stringify(uncachedRunIds);
        const toolRows = page ? [] : this.db.prepare(`SELECT run_id AS runId, id, name, label, status, error,
          CASE
            WHEN input IS NULL THEN NULL
            WHEN name IN (${MEDIA_TOOL_SQL_IN}) THEN input
            ELSE substr(input, 1, 1601)
          END AS input,
          CASE
            WHEN output IS NULL THEN NULL
            WHEN name IN (${MEDIA_TOOL_SQL_IN}) THEN output
            ELSE substr(output, 1, 2001)
          END AS output
          FROM tool_executions WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC`)
          .all(uncachedJson) as {
            runId: string; id: string; name: string; label: string | null; status: ToolExecution["status"];
            error: string | null; input: string | null; output: string | null;
          }[];
        const activityRows = this.db.prepare(`SELECT run_id AS runId, seq,
          CASE WHEN kind = 'answer_finished' THEN 'model_finished' ELSE kind END AS kind,
          created_at AS createdAt, payload
          FROM events
          WHERE run_id IN (SELECT value FROM json_each(?))
            AND kind IN (${runActivityKinds(Boolean(page))})
          ORDER BY seq ASC`)
          .all(uncachedJson) as unknown as (ActivityEvent & { runId: string })[];

        const activityEventsByRun = new Map<string, ActivityEvent[]>();
        for (const row of activityRows) {
          const list = activityEventsByRun.get(row.runId) ?? [];
          list.push({
            seq: row.seq,
            kind: row.kind,
            createdAt: row.createdAt,
            payload: row.payload,
          });
          activityEventsByRun.set(row.runId, list);
        }
        for (const [rid, evs] of activityEventsByRun) {
          activityByRun.set(rid, timeline(evs));
        }

        for (const tr of toolRows) {
          const list = toolsByRun.get(tr.runId) ?? [];
          const timing = activityByRun.get(tr.runId)?.toolTiming.get(tr.id);
          const isMedia = isMediaToolName(tr.name, tr.input ?? undefined);
          const compactSubagent = isSubagentToolName(tr.name)
            ? compactSubagentProgressPayload(tr.output)
            : null;
          const boundedInput = tr.input ? boundMediaAwareToolPayload(tr.name, tr.input, 1_600) : undefined;
          const boundedOutput = compactSubagent
            ? compactSubagent.compactJson
            : (tr.output ? boundMediaAwareToolPayload(tr.name, tr.output, 2_000) : undefined);
          const outputDeferred = Boolean(
            compactSubagent?.deferred
            || (isMedia && ((tr.input && boundedInput !== tr.input) || (tr.output && boundedOutput !== tr.output))),
          );
          list.push({
            id: tr.id,
            name: tr.name,
            ...(timing ?? {}),
            ...(tr.label ? { label: tr.label } : {}),
            status: tr.status,
            ...(tr.error ? { error: tr.error } : {}),
            ...(boundedInput ? { input: boundedInput } : {}),
            ...(boundedOutput ? { output: boundedOutput } : {}),
            ...(outputDeferred ? { outputDeferred: true as const } : {}),
          });
          toolsByRun.set(tr.runId, list);
        }

        const cliCounts = this.db.prepare(`SELECT run_id AS runId, COUNT(*) AS count
          FROM events WHERE kind = 'cli_log' AND run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id`)
          .all(uncachedJson) as { runId: string; count: number }[];
        for (const row of cliCounts) cliCountByRun.set(row.runId, row.count);
      }

      // Only running runs need the latest event timestamp; use O(log N) reverse index seek on (run_id, seq)
      // instead of scanning every event row for all historical runs in the Matter.
      const lastEventAtByRun = new Map<string, number>();
      if (runningRunIds.length > 0) {
        const latestEventStmt = this.db.prepare(
          "SELECT created_at AS lastEventAt FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1",
        );
        for (const rid of runningRunIds) {
          const row = latestEventStmt.get(rid) as { lastEventAt: number | null } | undefined;
          if (typeof row?.lastEventAt === "number" && Number.isFinite(row.lastEventAt)) {
            lastEventAtByRun.set(rid, row.lastEventAt);
          }
        }
      }

      const runById = new Map(runRows.map((r) => [r.id, r]));
      for (const r of runRows) {
        if (r.status === "running" || cachedMetaByRun.has(r.id)) continue;
        const runActivity = activityByRun.get(r.id);
        const runUsage = runActivity?.usage;
        const runtimeProviderId = runActivity?.runtimeProviderId;
        const runtimeModel = runActivity?.runtimeModel ?? runUsage?.model;
        const reasoningEffort = runActivity?.reasoningEffort;
        const sessionMode = runActivity?.sessionMode;
        const rawThinking = runActivity?.thinking ?? [];
        const thinking = rawThinking.filter(({ detail }) => detail?.trim() && detail !== r.error);
        const pagedMedia = pagedMediaToolsByRun?.get(r.id);
        const traceSummary = traceSummaries?.get(r.id);
        const tools = toolsByRun.get(r.id) ?? [];
        const traceDigest = traceSummaries
          ? traceSummary?.digest
          : buildRunTraceDigest(tools);
        const cacheKey = `${r.id}|${cacheVariant}`;
        const entry = {
          sig: `${r.status}|${r.updatedAt}|${r.error ?? ""}`,
          tools,
          ...(pagedMedia?.length ? { mediaTools: pagedMedia } : {}),
          cliLogCount: cliCountByRun.get(r.id) ?? 0,
          ...(traceSummaries ? { traceCount: traceSummary?.count ?? 0 } : {}),
          ...(traceSummaries && traceSummary?.stepTimes.length ? { traceStepTimes: traceSummary.stepTimes } : {}),
          ...(traceDigest ? { traceDigest } : {}),
          thinking,
          ...(runtimeProviderId ? { runtimeProviderId } : {}),
          ...(runtimeModel ? { runtimeModel } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(sessionMode ? { sessionMode } : {}),
          ...(runUsage ? { usage: runUsage } : {}),
        };
        cachedMetaByRun.set(r.id, entry);
        this.completedMatterRunCache.set(cacheKey, entry);
        if (this.completedMatterRunCache.size > 600) {
          const oldest = this.completedMatterRunCache.keys().next().value;
          if (oldest !== undefined) this.completedMatterRunCache.delete(oldest);
        }
      }

      const now = Date.now();
      for (const t of allTasks) {
        if (!t.runId) continue;
        const r = runById.get(t.runId);
        if (!r) continue;
        const finishedAt = r.status === "running" ? undefined : (t.finishedAt ?? r.updatedAt);
        const cached = cachedMetaByRun.get(r.id);
        const runActivity = cached ? undefined : activityByRun.get(r.id);
        const runUsage = cached ? cached.usage : runActivity?.usage;
        const runtimeProviderId = cached ? cached.runtimeProviderId : runActivity?.runtimeProviderId;
        const runtimeModel = cached ? cached.runtimeModel : (runActivity?.runtimeModel ?? runUsage?.model);
        const reasoningEffort = cached ? cached.reasoningEffort : runActivity?.reasoningEffort;
        const sessionMode = cached ? cached.sessionMode : runActivity?.sessionMode;
        const thinking = cached ? cached.thinking : (runActivity?.thinking ?? []);
        const tools = cached ? cached.tools : (toolsByRun.get(r.id) ?? []);
        const mediaTools = cached ? cached.mediaTools : pagedMediaToolsByRun?.get(r.id);
        const cliLogCount = cached ? cached.cliLogCount : (cliCountByRun.get(r.id) ?? 0);
        // While a run is still running, runs.updated_at is not updated per tool/log;
        // reflect the latest recorded event timestamp so chronological placement tracks live progress.
        const effectiveUpdatedAt = r.status === "running"
          ? Math.max(r.updatedAt, lastEventAtByRun.get(r.id) ?? r.createdAt)
          : r.updatedAt;
        const traceStepTimes = page
          ? (cached ? cached.traceStepTimes : traceSummaries?.get(r.id)?.stepTimes)
          : undefined;
        const traceDigest = cached
          ? cached.traceDigest
          : (page ? traceSummaries?.get(r.id)?.digest : buildRunTraceDigest(tools));
        runsByTask[t.id] = {
          runId: r.id,
          taskId: t.id,
          ...(r.agentId ? { agentId: r.agentId } : {}),
          status: r.status,
          ...(r.runtimeKind ? { runtimeKind: r.runtimeKind } : {}),
          ...(runtimeProviderId ? { runtimeProviderId } : {}),
          ...(runtimeModel ? { runtimeModel } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(sessionMode ? { sessionMode } : {}),
          ...(runUsage ? { usage: runUsage } : {}),
          startedAt: r.createdAt,
          updatedAt: effectiveUpdatedAt,
          ...(finishedAt !== undefined ? { finishedAt } : {}),
          durationMs: Math.max(0, (finishedAt ?? now) - r.createdAt),
          ...(r.error ? { error: r.error } : {}),
          ...(thinking.length ? { thinking } : {}),
          ...(page ? { traceCount: cached ? (cached.traceCount ?? 0) : (traceSummaries?.get(r.id)?.count ?? 0) } : {}),
          ...(traceStepTimes?.length ? { traceStepTimes } : {}),
          ...(traceDigest ? { traceDigest } : {}),
          tools,
          ...(mediaTools?.length ? { mediaTools } : {}),
          cliLogCount,
        };
      }
    }

    const mailTimelineItemById = this.matterMailItems(mails);
    const matterTimeline = [...(rootTurnIncluded ? partnerCreationTimeline(rootTask) : []), ...mailTimelineItemById.values()];
    const reviewsByTask: Record<string, TaskReview[]> = {};
    for (const r of reviews) {
      (reviewsByTask[r.taskId] ??= []).push(r);
      matterTimeline.push({
        id: `review:${r.id}`,
        kind: "review",
        at: r.decidedAt ?? r.createdAt,
        taskId: r.taskId,
        subKind: r.verdict,
        title: `第 ${r.round} 轮跨引擎复核${r.reviewerLabel ? `（${r.reviewerLabel}）` : ""}`,
        body: r.summary || (r.issues.length ? r.issues.join("\n") : "等待复核结果"),
        metadata: {
          round: r.round,
          issues: r.issues,
          verdict: r.verdict,
          ...(r.reviewerRuntimeProviderId ? { reviewerRuntimeProviderId: r.reviewerRuntimeProviderId } : {}),
          ...(r.reviewerModel ? { reviewerModel: r.reviewerModel } : {}),
          ...(r.reviewerLabel ? { reviewerLabel: r.reviewerLabel } : {}),
        },
      });
    }
    const completedLeadTurnWindows: { taskId: string; startedAt: number; endedAt: number }[] = [];
    const completedTurnEndByTaskId = new Map<string, number>();
    if (matter.task.status !== "queued" && matter.task.status !== "running") {
      const rootSummaryRun = runsByTask[matter.task.id];
      const rootEnd = (rootSummaryRun && rootSummaryRun.status !== "running" ? rootSummaryRun.updatedAt : undefined)
        ?? matter.task.finishedAt
        ?? rootSummaryRun?.updatedAt
        ?? matter.task.updatedAt;
      completedLeadTurnWindows.push({
        taskId: matter.task.id,
        startedAt: Math.min(matter.task.createdAt, rootSummaryRun?.startedAt ?? matter.task.createdAt),
        endedAt: rootEnd,
      });
      completedTurnEndByTaskId.set(matter.task.id, rootEnd);
    }
    for (const f of followups) {
      if (f.status === "queued" || f.status === "running") continue;
      const fSummaryRun = runsByTask[f.id];
      const fEnd = f.finishedAt ?? fSummaryRun?.updatedAt ?? f.updatedAt;
      completedLeadTurnWindows.push({
        taskId: f.id,
        startedAt: Math.min(f.createdAt, fSummaryRun?.startedAt ?? f.createdAt),
        endedAt: fEnd,
      });
      completedTurnEndByTaskId.set(f.id, fEnd);
    }

    const activeSubtaskIds = new Set<string>(
      subtasks
        .filter((s) => (s.taskKind === "subtask" || s.taskKind === "review") && (s.status === "queued" || s.status === "running"))
        .map((s) => s.id),
    );
    const triggerMailByReviewTaskId = new Map<string, (typeof mails)[number]>();
    const relayEntryByWokenTaskId = new Map<string, { mail: (typeof mails)[number]; timelineItem: MatterTimelineItem }>();
    const activeRelayMailIds = new Set<string>();
    const plannedDispatchSourceByTaskId = new Map<string, string>();
    const latestLifecycleMailAtByTaskId = new Map<string, number>();
    for (const m of mails) {
      if (m.kind === "delegate" && m.taskId && typeof m.metadata?.stepKey === "string"
        && typeof m.metadata.sourceTaskId === "string") {
        plannedDispatchSourceByTaskId.set(m.taskId, m.metadata.sourceTaskId);
      }
      if (m.kind === "boss_instruction" && typeof m.metadata?.reviewTaskId === "string" && m.metadata.reviewTaskId) {
        triggerMailByReviewTaskId.set(m.metadata.reviewTaskId, m);
      }
      const wokenId = (typeof m.metadata?.wokenTaskId === "string" && m.metadata.wokenTaskId)
        ? m.metadata.wokenTaskId
        : (m.kind !== "boss_instruction" && typeof m.metadata?.reviewTaskId === "string" && m.metadata.reviewTaskId
          ? m.metadata.reviewTaskId
          : undefined);
      const timelineItem = mailTimelineItemById.get(m.id);
      if (wokenId && timelineItem) {
        relayEntryByWokenTaskId.set(wokenId, { mail: m, timelineItem });
        if (m.metadata?.matterRelay === true && activeSubtaskIds.has(wokenId)) {
          activeRelayMailIds.add(timelineItem.id);
        }
      }
      const isResumeLifecycleMail = m.kind === "status" && (
        m.metadata?.systemNotice === "planned_restart_resumed"
        || m.metadata?.systemNotice === "abnormal_exit_resumed"
      );
      if (isResumeLifecycleMail) {
        const metaIds = Array.isArray(m.metadata?.resumedTaskIds)
          ? m.metadata.resumedTaskIds.filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        const targetIds = metaIds.length > 0 ? metaIds : (m.taskId ? [m.taskId] : []);
        for (const tid of targetIds) {
          const prev = latestLifecycleMailAtByTaskId.get(tid) ?? 0;
          if (m.createdAt > prev) latestLifecycleMailAtByTaskId.set(tid, m.createdAt);
        }
      } else if (
        m.taskId
        && (
          m.kind === "failure_report"
          || m.kind === "recovery_action"
          || m.kind === "review_verdict"
          || (m.kind === "handoff" && m.metadata?.systemNotice === "subtask_reassigned")
        )
      ) {
        const prev = latestLifecycleMailAtByTaskId.get(m.taskId) ?? 0;
        if (m.createdAt > prev) latestLifecycleMailAtByTaskId.set(m.taskId, m.createdAt);
      }
    }

    const depTaskIdsByTaskId = new Map<string, string[]>();
    for (const edge of edges) {
      const list = depTaskIdsByTaskId.get(edge.toTaskId);
      if (list) list.push(edge.fromTaskId);
      else depTaskIdsByTaskId.set(edge.toTaskId, [edge.fromTaskId]);
    }

    const turnSortAtByTaskId = new Map<string, number>(completedTurnEndByTaskId);
    const anchorRelayMailAfterSender = (m: (typeof mails)[number], timelineItem: MatterTimelineItem) => {
      const sourceTaskId = typeof m.metadata?.sourceTaskId === "string" ? m.metadata.sourceTaskId : undefined;
      let anchorAt = timelineItem.at;
      if (sourceTaskId) {
        const senderAt = turnSortAtByTaskId.get(sourceTaskId);
        if (senderAt !== undefined && anchorAt <= senderAt) {
          anchorAt = senderAt + 1;
        }
      }
      // Fallback for legacy/misattributed relay mails (no `sourceTaskId`, or `sourceTaskId` recorded
      // as the root Matter ID when dispatched during a later follow-up turn): anchor after the
      // completed lead turn whose execution window actually emitted this mail.
      if (!sourceTaskId || sourceTaskId === rootTask.id) {
        for (const win of completedLeadTurnWindows) {
          const minStart = sourceTaskId === rootTask.id && win.taskId !== rootTask.id
            ? win.startedAt
            : win.startedAt - 1_000;
          if (m.createdAt >= minStart && m.createdAt <= win.endedAt + 1_000 && anchorAt <= win.endedAt) {
            anchorAt = win.endedAt + 1;
          }
        }
      }
      if (anchorAt !== timelineItem.at) {
        timelineItem.at = anchorAt;
        timelineItem.metadata = {
          ...(timelineItem.metadata ?? {}),
          displayAt: m.createdAt,
        };
      }
    };

    const subtaskRequestIdByTaskId = new Map<string, string>();
    const runCountByTaskId = new Map<string, number>();
    if (subtasks.length > 0) {
      const reqRows = this.db.prepare(
        `SELECT id, request_id AS requestId FROM background_tasks WHERE root_task_id = ? AND task_kind IN ('subtask', 'review')`,
      ).all(rootTask.id) as { id: string; requestId: string }[];
      for (const row of reqRows) {
        subtaskRequestIdByTaskId.set(row.id, row.requestId);
      }
      const countRows = this.db.prepare(
        `SELECT background_task_id AS taskId, COUNT(*) AS count FROM runs
         WHERE background_task_id IN (SELECT value FROM json_each(?))
         GROUP BY background_task_id`,
      ).all(JSON.stringify(subtasks.map((s) => s.id))) as { taskId: string; count: number }[];
      for (const row of countRows) {
        runCountByTaskId.set(row.taskId, Number(row.count ?? 0));
      }
    }

    const liveSubtaskResults = new Map<string, BackgroundTask["result"]>();
    const subtaskTimelineItemByTaskId = new Map<string, MatterTimelineItem>();
    const orderedSubtasks = [...subtasks].sort((a, b) => a.createdAt - b.createdAt);
    for (const sub of orderedSubtasks) {
      if (sub.taskKind !== "subtask" && sub.taskKind !== "review") continue;
      const isReviewTurn = sub.taskKind === "review";
      const subRequestId = subtaskRequestIdByTaskId.get(sub.id) ?? "";
      const reviewRequestId = isReviewTurn ? subRequestId : "";
      const subRun = runsByTask[sub.id];
      const liveResult = sub.result ?? (sub.status === "running" && sub.runId ? this.taskResult(sub.runId) : undefined);
      if (liveResult) liveSubtaskResults.set(sub.id, liveResult);
      const subArts = (liveResult?.artifacts ?? []).map((a) => a.id);

      let matchedReview: TaskReview | undefined;
      if (isReviewTurn) {
        const allReviews = Object.values(reviewsByTask).flat();
        if (sub.runId) {
          matchedReview = allReviews.find((r) => r.reviewRunId === sub.runId);
        }
        if (!matchedReview) {
          const roundMatch = /^review:(.+):round:(\d+)$/.exec(reviewRequestId);
          if (roundMatch) {
            const parentId = roundMatch[1]!;
            const roundNum = Number(roundMatch[2]);
            matchedReview = (reviewsByTask[parentId] ?? []).find(
              (r) => r.round === roundNum && (!sub.runtimeProviderId || !r.reviewerRuntimeProviderId || r.reviewerRuntimeProviderId === sub.runtimeProviderId),
            );
          } else if (sub.parentTaskId) {
            const candidates = (reviewsByTask[sub.parentTaskId] ?? []).filter(
              (r) => !sub.runtimeProviderId || !r.reviewerRuntimeProviderId || r.reviewerRuntimeProviderId === sub.runtimeProviderId,
            );
            if (candidates.length === 1) {
              matchedReview = candidates[0];
            } else if (candidates.length > 1) {
              matchedReview = candidates.reduce((best, cur) =>
                Math.abs(cur.createdAt - sub.createdAt) < Math.abs(best.createdAt - sub.createdAt) ? cur : best,
              );
            }
          }
        }
      }

      const triggerRelay = relayEntryByWokenTaskId.get(sub.id);
      if (triggerRelay && triggerRelay.mail.metadata?.matterRelay === true) {
        anchorRelayMailAfterSender(triggerRelay.mail, triggerRelay.timelineItem);
      }

      // Anchor each subtask/review to a stable, non-moving dispatch/retry slot instead of live
      // `subRun.updatedAt` so parallel turns (including same-agent clones) never leapfrog each
      // other as logs, thinking deltas, or completion transitions arrive.
      const isActiveSub = sub.status === "queued" || sub.status === "running";
      const latestLifecycleMailAt = latestLifecycleMailAtByTaskId.get(sub.id) ?? 0;
      const runCount = runCountByTaskId.get(sub.id) ?? 0;
      const attemptStartAt = subRun?.startedAt ?? sub.updatedAt;
      const isRetriedAttempt = runCount > 1
        || (latestLifecycleMailAt > sub.createdAt && (isActiveSub || attemptStartAt > latestLifecycleMailAt));
      let sortAt = isRetriedAttempt
        ? Math.max(sub.createdAt, latestLifecycleMailAt + 1, attemptStartAt)
        : sub.createdAt;

      const subEndAt = sub.finishedAt ?? subRun?.updatedAt ?? sub.updatedAt;
      const isRelayTriggered = Boolean(triggerRelay && triggerRelay.mail.metadata?.matterRelay === true);
      for (const win of completedLeadTurnWindows) {
        const finishedBeforeLeadEnded = !isActiveSub && subEndAt < win.endedAt && !isRelayTriggered;
        if (
          sub.createdAt >= win.startedAt - 1_000
          && sub.createdAt <= win.endedAt + 1_000
          && !finishedBeforeLeadEnded
          && sortAt <= win.endedAt
        ) {
          sortAt = win.endedAt + 1;
        }
      }
      const depIds = depTaskIdsByTaskId.get(sub.id);
      if (depIds) {
        for (const depId of depIds) {
          const depAt = turnSortAtByTaskId.get(depId);
          if (depAt !== undefined && sortAt <= depAt) {
            sortAt = depAt + 1;
          }
        }
      }
      if (triggerRelay && sortAt <= triggerRelay.timelineItem.at) {
        sortAt = triggerRelay.timelineItem.at + 1;
      }
      const mailOriginMatch = /^mail:([^:]+):/.exec(subRequestId);
      if (mailOriginMatch) {
        const originMailItem = mailTimelineItemById.get(mailOriginMatch[1]!);
        if (originMailItem && sortAt <= originMailItem.at) {
          sortAt = originMailItem.at + 1;
        }
      }
      const triggerReviewMail = isReviewTurn ? triggerMailByReviewTaskId.get(sub.id) : undefined;
      if (triggerReviewMail && sortAt <= triggerReviewMail.createdAt) {
        sortAt = triggerReviewMail.createdAt + 1;
      }
      turnSortAtByTaskId.set(sub.id, sortAt);

      const displayAt = sub.finishedAt ?? subRun?.updatedAt ?? subRun?.startedAt ?? sub.createdAt;
      const rawBody = liveResult?.text?.trim() || "";
      const body = rawBody
        || (matchedReview?.summary?.trim() || "")
        || (sub.status === "completed"
          ? (sub.error || (isReviewTurn ? "复核已完成。" : "步骤已完成并放行下游依赖。"))
          : "");
      const isIndependentReview = isReviewTurn && !matchedReview
        && usesTemporaryMatterSession(sub.taskKind, reviewRequestId, sub.executionSafetyMode);
      const plannedSourceTaskId = plannedDispatchSourceByTaskId.get(sub.id);
      const relayMeta = triggerRelay?.mail.metadata;
      const relayIntent = typeof relayMeta?.relayIntent === "string" ? relayMeta.relayIntent : undefined;
      const relayContextMode = relayMeta?.contextMode === "clean" || relayMeta?.contextMode === "continue"
        ? relayMeta.contextMode
        : undefined;
      const relayHop = typeof relayMeta?.relayHop === "number" ? relayMeta.relayHop : undefined;
      const relayMaxHops = typeof relayMeta?.relayMaxHops === "number" ? relayMeta.relayMaxHops : undefined;
      const relayFromAgentId = typeof relayMeta?.relayFromAgentId === "string" ? relayMeta.relayFromAgentId : undefined;
      const returnToAgentId = typeof relayMeta?.returnToAgentId === "string" ? relayMeta.returnToAgentId : undefined;
      const relayFromProviderId = typeof relayMeta?.relayFromProviderId === "string" ? relayMeta.relayFromProviderId : undefined;
      const relayToProviderId = typeof relayMeta?.relayToProviderId === "string" ? relayMeta.relayToProviderId : undefined;
      const relayToModel = typeof relayMeta?.relayToModel === "string" ? relayMeta.relayToModel : undefined;
      const returnToProviderId = typeof relayMeta?.returnToProviderId === "string" ? relayMeta.returnToProviderId : undefined;
      const autoReturn = relayMeta?.autoReturn === true;

      const subTimelineItem: MatterTimelineItem = {
        id: isReviewTurn ? `review-turn:${sub.id}` : `subtask-done:${sub.id}`,
        kind: "subtask_event",
        at: sortAt,
        taskId: sub.id,
        ...(sub.assigneeAgentId ? { fromAgentId: sub.assigneeAgentId } : {}),
        subKind: isReviewTurn ? `review_${sub.status}` : sub.status,
        title: sub.title,
        body,
        ...(subArts.length ? { artifactIds: subArts } : {}),
        metadata: {
          taskKind: sub.taskKind,
          ...(subRequestId.startsWith("plan:") ? {
            plannedSubtask: true,
            subtaskInstructions: sub.text,
            ...(plannedSourceTaskId ? { plannedSourceTaskId } : {}),
          } : {}),
          status: sub.status,
          createdAt: sub.createdAt,
          displayAt,
          ...(sub.finishedAt !== undefined ? { finishedAt: sub.finishedAt } : {}),
          ...(sub.error ? { error: sub.error } : {}),
          ...(sub.parentTaskId ? { parentTaskId: sub.parentTaskId } : {}),
          ...(sub.executionSafetyMode ? { executionSafetyMode: sub.executionSafetyMode } : {}),
          ...(isIndependentReview ? { independentReview: true } : {}),
          ...(relayIntent ? { relayIntent } : {}),
          ...(relayContextMode ? { contextMode: relayContextMode } : {}),
          ...(relayHop !== undefined ? { relayHop } : {}),
          ...(relayMaxHops !== undefined ? { relayMaxHops } : {}),
          ...(relayFromAgentId ? { relayFromAgentId } : {}),
          ...(returnToAgentId ? { returnToAgentId } : {}),
          ...(relayFromProviderId ? { relayFromProviderId } : {}),
          ...(relayToProviderId ? { relayToProviderId } : {}),
          ...(relayToModel ? { relayToModel } : {}),
          ...(returnToProviderId ? { returnToProviderId } : {}),
          ...(autoReturn ? { autoReturn: true } : {}),
          ...(matchedReview ? {
            reviewId: matchedReview.id,
            reviewRound: matchedReview.round,
            reviewVerdict: matchedReview.verdict,
            ...(matchedReview.issues.length ? { reviewIssues: matchedReview.issues } : {}),
          } : {}),
        },
      };
      matterTimeline.push(subTimelineItem);
      subtaskTimelineItemByTaskId.set(sub.id, subTimelineItem);
    }
    for (const d of decisions) {
      const actionUrl = typeof d.detail?.actionUrl === "string" && d.detail.actionUrl.trim()
        ? d.detail.actionUrl.trim()
        : undefined;
      const actionLabel = typeof d.detail?.actionLabel === "string" && d.detail.actionLabel.trim()
        ? d.detail.actionLabel.trim()
        : undefined;
      const decisionBody = d.actionKind === "secret_input"
        ? formatSecretGuidanceMarkdown({
            summary: d.summary,
            actionUrl,
            actionLabel,
          })
        : [d.summary, d.decisionNote ? `老板批注：${d.decisionNote}` : ""].filter(Boolean).join("\n");
      matterTimeline.push({
        id: `decision:${d.id}`,
        kind: "decision",
        at: d.resolvedAt ?? d.createdAt,
        ...(d.taskId ? { taskId: d.taskId } : {}),
        fromAgentId: d.agentId,
        subKind: d.status,
        title: d.title,
        body: decisionBody,
        metadata: {
          approvalId: d.id,
          ...(d.runId ? { runId: d.runId } : {}),
          actionKind: d.actionKind,
          status: d.status,
          ...(d.summary ? { summary: d.summary } : {}),
          ...(d.decisionNote ? { decisionNote: d.decisionNote } : {}),
          ...(actionUrl ? { actionUrl } : {}),
          ...(actionLabel ? { actionLabel } : {}),
          chosenOptionId: d.chosenOptionId,
          options: d.options,
          attempted: d.attempted,
          createdAt: d.createdAt,
          ...(d.resolvedAt !== undefined ? { resolvedAt: d.resolvedAt } : {}),
        },
      });
    }

    const artifactMap = new Map<string, Artifact>();
    const inputArtifactMap = new Map<string, Artifact>();
    const rememberInputArtifact = (artId: string) => {
      if (inputArtifactMap.has(artId)) return;
      try {
        inputArtifactMap.set(artId, this.artifact(artId));
      } catch { /* ignore dangling artifact reference */ }
    };
    for (const artId of matter.task.attachmentIds ?? []) rememberInputArtifact(artId);
    for (const artId of this.workHistory.savedOriginals(matter.task.id)) rememberInputArtifact(artId);
    for (const art of matter.task.result?.artifacts ?? []) artifactMap.set(art.id, art);
    for (const sub of subtasks) {
      const subRes = liveSubtaskResults.get(sub.id) ?? sub.result;
      for (const art of subRes?.artifacts ?? []) artifactMap.set(art.id, art);
      // Forwarding a partner's deliverable does not make it a new user upload.
      if (!isRelayTaskRequestId(subtaskRequestIdByTaskId.get(sub.id))) {
        for (const artId of sub.attachmentIds ?? []) rememberInputArtifact(artId);
      }
    }

    const anchorActiveChildrenAfterLead = (leadTaskId: string, leadSortAt: number): number => {
      let maxAnchoredAt = leadSortAt;
      const activeBranchSortAt = new Map<string, number>([[leadTaskId, leadSortAt]]);
      for (const sub of orderedSubtasks) {
        if (!activeSubtaskIds.has(sub.id)) continue;
        const subItem = subtaskTimelineItemByTaskId.get(sub.id);
        if (!subItem) continue;
        const triggerRelay = relayEntryByWokenTaskId.get(sub.id);
        const sourceTaskId = typeof triggerRelay?.mail.metadata?.sourceTaskId === "string"
          ? triggerRelay.mail.metadata.sourceTaskId
          : undefined;
        const plannedSourceTaskId = plannedDispatchSourceByTaskId.get(sub.id);
        const parentTaskId = plannedSourceTaskId ?? sub.parentTaskId;
        const parentAnchor = (sourceTaskId ? activeBranchSortAt.get(sourceTaskId) : undefined)
          ?? (parentTaskId ? activeBranchSortAt.get(parentTaskId) : undefined);
        if (parentAnchor === undefined) continue;
        if (triggerRelay && triggerRelay.mail.metadata?.matterRelay === true && triggerRelay.timelineItem.at <= parentAnchor) {
          triggerRelay.timelineItem.at = parentAnchor + 1;
          triggerRelay.timelineItem.metadata = {
            ...(triggerRelay.timelineItem.metadata ?? {}),
            displayAt: triggerRelay.mail.createdAt,
          };
        }
        const minSubAt = triggerRelay && triggerRelay.mail.metadata?.matterRelay === true
          ? triggerRelay.timelineItem.at + 1
          : parentAnchor + 1;
        if (subItem.at < minSubAt) {
          subItem.at = minSubAt;
        }
        activeBranchSortAt.set(sub.id, subItem.at);
        if (subItem.at > maxAnchoredAt) maxAnchoredAt = subItem.at;
      }
      return maxAnchoredAt;
    };

    const projectedTimeline = this.projectMatterTurns(matter, followups, runsByTask, matterTimeline, mailTimelineItemById, {
      page, activeSubtaskIds, activeRelayMailIds, latestLifecycleMailAtByTaskId, anchorActiveChildrenAfterLead,
    });
    for (const f of followups) {
      for (const art of f.result?.artifacts ?? []) artifactMap.set(art.id, art);
      for (const artId of f.attachmentIds ?? []) rememberInputArtifact(artId);
    }
    for (const m of mails) {
      if (m.kind === "boss_instruction") {
        for (const artId of m.artifactIds) rememberInputArtifact(artId);
      }
    }
    for (const m of mails) {
      if (m.kind === "boss_instruction") continue;
      for (const artId of m.artifactIds) {
        if (m.fromAgentId && inputArtifactMap.has(artId)) continue;
        if (artifactMap.has(artId)) continue;
        try {
          artifactMap.set(artId, this.artifact(artId));
        } catch { /* ignore dangling artifact reference */ }
      }
    }

    const documents = this.workspace.listDocuments({ rootTaskId: rootId, metadataOnly: Boolean(page) });
    if (page && !threadPage.before) {
      // Keep older deliverables available from the summary without reading earlier reply bodies.
      const artifactRows = this.db.prepare(`SELECT a.id, a.name, a.mime_type AS mimeType, a.size, a.created_at AS createdAt
        FROM artifacts a JOIN runs r ON r.id = a.run_id JOIN messages u ON u.id = r.user_id
        WHERE a.run_id IN (SELECT run_id FROM background_tasks WHERE id = ? OR root_task_id = ?)
          AND NOT EXISTS (SELECT 1 FROM json_each(u.attachments) input WHERE input.value ->> 'id' = a.id)
        ORDER BY a.created_at ASC, a.rowid ASC`).all(rootId, rootId) as unknown as Artifact[];
      for (const artifact of artifactRows) {
        if (!inputArtifactMap.has(artifact.id)) artifactMap.set(artifact.id, artifact);
      }
    }
    const artifacts = [...artifactMap.values()];
    const sessionAgentId = matter.ownerAgentId ?? rootTask.assigneeAgentId;
    const engineSessions: MatterEngineSessionSummary[] = sessionAgentId
      ? this.workspace
          .listActiveSessionsForScope(rootTask.channelId ?? DEFAULT_CHANNEL_ID, sessionAgentId, rootId)
          .map((session) => ({
            runtimeProviderId: session.runtimeProviderId,
            turnCount: session.contextTurnCount ?? 0,
            ...(typeof session.contextInputTokens === "number" ? { contextInputTokens: session.contextInputTokens } : {}),
            ...(typeof session.contextWindowTokens === "number" ? { contextWindowTokens: session.contextWindowTokens } : {}),
            updatedAt: session.updatedAt,
          }))
      : [];

    const executionPlansByChain = this.listMatterExecutionPlansByChain(rootId);
    let latestMatterPlan = matter.executionPlan;
    for (const plan of Object.values(executionPlansByChain)) {
      if (!latestMatterPlan || plan.updatedAt >= latestMatterPlan.updatedAt) {
        latestMatterPlan = plan;
      }
    }
    const matterWithPlan = latestMatterPlan && latestMatterPlan !== matter.executionPlan
      ? { ...matter, executionPlan: latestMatterPlan }
      : matter;

    return {
      matter: matterWithPlan,
      subtasks: overviewSubtasks,
      edges,
      timeline: projectedTimeline,
      decisions,
      artifacts,
      inputArtifacts: [...inputArtifactMap.values()],
      documents,
      runsByTask,
      reviewsByTask,
      ...(Object.keys(executionPlansByChain).length > 0 ? { executionPlansByChain } : {}),
      ...(engineSessions.length > 0 ? { engineSessions } : {}),
      ...(page ? { threadPage: {
        rootTurnIncluded,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      } } : {}),
      ...(matter.activeAsyncCommands?.length ? { activeAsyncCommands: matter.activeAsyncCommands } : {}),
      ...(matter.activeAsyncSubagents?.length ? { activeAsyncSubagents: matter.activeAsyncSubagents } : {}),
      ...(matter.activeWakeupWatches?.length ? { activeWakeupWatches: matter.activeWakeupWatches } : {}),
    };
  }

  private matterMailItems(mails: MailboxMessage[]) {
    const mailTimelineItemById = new Map<string, MatterTimelineItem>();
    for (const m of mails) {
      const item: MatterTimelineItem = {
        id: `mail:${m.id}`,
        kind: "mail",
        at: m.createdAt,
        ...(m.taskId ? { taskId: m.taskId } : {}),
        ...(m.fromAgentId ? { fromAgentId: m.fromAgentId } : {}),
        ...(m.toAgentId ? { toAgentId: m.toAgentId } : {}),
        subKind: m.kind,
        title: m.subject,
        body: m.body,
        ...(m.artifactIds.length ? { artifactIds: m.artifactIds } : {}),
        ...(m.metadata ? { metadata: m.metadata } : {}),
      };
      mailTimelineItemById.set(m.id, item);
    }
    return mailTimelineItemById;
  }

  /** A lightweight navigation index and a hydrated page must link and order the same turns. */
  private projectMatterTurns(
    matter: { task: BackgroundTask; ownerAgentId?: string },
    followups: BackgroundTask[],
    runsByTask: Record<string, MatterRunSummary>,
    matterTimeline: MatterTimelineItem[],
    mailTimelineItemById: Map<string, MatterTimelineItem>,
    {
      page, activeSubtaskIds, activeRelayMailIds, latestLifecycleMailAtByTaskId,
      anchorActiveChildrenAfterLead = (_taskId, at) => at,
    }: {
      page?: { since?: number; beforeAt?: number };
      activeSubtaskIds?: Set<string>;
      activeRelayMailIds?: Set<string>;
      latestLifecycleMailAtByTaskId?: Map<string, number>;
      anchorActiveChildrenAfterLead?: (taskId: string, at: number) => number;
    },
  ) {
    // Link each follow-up task to its triggering boss_instruction mail so turns stay paired and never jump below later messages.
    const isTrigger = (item: MatterTimelineItem) => item.kind === "mail" && item.subKind === "boss_instruction"
      && !item.metadata?.approvalId && !item.metadata?.reviewTaskId && item.metadata?.deliveryMode !== "steer";
    const instructionMails = [...mailTimelineItemById.values()].filter(isTrigger).sort((a, b) => a.at - b.at);
    const instructionMailByFollowup = new Map<string, MatterTimelineItem>();
    const claimedMailIds = new Set<string>();
    for (const m of instructionMails) {
      const linkedId = typeof m.metadata?.followupTaskId === "string" ? m.metadata.followupTaskId : undefined;
      if (linkedId) {
        instructionMailByFollowup.set(linkedId, m);
        claimedMailIds.add(m.id);
      }
    }
    for (const f of followups) {
      if (claimedMailIds.size === instructionMails.length) break;
      if (instructionMailByFollowup.has(f.id)) continue;
      // Legacy records without metadata.followupTaskId: match nearest unclaimed boss_instruction created at or just before f.
      let bestMail: MatterTimelineItem | undefined;
      for (const m of instructionMails) {
        if (claimedMailIds.has(m.id)) continue;
        if (m.at <= f.createdAt + 2_000) {
          if (!bestMail || Math.abs(f.createdAt - m.at) <= Math.abs(f.createdAt - bestMail.at)) {
            bestMail = m;
          }
        }
      }
      if (bestMail) {
        instructionMailByFollowup.set(f.id, bestMail);
        claimedMailIds.add(bestMail.id);
        if (page) bestMail.metadata = { ...bestMail.metadata, followupTaskId: f.id };
      }
    }
    if (page) {
      const outsidePage = new Set(instructionMails.filter((mail) => !claimedMailIds.has(mail.id)
        && (mail.at < (page.since ?? 0) || mail.at >= (page.beforeAt ?? Infinity) - 2_000))
        .map((mail) => mail.id));
      matterTimeline = matterTimeline.filter(({ id }) => !outsidePage.has(id));
    }

    // Collaboration / steer / review / decision events that can happen mid-turn during a lead run.
    // Exclude currently-active child subtasks/reviews and their relay invites so a running lead turn
    // does not get pushed below the async children it just dispatched.
    const inTurnEvents = matterTimeline.filter((item) => !(
      isTrigger(item)
      || (item.kind === "subtask_event" && (item.metadata?.plannedSubtask === true || (item.taskId && activeSubtaskIds?.has(item.taskId))))
      || (item.kind === "mail" && item.subKind === "delegate" && typeof item.metadata?.stepKey === "string")
      || activeRelayMailIds?.has(item.id)
    ));

    const rootRun = runsByTask[matter.task.id];
    const rootIsActive = matter.task.status === "queued" || matter.task.status === "running";
    const firstFollowupRunStartAt = followups
      .map((f) => runsByTask[f.id]?.startedAt)
      .find((ts): ts is number => ts !== undefined);
    let latestRootInTurnAt = matter.task.createdAt;
    if (rootIsActive) {
      for (const ev of inTurnEvents) {
        if (ev.at >= matter.task.createdAt && (firstFollowupRunStartAt === undefined || ev.at < firstFollowupRunStartAt)) {
          latestRootInTurnAt = Math.max(latestRootInTurnAt, ev.at);
        }
      }
    }
    let prevLeadEndAt = rootIsActive
      ? Math.max(matter.task.createdAt, rootRun?.updatedAt ?? matter.task.updatedAt, latestRootInTurnAt)
      : ((rootRun && rootRun.status !== "running" ? rootRun.updatedAt : undefined)
        ?? matter.task.finishedAt
        ?? rootRun?.updatedAt
        ?? matter.task.updatedAt);
    if (rootIsActive) {
      prevLeadEndAt = anchorActiveChildrenAfterLead(matter.task.id, prevLeadEndAt);
    }
    // root_interim (orderGroup 4) and followup (orderGroup 3) sort after boss_instruction (2) on ties,
    // so queued instructions arriving during an active turn need a strictly larger sort timestamp.
    let prevLeadNeedsStrictAfter = rootIsActive;

    for (let i = 0; i < followups.length; i += 1) {
      const f = followups[i]!;
      const nextF = followups[i + 1];
      const fRun = runsByTask[f.id];
      const liveResult = f.result;
      const fArts = (liveResult?.artifacts ?? []).map((a) => a.id);

      const linkedMail = instructionMailByFollowup.get(f.id);
      if (linkedMail && !linkedMail.artifactIds?.length && f.attachmentIds?.length) {
        linkedMail.artifactIds = [...f.attachmentIds];
      }
      const minFollowupStartAt = prevLeadNeedsStrictAfter ? prevLeadEndAt + 1 : prevLeadEndAt;
      const rawAnchorAt = Math.max(f.createdAt, linkedMail?.at ?? f.createdAt);
      if (linkedMail && linkedMail.at < minFollowupStartAt) {
        linkedMail.metadata = { ...linkedMail.metadata, displayAt: linkedMail.at };
        linkedMail.at = minFollowupStartAt;
      }

      const anchorAt = Math.max(rawAnchorAt, minFollowupStartAt);
      const displayAt = f.finishedAt ?? fRun?.updatedAt ?? fRun?.startedAt ?? rawAnchorAt;

      const nextRunStartAt = nextF ? runsByTask[nextF.id]?.startedAt : undefined;
      let latestInTurnCollabAt = anchorAt;
      if (f.status === "running") {
        const inTurnStart = Math.min(rawAnchorAt, fRun?.startedAt ?? rawAnchorAt);
        for (const ev of inTurnEvents) {
          if (ev.at >= inTurnStart && (nextRunStartAt === undefined || ev.at < nextRunStartAt)) {
            latestInTurnCollabAt = Math.max(latestInTurnCollabAt, ev.at);
          }
        }
      }

      const latestFollowupLifecycleAt = latestLifecycleMailAtByTaskId?.get(f.id) ?? 0;
      const naturalEndAt = f.status === "running"
        ? Math.max(anchorAt, fRun?.updatedAt ?? anchorAt, latestInTurnCollabAt, latestFollowupLifecycleAt)
        : Math.max(anchorAt, displayAt, latestFollowupLifecycleAt);
      const sortAt = nextRunStartAt !== undefined && nextRunStartAt > anchorAt
        ? Math.max(anchorAt, Math.min(naturalEndAt, nextRunStartAt - 1))
        : naturalEndAt;

      prevLeadEndAt = (f.status === "queued" || f.status === "running")
        ? anchorActiveChildrenAfterLead(f.id, sortAt)
        : sortAt;
      prevLeadNeedsStrictAfter = true;

      const subKind = f.status === "completed"
        ? "followup_completed"
        : f.status === "running"
          ? "followup_running"
          : f.status === "queued"
            ? "followup_queued"
            : f.status === "failed"
              ? "followup_failed"
              : f.status === "stopped"
                ? "followup_stopped"
                : "followup_interrupted";
      matterTimeline.push({
        id: `followup:${f.id}`,
        kind: "followup",
        at: sortAt,
        taskId: f.id,
        fromAgentId: f.assigneeAgentId ?? matter.ownerAgentId,
        subKind,
        title: f.title,
        body: liveResult?.text ?? "",
        ...(fArts.length ? { artifactIds: fArts } : {}),
        metadata: {
          status: f.status,
          createdAt: f.createdAt,
          displayAt,
          ...(typeof linkedMail?.metadata?.deliveryMode === "string"
            ? { deliveryMode: linkedMail.metadata.deliveryMode }
            : {}),
          ...(linkedMail?.metadata?.contextMode === "clean" || linkedMail?.metadata?.contextMode === "continue"
            ? { contextMode: linkedMail.metadata.contextMode }
            : {}),
          ...(typeof linkedMail?.metadata?.relayToProviderId === "string"
            ? { relayToProviderId: linkedMail.metadata.relayToProviderId }
            : {}),
          ...(typeof linkedMail?.metadata?.relayToModel === "string"
            ? { relayToModel: linkedMail.metadata.relayToModel }
            : {}),
          ...(typeof linkedMail?.metadata?.returnToProviderId === "string"
            ? { returnToProviderId: linkedMail.metadata.returnToProviderId }
            : {}),
          ...(f.finishedAt !== undefined ? { finishedAt: f.finishedAt } : {}),
          ...(f.error ? { error: f.error } : {}),
        },
      });
    }

    const timelineTieGroup = (item: MatterTimelineItem): number => {
      if (item.kind === "followup") return 2;
      if (item.kind === "mail" && item.subKind === "boss_instruction") return 1;
      return 0;
    };
    matterTimeline.sort((a, b) => (a.at - b.at) || (timelineTieGroup(a) - timelineTieGroup(b)));

    return matterTimeline;
  }

  getEffectiveMatterWorkingLedger(taskOrRootId: string): MatterWorkingLedger | undefined {
    const target = this.background.findTask(taskOrRootId);
    if (!target) return undefined;
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const rootTask = this.background.findTask(rootId);
    if (!rootTask) return undefined;
    return rootTask.workingLedger;
  }

  patchMatterWorkingLedger(
    taskOrRootId: string,
    patch: MatterLedgerPatchInput,
    ctx: { source: "agent" | "user" | "auto"; sourceTaskId?: string; now?: number; touchUpdatedAt?: boolean },
  ): { rootTaskId: string; ledger: MatterWorkingLedger; changed: boolean } {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const rootTask = this.background.task(rootId);
    const applied = applyMatterLedgerPatch(rootTask.workingLedger, patch, {
      source: ctx.source,
      sourceTaskId: ctx.sourceTaskId,
      now: ctx.now,
    });
    const { derived: _unused, ...persisted } = applied.ledger;
    if (applied.changed || !rootTask.workingLedger) {
      this.updateMatterMeta(rootId, {
        workingLedger: persisted,
        touchUpdatedAt: ctx.touchUpdatedAt ?? false,
      });
    }
    return { rootTaskId: rootId, ledger: persisted, changed: applied.changed || !rootTask.workingLedger };
  }

  saveCuratedMatterWorkingLedger(
    taskOrRootId: string,
    ledger: MatterWorkingLedger | undefined,
    opts?: { touchUpdatedAt?: boolean },
  ): { rootTaskId: string; ledger: MatterWorkingLedger | undefined } {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    if (!ledger) {
      return { rootTaskId: rootId, ledger: this.background.task(rootId).workingLedger };
    }
    const { derived: _unused, ...persisted } = ledger;
    this.updateMatterMeta(rootId, {
      workingLedger: persisted,
      touchUpdatedAt: opts?.touchUpdatedAt ?? false,
    });
    return { rootTaskId: rootId, ledger: persisted };
  }

  private listMatterExecutionPlansByChain(rootId: string): Record<string, MatterExecutionPlan> {
    const rows = this.db.prepare(
      `SELECT id, execution_plan_json AS executionPlanJson
       FROM background_tasks
       WHERE (id = ? OR root_task_id = ?)
         AND execution_plan_json IS NOT NULL
         AND execution_plan_json != ''`,
    ).all(rootId, rootId) as Array<{ id: string; executionPlanJson: string }>;
    const byChain: Record<string, MatterExecutionPlan> = {};
    for (const row of rows) {
      let parsed: MatterExecutionPlan | undefined;
      try {
        const raw = JSON.parse(row.executionPlanJson) as MatterExecutionPlan;
        if (raw && Array.isArray(raw.steps) && raw.steps.length > 0) {
          parsed = raw;
        }
      } catch {
        // Ignore malformed legacy payload.
      }
      if (!parsed) continue;
      const chainKey = parsed.chainStartTaskId?.trim() || row.id;
      const prev = byChain[chainKey];
      if (!prev || parsed.updatedAt > prev.updatedAt || (parsed.updatedAt === prev.updatedAt && parsed.revision > prev.revision)) {
        byChain[chainKey] = parsed;
      }
    }
    return byChain;
  }

  getMatterExecutionPlan(taskOrRootId: string): MatterExecutionPlan | undefined {
    const target = this.background.findTask(taskOrRootId);
    if (!target) return undefined;
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const { chainStartTaskId } = this.resolveTurnChainStartTaskId(rootId, target.id);
    const chainHeadTask = chainStartTaskId === target.id
      ? target
      : this.background.findTask(chainStartTaskId);
    const chainPlan = chainHeadTask?.executionPlan;
    if (
      chainPlan?.steps?.length
      && (
        !chainPlan.chainStartTaskId
        || chainPlan.chainStartTaskId === chainStartTaskId
        || Boolean(chainPlan.taskIds?.includes(chainStartTaskId))
      )
    ) {
      return chainPlan;
    }
    // Legacy compatibility: pre-migration followup plans were persisted on rootTask.execution_plan_json.
    if (chainStartTaskId !== rootId) {
      const rootTask = this.background.findTask(rootId);
      const rootPlan = rootTask?.executionPlan;
      if (
        rootPlan?.steps?.length
        && (
          rootPlan.chainStartTaskId === chainStartTaskId
          || rootPlan.updatedByTaskId === chainStartTaskId
          || Boolean(rootPlan.taskIds?.includes(chainStartTaskId))
        )
      ) {
        return rootPlan;
      }
    }
    return undefined;
  }

  private resolveFollowupPlanContext(rootId: string, taskId: string): {
    isAutoContinuation: boolean;
    sourceTaskId?: string;
  } {
    if (!taskId || taskId === rootId) return { isAutoContinuation: false };
    const task = this.background.findTask(taskId);
    if (!task || (task.taskKind !== "followup" && task.taskKind !== "recovery")) {
      return { isAutoContinuation: false };
    }
    const triggerMail = this.workspace.findFollowupTriggerMail(rootId, taskId);
    const triggerKind = typeof triggerMail?.metadata?.triggerKind === "string"
      ? triggerMail.metadata.triggerKind.trim()
      : "";
    const isAutoContinuation = Boolean(
      task.taskKind === "recovery"
      || triggerKind === "async_command_completed"
      || triggerKind === "async_subagent_completed"
      || triggerKind === "async_wakeup_triggered"
      || triggerKind === "auto_resume_dependency"
      || triggerKind === "auto_resume_schedule"
      || triggerKind === "signal_flow_wake"
      || triggerKind === "silent_continuity_advance"
      || triggerKind === "retry_with_runtime"
      || triggerKind === "engine_handoff"
      || triggerKind === "engine_return"
      || triggerMail?.metadata?.silentContinuity === true,
    );
    const sourceTaskId = typeof triggerMail?.metadata?.asyncSourceTaskId === "string" && triggerMail.metadata.asyncSourceTaskId.trim()
      ? triggerMail.metadata.asyncSourceTaskId.trim()
      : (typeof triggerMail?.metadata?.sourceTaskId === "string" && triggerMail.metadata.sourceTaskId.trim()
          ? triggerMail.metadata.sourceTaskId.trim()
          : undefined);
    return {
      isAutoContinuation,
      ...(sourceTaskId ? { sourceTaskId } : {}),
    };
  }

  private resolveTurnChainStartTaskId(rootId: string, taskId: string): {
    chainStartTaskId: string;
    isAutoContinuation: boolean;
  } {
    if (!taskId || taskId === rootId) {
      return { chainStartTaskId: rootId, isAutoContinuation: false };
    }
    let cur = taskId;
    let sawAutoContinuation = false;
    const visited = new Set<string>();
    for (let depth = 0; depth < 32; depth += 1) {
      if (cur === rootId) {
        return { chainStartTaskId: rootId, isAutoContinuation: sawAutoContinuation };
      }
      if (visited.has(cur)) break;
      visited.add(cur);
      const ctx = this.resolveFollowupPlanContext(rootId, cur);
      if (!ctx.isAutoContinuation) {
        return { chainStartTaskId: cur, isAutoContinuation: sawAutoContinuation };
      }
      sawAutoContinuation = true;
      if (ctx.sourceTaskId && !visited.has(ctx.sourceTaskId)) {
        const sourceTask = this.background.findTask(ctx.sourceTaskId);
        if (sourceTask && (sourceTask.id === rootId || sourceTask.rootTaskId === rootId)) {
          cur = ctx.sourceTaskId;
          continue;
        }
      }
      break;
    }
    // Fallback for auto-continuations without an explicit sourceTaskId: anchor to the latest
    // non-auto-continuation turn created at or before `taskId` (or `rootId`).
    const targetTask = this.background.findTask(taskId);
    const cutoff = targetTask?.createdAt ?? Number.POSITIVE_INFINITY;
    const followups = this.background.listFollowupsForMatter(rootId);
    for (let i = followups.length - 1; i >= 0; i -= 1) {
      const f = followups[i]!;
      if (f.createdAt > cutoff || f.id === taskId) continue;
      if (!this.resolveFollowupPlanContext(rootId, f.id).isAutoContinuation) {
        return { chainStartTaskId: f.id, isAutoContinuation: sawAutoContinuation };
      }
    }
    return { chainStartTaskId: rootId, isAutoContinuation: sawAutoContinuation };
  }

  recordMatterExecutionPlanFromTool(
    taskOrRootId: string,
    params: {
      toolName: string;
      input?: string;
      output?: string;
      taskId?: string;
      agentId?: string;
      channelId?: string;
      orgId?: string;
      chainStartTaskId?: string;
      now?: number;
    },
  ): MatterExecutionPlan | undefined {
    const parsed = extractExecutionPlanFromTool(params.toolName, params.input, params.output);
    if (!parsed) return undefined;
    const target = this.background.findTask(taskOrRootId);
    if (!target) return undefined;
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const rootTask = this.background.findTask(rootId);
    if (!rootTask) return undefined;
    if (params.channelId && rootTask.channelId && rootTask.channelId !== params.channelId) {
      return undefined;
    }
    if (params.orgId && rootTask.orgId && rootTask.orgId !== params.orgId) {
      return undefined;
    }
    const effectiveTaskId = params.taskId ?? target.id;
    const effectiveTask = effectiveTaskId === target.id ? target : (this.background.findTask(effectiveTaskId) ?? target);
    const effectiveTaskRoot = effectiveTask.taskKind === "matter" ? effectiveTask.id : (effectiveTask.rootTaskId ?? effectiveTask.id);
    if (effectiveTaskRoot !== rootId) {
      return undefined;
    }
    const resolvedChain = this.resolveTurnChainStartTaskId(rootId, effectiveTaskId);
    const resolvedChainStartTaskId = params.chainStartTaskId?.trim() || resolvedChain.chainStartTaskId;
    const chainHeadTask = resolvedChainStartTaskId === rootId
      ? rootTask
      : (this.background.findTask(resolvedChainStartTaskId) ?? effectiveTask);
    const directChainPlan = chainHeadTask.executionPlan;
    const prevPlan = (
      directChainPlan?.steps?.length
      && (
        !directChainPlan.chainStartTaskId
        || directChainPlan.chainStartTaskId === resolvedChainStartTaskId
        || Boolean(directChainPlan.taskIds?.includes(resolvedChainStartTaskId))
      )
    )
      ? directChainPlan
      : (
          resolvedChainStartTaskId !== rootId
          && rootTask.executionPlan?.steps?.length
          && (
            rootTask.executionPlan.chainStartTaskId === resolvedChainStartTaskId
            || rootTask.executionPlan.updatedByTaskId === resolvedChainStartTaskId
            || Boolean(rootTask.executionPlan.taskIds?.includes(resolvedChainStartTaskId))
          )
            ? rootTask.executionPlan
            : undefined
        );
    const merged = mergeMatterExecutionPlan(prevPlan, parsed, {
      taskId: effectiveTaskId,
      agentId: params.agentId ?? target.assigneeAgentId,
      chainStartTaskId: resolvedChainStartTaskId,
      now: params.now,
    });
    if (isExecutionPlanSemanticallyEqual(prevPlan, merged)) {
      return prevPlan;
    }
    this.background.updateMatterMeta(chainHeadTask.id, {
      executionPlan: merged,
      touchUpdatedAt: false,
    }, params.now ?? Date.now());
    return merged;
  }

  listMatterFollowupsWithResults(rootTaskId: string): BackgroundTask[] {
    return this.background
      .listFollowupsForMatter(rootTaskId)
      .map((f) => this.withTaskResults(f, false))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  listMatterArtifacts(rootTaskId: string): Artifact[] {
    const xray = this.getMatterXray(rootTaskId);
    return xray.artifacts;
  }

  listMatterRunWorkspaces(taskOrRootId: string): {
    runId: string;
    taskId: string;
    taskTitle: string;
    agentId: string | null;
    workspacePath: string;
    updatedAt: number;
  }[] {
    const target = this.background.task(taskOrRootId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const rootTask = this.background.task(rootId);
    const subtasks = this.background.listSubtasksForMatter(rootTask.id, true);
    const titleByTask = new Map<string, string>([
      [rootTask.id, rootTask.title],
      ...subtasks.map((sub): [string, string] => [sub.id, sub.title]),
    ]);
    const allIds = [...titleByTask.keys()];
    if (allIds.length === 0) return [];
    const rows = this.db.prepare(`SELECT id AS runId, background_task_id AS taskId,
      agent_id AS agentId, workspace_path AS workspacePath, updated_at AS updatedAt
      FROM runs
      WHERE background_task_id IN (SELECT value FROM json_each(?))
        AND workspace_path IS NOT NULL AND trim(workspace_path) != ''
      ORDER BY updated_at DESC LIMIT 24`).all(JSON.stringify(allIds)) as {
      runId: string;
      taskId: string;
      agentId: string | null;
      workspacePath: string;
      updatedAt: number;
    }[];
    return rows.map((row) => ({
      ...row,
      taskTitle: titleByTask.get(row.taskId) ?? row.taskId,
    }));
  }

  /**
   * Collects generic, domain-agnostic execution activity (workspace paths, touched local paths,
   * executed shell commands, and referenced backtick tokens) for the current Matter or channel.
   * Consumed by Workspace SPI plugins (e.g. Worktree, build/container inspectors) to highlight
   * resources created or touched by this task without coupling Keyline core to any VCS/domain.
   */
  collectWorkspaceTaskActivity(query: {
    taskId?: string;
    rootTaskId?: string;
    channelId?: string;
  }): WorkspaceTaskActivity | undefined {
    const taskRecord = query.taskId
      ? this.background.findTask(query.taskId)
      : (query.rootTaskId ? this.background.findTask(query.rootTaskId) : undefined);
    const resolvedRootId = query.rootTaskId
      ?? taskRecord?.rootTaskId
      ?? (taskRecord?.taskKind === "matter" ? taskRecord.id : undefined);
    const rootTask = resolvedRootId ? this.background.findTask(resolvedRootId) : taskRecord;

    const workspacePaths: string[] = [];
    const seenWorkspaces = new Set<string>();
    const addWorkspace = (raw?: string | null) => {
      if (typeof raw !== "string") return;
      const trimmed = raw.trim();
      if (!trimmed || seenWorkspaces.has(trimmed) || workspacePaths.length >= 24) return;
      seenWorkspaces.add(trimmed);
      workspacePaths.push(trimmed);
    };

    const runIdSet = new Set<string>();
    let startedAt: number | undefined;
    let latestUpdatedAt = 0;

    if (rootTask) {
      startedAt = rootTask.createdAt;
      addWorkspace(rootTask.workspacePath);
      if (rootTask.runId) runIdSet.add(rootTask.runId);
      const subtasks = this.background.listSubtasksForMatter(rootTask.id, true);
      const followups = this.background.listFollowupsForMatter(rootTask.id);
      const taskIds = new Set<string>([rootTask.id]);
      for (const t of [...subtasks, ...followups]) {
        taskIds.add(t.id);
        addWorkspace(t.workspacePath);
        if (t.runId) runIdSet.add(t.runId);
      }
      if (taskRecord) {
        taskIds.add(taskRecord.id);
        addWorkspace(taskRecord.workspacePath);
        if (taskRecord.runId) runIdSet.add(taskRecord.runId);
      }
      const idListJson = JSON.stringify([...taskIds]);
      const runRows = this.db.prepare(`SELECT id, workspace_path AS workspacePath, updated_at AS updatedAt
        FROM runs
        WHERE background_task_id IN (SELECT value FROM json_each(?))
           OR foreground_task_id IN (SELECT value FROM json_each(?))
           OR topic_id IN (SELECT value FROM json_each(?))
        ORDER BY updated_at DESC LIMIT 40`).all(idListJson, idListJson, idListJson) as {
        id: string;
        workspacePath: string | null;
        updatedAt: number;
      }[];
      for (const row of runRows) {
        runIdSet.add(row.id);
        addWorkspace(row.workspacePath);
        if (row.updatedAt > latestUpdatedAt) latestUpdatedAt = row.updatedAt;
      }
    } else if (query.channelId) {
      const runRows = this.db.prepare(`SELECT id, workspace_path AS workspacePath, created_at AS createdAt, updated_at AS updatedAt
        FROM runs
        WHERE channel_id = ?
        ORDER BY updated_at DESC LIMIT 12`).all(query.channelId) as {
        id: string;
        workspacePath: string | null;
        createdAt: number;
        updatedAt: number;
      }[];
      for (const row of runRows) {
        runIdSet.add(row.id);
        addWorkspace(row.workspacePath);
        if (startedAt === undefined || row.createdAt < startedAt) startedAt = row.createdAt;
        if (row.updatedAt > latestUpdatedAt) latestUpdatedAt = row.updatedAt;
      }
    }

    const runIds = [...runIdSet].slice(0, 48);
    if (runIds.length === 0 && workspacePaths.length === 0) {
      return undefined;
    }

    const home = homedir();
    const touchedPaths: string[] = [];
    const seenPaths = new Set<string>();
    const addPath = (raw: string) => {
      if (touchedPaths.length >= 160) return;
      let clean = raw.trim().replace(/^['"`(\[{<]+|['"`)\]}>.,;:!?]+$/g, "");
      if (!clean || clean.length < 3 || clean.length > 400) return;
      if (clean.startsWith("~/")) clean = join(home, clean.slice(2));
      if (
        clean.startsWith("/usr/")
        || clean.startsWith("/bin/")
        || clean.startsWith("/sbin/")
        || clean.startsWith("/dev/")
        || clean.startsWith("/System/")
        || clean.startsWith("/Library/")
      ) {
        return;
      }
      if (!seenPaths.has(clean)) {
        seenPaths.add(clean);
        touchedPaths.push(clean);
      }
    };

    const commands: string[] = [];
    const seenCommands = new Set<string>();
    const addCommand = (raw: string) => {
      if (commands.length >= 80) return;
      const clean = raw.replace(/\s+/g, " ").trim();
      if (!clean) return;
      const bounded = clean.slice(0, 420);
      if (!seenCommands.has(bounded)) {
        seenCommands.add(bounded);
        commands.push(bounded);
      }
    };

    const referencedTokens: string[] = [];
    const seenTokens = new Set<string>();
    const addToken = (raw: string) => {
      if (referencedTokens.length >= 64) return;
      const clean = raw.trim();
      if (!clean || clean.length < 3 || clean.length > 96) return;
      if (!/^[a-zA-Z0-9._/-]+$/.test(clean)) return;
      if (!seenTokens.has(clean)) {
        seenTokens.add(clean);
        referencedTokens.push(clean);
      }
    };

    const urls: string[] = [];
    const seenUrls = new Set<string>();
    const addUrl = (raw: string) => {
      if (urls.length >= 40) return;
      const clean = raw.trim().replace(/[),.;:!?\]}>"'`]+$/g, "");
      if (!clean || clean.length < 10 || clean.length > 400) return;
      if (!seenUrls.has(clean)) {
        seenUrls.add(clean);
        urls.push(clean);
      }
    };

    const PATH_EXTRACT_RE = /(?:~\/|\/(?:Users|home|workspace|workspaces|repos|code|src|opt|var\/folders|tmp)\/)[^\s"'`<>)\]},;]+/g;
    const URL_EXTRACT_RE = /https?:\/\/[^\s"'`<>)\]},]+/g;
    const BACKTICK_TOKEN_RE = /`([a-zA-Z0-9._/-]{3,96})`/g;
    const extractTextSignals = (text: string | null | undefined, includeTokens: boolean) => {
      if (!text) return;
      // Sample both head and tail for long messages so bottom delivery summaries (links/paths/branches) are never cut off
      const sample = text.length > 6_000
        ? `${text.slice(0, 3_000)}\n${text.slice(-3_000)}`
        : text;
      for (const m of sample.match(PATH_EXTRACT_RE) ?? []) addPath(m);
      for (const u of sample.match(URL_EXTRACT_RE) ?? []) addUrl(u);
      if (includeTokens) {
        let match: RegExpExecArray | null;
        BACKTICK_TOKEN_RE.lastIndex = 0;
        while ((match = BACKTICK_TOKEN_RE.exec(sample)) !== null) {
          addToken(match[1]);
        }
      }
    };

    if (rootTask) {
      extractTextSignals(rootTask.title, true);
      extractTextSignals(rootTask.text, true);
      extractTextSignals(rootTask.bossSummary, true);
    }

    const PATH_INPUT_KEYS = [
      "file_path",
      "filePath",
      "path",
      "Path",
      "target_file",
      "TargetFile",
      "cwd",
      "Cwd",
      "workdir",
      "directory",
      "directoryPath",
      "sourceDir",
      "sourcePath",
      "workspacePath",
      "groupDir",
      "rootDir",
      "targetDir",
      "archivePath",
    ];
    const CMD_INPUT_KEYS = ["command", "cmd", "CommandLine", "script"];

    let toolCount = 0;
    if (runIds.length > 0) {
      const runIdsJson = JSON.stringify(runIds);
      const toolRows = this.db.prepare(`SELECT name, label, input, output
        FROM tool_executions
        WHERE run_id IN (SELECT value FROM json_each(?))
        ORDER BY rowid DESC LIMIT 160`).all(runIdsJson) as {
        name: string;
        label: string | null;
        input: string | null;
        output: string | null;
      }[];
      toolCount = toolRows.length;
      for (const row of toolRows.reverse()) {
        if (row.label) extractTextSignals(row.label, false);
        if (row.input) {
          const trimmed = row.input.trim();
          if (trimmed.startsWith("{")) {
            try {
              const parsed = JSON.parse(trimmed) as Record<string, unknown>;
              for (const k of PATH_INPUT_KEYS) {
                const v = parsed[k];
                if (typeof v === "string" && v.trim()) addPath(v);
              }
              for (const k of CMD_INPUT_KEYS) {
                const v = parsed[k];
                if (typeof v === "string" && v.trim()) {
                  addCommand(v);
                  extractTextSignals(v, false);
                }
              }
            } catch {
              extractTextSignals(trimmed, false);
            }
          } else {
            if (/bash|shell|exec|cmd|command|terminal/i.test(row.name)) {
              addCommand(trimmed);
            }
            extractTextSignals(trimmed, false);
          }
        }
        if (row.output) {
          extractTextSignals(row.output, false);
        }
      }

      const msgRows = this.db.prepare(`SELECT text
        FROM messages
        WHERE run_id IN (SELECT value FROM json_each(?))
        ORDER BY created_at DESC LIMIT 16`).all(runIdsJson) as { text: string }[];
      for (const msg of msgRows) {
        extractTextSignals(msg.text, true);
      }
    }

    if (rootTask) {
      try {
        const docs = this.workspace.listDocuments({ rootTaskId: rootTask.id, limit: 6 });
        for (const doc of docs) {
          extractTextSignals(doc.title, true);
          extractTextSignals(doc.content, true);
        }
      } catch { /* ignore */ }
    }

    const signature = [
      runIds.length,
      toolCount,
      workspacePaths.length,
      touchedPaths.length,
      commands.length,
      referencedTokens.length,
      urls.length,
      latestUpdatedAt,
    ].join(":");

    return {
      signature,
      workspacePaths,
      touchedPaths,
      commands,
      referencedTokens,
      urls,
      ...(startedAt !== undefined ? { startedAt } : {}),
    };
  }

  listInboxItems(includeResolved = false, orgId?: string, precomputedMatters?: readonly MatterSummary[]): InboxItem[] {
    const dismissed = this.workspace.listDismissedInboxIds();
    const items: InboxItem[] = [];

    // 1. Decisions (pending approvals + optional resolved history)
    const approvals = this.workspace.listApprovals({
      ...(orgId ? { orgId } : {}),
      ...(includeResolved ? {} : { status: "pending" }),
      limit: 60,
    });
    for (const ap of approvals) {
      const id = `inbox:decision:${ap.id}`;
      const isPending = ap.status === "pending";
      if (!includeResolved && (!isPending || dismissed.has(id))) continue;
      items.push({
        id,
        kind: "decision",
        title: ap.title,
        summary: extractReadableSummary(ap.summary, 160) || "需要你确认后继续推进",
        status: isPending ? "pending" : "resolved",
        channelId: ap.channelId,
        ...(ap.rootTaskId ? { rootTaskId: ap.rootTaskId } : {}),
        agentId: ap.agentId,
        approval: ap,
        createdAt: ap.createdAt,
        updatedAt: ap.resolvedAt ?? ap.createdAt,
      });
    }

    // 2. Delivered Matters awaiting user action (aligned with `disposition`)
    const precomputedById = precomputedMatters?.length
      ? new Map(precomputedMatters.map((m) => [m.task.id, m]))
      : undefined;
    const completedRaw = this.background.listMatters({
      orgId, phase: "completed", limit: 40,
      ...(!includeResolved ? { scheduleList: "visible" } as const : {}),
    });
    const missingCompleted = completedRaw.filter((task) => !precomputedById?.has(task.id));
    const missingSummaries = new Map(this.buildMatterSummaries(missingCompleted, true).map((m) => [m.task.id, m]));
    const completedMatters = completedRaw.map((task) => precomputedById?.get(task.id) ?? missingSummaries.get(task.id)!);
    for (const matter of completedMatters) {
      const updatedAt = matter.lastDeliveredAt ?? matter.task.finishedAt ?? matter.task.updatedAt;
      const id = `inbox:matter:${matter.task.id}`;
      const isPending = (matter.interactionState ?? (matter.pendingDecisionCount > 0 ? "awaiting_approval" : matter.disposition === "needs_action" ? "needs_review" : matter.disposition)) === "needs_review";
      const isClosed = (matter.interactionState ?? matter.disposition) === "closed";
      if (!includeResolved && !isPending) continue;
      if (includeResolved && !isPending && !isClosed) continue;
      items.push({
        id,
        kind: "matter_completed",
        title: matter.task.title,
        summary: extractReadableSummary(matter.bossSummary, 160)
          || extractReadableSummary(matter.task.result?.text, 160)
          || "负责人已完成该事项，点击查看交付成果",
        status: isPending ? "pending" : "resolved",
        ...(matter.task.channelId ? { channelId: matter.task.channelId } : {}),
        rootTaskId: matter.task.id,
        agentId: matter.ownerAgentId,
        matter,
        createdAt: matter.task.createdAt,
        updatedAt,
      });
    }

    // 4. Standalone staged side-effect actions awaiting human sign-off (not attached to a Matter)
    const standaloneStaged = this.stagedActions.list({
      ...(orgId ? { orgId } : {}),
      standaloneOnly: true,
      ...(includeResolved ? {} : { status: ["staged", "failed"] }),
      limit: 60,
    });
    for (const act of standaloneStaged) {
      const id = `inbox:staged:${act.id}`;
      const isPending = act.status === "staged" || act.status === "failed";
      if (!includeResolved && (!isPending || dismissed.has(id))) continue;
      if (includeResolved && !isPending && act.status !== "executed" && act.status !== "cancelled") continue;
      items.push({
        id,
        kind: "staged_action",
        title: act.title,
        summary: act.summary || (act.error ? `执行失败：${act.error}` : "已暂存外部/本地写操作，待你确认执行"),
        status: isPending ? "pending" : "resolved",
        ...(act.agentId ? { agentId: act.agentId } : {}),
        stagedAction: act,
        createdAt: act.createdAt,
        updatedAt: act.executedAt ?? act.updatedAt,
      });
    }

    items.sort((a, b) => {
      if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
      const rank = { decision: 0, staged_action: 1, matter_completed: 2 } as const;
      if (a.status === "pending" && rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
      return b.updatedAt - a.updatedAt;
    });
    return items;
  }

  setRunExternalSession(runId: string, externalSessionId: string) {
    this.db.prepare("UPDATE runs SET external_session_id = ?, updated_at = ? WHERE id = ?")
      .run(externalSessionId, Date.now(), runId);
    this.invalidateRunCache(runId);
  }

  setRunWorkspacePath(runId: string, workspacePath: string) {
    this.db.prepare("UPDATE runs SET workspace_path = ?, updated_at = ? WHERE id = ?")
      .run(workspacePath, Date.now(), runId);
    this.invalidateRunCache(runId);
  }

  runCliLogs(runId: string, limit = 200): { seq: number; stream: string; line: string; createdAt: number }[] {
    const rows = this.db.prepare(`SELECT seq, created_at AS createdAt, payload FROM events
      WHERE run_id = ? AND kind = 'cli_log' ORDER BY seq DESC LIMIT ?`)
      .all(runId, Math.max(1, Math.min(500, limit))) as { seq: number; createdAt: number; payload: string }[];
    return rows.reverse().map(({ seq, createdAt, payload }) => {
      const data = unpack<{ stream?: string; line?: string }>(payload);
      return { seq, stream: data.stream ?? "stdout", line: data.line ?? "", createdAt };
    });
  }

  readArtifactBytes(id: string, maxBytes = MAX_IN_MEMORY_ARTIFACT_READ_BYTES): Buffer {
    const artifact = this.artifact(id);
    return this.readArtifact(id, 0, artifact.size, maxBytes).buffer;
  }

  resolveArtifactBlobPath(id: string): { artifact: Artifact; path: string; rootPath: string } {
    const row = this.db.prepare("SELECT id, name, mime_type AS mimeType, size, created_at AS createdAt, org_id AS orgId FROM artifacts WHERE id = ?")
      .get(id) as (Artifact & { orgId?: string | null }) | undefined;
    if (!row) throw new Error("未找到附件。");
    const artifact: Artifact = {
      id: row.id,
      name: row.name,
      mimeType: row.mimeType,
      size: row.size,
      createdAt: row.createdAt,
    };
    const primaryPath = this.artifactBlobPath(artifact.id, row.orgId ?? null);
    const orgForLegacy = row.orgId ? this.workspace.findOrganization(row.orgId) : undefined;
    const legacyOrgPath = orgForLegacy ? this.workspace.legacyOrgArtifactPath(orgForLegacy, artifact.id) : undefined;
    const fallbackPath = join(this.blobs, artifact.id);
    const resolvedPath = existsSync(primaryPath)
      ? primaryPath
      : (legacyOrgPath && existsSync(legacyOrgPath) ? legacyOrgPath : fallbackPath);
    if (!existsSync(resolvedPath)) {
      throw new Error("未找到附件文件。");
    }
    return { artifact, path: resolvedPath, rootPath: this.dataDir };
  }

  stopQueuedBackgroundTask(id: string, reason?: string) {
    const at = Date.now();
    this.transaction(() => {
      const task = this.background.findTask(id);
      this.background.finishQueued(id, "stopped", at, reason);
      if (task?.rootTaskId && task.rootTaskId !== task.id && task.taskKind === "subtask") {
        this.background.recomputeMatterProgress(task.rootTaskId, at);
      }
    });
  }

  stopOrphanBackgroundTask(id: string): boolean {
    const at = Date.now();
    return this.transaction(() => {
      const task = this.background.findTask(id);
      if (!task || (task.status !== "queued" && task.status !== "running")) return false;
      if (task.runId) {
        this.db.prepare("UPDATE runs SET status = 'stopped', updated_at = ? WHERE id = ? AND status = 'running'")
          .run(at, task.runId);
        this.invalidateRunCache(task.runId);
      }
      const stopped = this.background.forceStopTask(id, at);
      if (stopped && task.rootTaskId && task.rootTaskId !== task.id && task.taskKind === "subtask") {
        this.background.recomputeMatterProgress(task.rootTaskId, at);
      }
      return stopped;
    });
  }

  deleteBackgroundTask(id: string): { deleted: boolean; deletedIds: string[]; channelId?: string } {
    const target = this.background.findTask(id);
    if (!target) return { deleted: false, deletedIds: [] };

    const collected = new Set<string>([target.id]);
    const queue = [target.id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const rows = this.db.prepare(
        "SELECT id FROM background_tasks WHERE root_task_id = ? OR parent_task_id = ?",
      ).all(current, current) as { id: string }[];
      for (const row of rows) {
        if (!collected.has(row.id)) {
          collected.add(row.id);
          queue.push(row.id);
        }
      }
    }

    const deletedIds = [...collected];
    const placeholders = deletedIds.map(() => "?").join(", ");
    const at = Date.now();

    this.transaction(() => {
      const runRows = this.db.prepare(
        `SELECT DISTINCT run_id AS runId FROM background_tasks WHERE id IN (${placeholders}) AND run_id IS NOT NULL`,
      ).all(...deletedIds) as { runId: string }[];
      for (const row of runRows) {
        this.db.prepare("UPDATE runs SET status = 'stopped', updated_at = ? WHERE id = ? AND status = 'running'")
          .run(at, row.runId);
      }

      this.db.prepare(`UPDATE runs SET topic_id = NULL WHERE topic_id IN (${placeholders})`).run(...deletedIds);
      this.db.prepare(`UPDATE runs SET foreground_task_id = NULL WHERE foreground_task_id IN (${placeholders})`).run(...deletedIds);
      this.invalidateRunCache();
      this.db.prepare(`DELETE FROM channel_sessions WHERE task_id IN (${placeholders})`).run(...deletedIds);
      this.db.prepare(`DELETE FROM agent_mailbox WHERE task_id IN (${placeholders}) OR root_task_id IN (${placeholders})`)
        .run(...deletedIds, ...deletedIds);
      this.db.prepare(`DELETE FROM approval_requests WHERE task_id IN (${placeholders}) OR root_task_id IN (${placeholders})`)
        .run(...deletedIds, ...deletedIds);
      this.db.prepare(`UPDATE tool_drafts SET root_task_id = NULL WHERE root_task_id IN (${placeholders})`).run(...deletedIds);
      this.db.prepare(`UPDATE usage_ledger SET root_task_id = NULL WHERE root_task_id IN (${placeholders})`).run(...deletedIds);

      const docRows = this.db.prepare(
        `SELECT id FROM matter_documents WHERE root_task_id IN (${placeholders})`,
      ).all(...deletedIds) as { id: string }[];
      this.db.prepare(`DELETE FROM matter_documents WHERE root_task_id IN (${placeholders})`).run(...deletedIds);

      for (const taskId of deletedIds) {
        this.db.prepare("DELETE FROM inbox_dismissals WHERE item_id = ?").run(`inbox:matter:${taskId}`);
      }
      for (const docRow of docRows) {
        this.db.prepare("DELETE FROM inbox_dismissals WHERE item_id LIKE ?").run(`inbox:plan:${docRow.id}:%`);
      }

      const childIds = deletedIds.filter((tid) => tid !== target.id);
      if (childIds.length > 0) {
        const childPlaceholders = childIds.map(() => "?").join(", ");
        this.db.prepare(`DELETE FROM background_tasks WHERE id IN (${childPlaceholders})`).run(...childIds);
      }
      this.db.prepare("DELETE FROM background_tasks WHERE id = ?").run(target.id);
    });

    // Clean up Keyline's internal matter shared directory only (never external user paths).
    try {
      const safeId = target.id.replace(/[^a-zA-Z0-9._-]/g, "-");
      const mattersBase = resolve(join(this.orgWorkspaceRoot(target.orgId), "matters"));
      const matterDir = resolve(join(mattersBase, safeId));
      if (matterDir.startsWith(mattersBase + sep) && existsSync(matterDir)) {
        rmSync(matterDir, { recursive: true, force: true });
      }
    } catch { /* non-fatal directory cleanup */ }

    return { deleted: true, deletedIds, channelId: target.channelId };
  }

  failQueuedBackgroundTask(id: string, error: string) {
    this.transaction(() => this.background.finishQueued(id, "failed", Date.now(), error));
  }

  retryBackgroundTask(id: string): string {
    return this.transaction(() => this.background.retry(id, Date.now()));
  }

  recentBackgroundStatuses() {
    return this.background.recentStatuses().map(({ title, status }) => ({
      title: CREDENTIAL_IN_MEMORY.test(title) ? "后台任务" : boundText(title, 180),
      status,
    }));
  }

  backgroundSnapshot(beforeTaskId?: string, channelId?: string) {
    const { tasks, ...page } = this.background.taskPage(beforeTaskId, channelId);
    return {
      ...page,
      tasks: tasks.map((task) => this.withTaskResults(task, true)),
      schedules: beforeTaskId ? [] : this.background.schedules(channelId),
    };
  }

  listAllBackgroundTasks(limit = 80, orgId?: string) {
    return this.background.listAllTasks(limit, orgId).map((task) => this.withTaskResults(task, true));
  }

  listTaskSchedules(channelId?: string, orgId?: string) {
    return this.background.schedules(channelId, orgId);
  }

  backgroundDetail(id: string, includeDiscussion = true): BackgroundTaskDetail {
    const task = this.withTaskResults(this.workTask(id));
    const row = task.runId ? this.db.prepare(`SELECT ${runColumns}
      FROM runs r LEFT JOIN conversation_restarts marker ON marker.after_run_id = r.id
      WHERE r.id = ?`).get(task.runId) as RunRow | undefined : undefined;
    const { messages, runs } = this.readRuns(row ? [row] : []);
    const relatedMessages = this.relatedMessages(task);
    const discussion = includeDiscussion && task.mode === "foreground" ? this.topicDiscussion(task) : undefined;
    return { task, messages, ...(runs[0] ? { run: runs[0] } : {}),
      ...(relatedMessages.length ? { relatedMessages } : {}),
      ...(discussion ? { discussion } : {}),
    };
  }

  private topicDiscussion(task: BackgroundTask): BackgroundTaskDetail["discussion"] {
    const anchorRunId = this.topicAnchorRunId(task);
    if (!anchorRunId) return undefined;
    const anchor = task.sourceMessageId
      ? this.db.prepare(`SELECT ${messageColumns} FROM messages m WHERE m.id = ?`).get(task.sourceMessageId) as MessageRow | undefined
      : this.db.prepare(`SELECT ${messageColumns} FROM messages m WHERE m.run_id = ? AND m.role = 'user'`).get(anchorRunId) as MessageRow | undefined;
    const rows = this.db.prepare(`SELECT ${runFields}, NULL AS restartAfter
      FROM runs r WHERE r.topic_id = ? ORDER BY r.rowid`).all(task.id) as unknown as RunRow[];
    const tasks = this.background.fromTopic(task.id).map((task) => ({ ...task, text: boundText(task.text, 4 * 1024) }));
    return {
      ...(anchor ? { anchor: this.presentMessage(anchor) } : {}),
      ...this.readRuns(rows),
      ...(tasks.length ? { tasks } : {}),
    };
  }

  private relatedMessages(task: BackgroundTask) {
    const { id, runId, sourceRunId } = task;
    const rows = this.db.prepare(`SELECT ${messageColumns}
      FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE (r.foreground_task_id = ? OR r.background_task_id = ? OR r.id = ?) AND r.id IS NOT ?
        AND r.background_only = 0 AND (r.background_task_id IS NULL OR m.role = 'user')
      ORDER BY m.rowid DESC LIMIT 16`).all(id, id, sourceRunId ?? null, runId ?? null) as unknown as MessageRow[];
    return rows.reverse().map((row) => this.withMessageArtifacts(this.presentMessage(row)));
  }

  private isFilteredMessage(id: string) {
    const run = this.db.prepare(`SELECT r.status, r.error FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE m.id = ? AND m.role = 'assistant'`).get(id) as Pick<RunRow, "status" | "error"> | undefined;
    return !!run && hasFilteredReply(run.status, run.error);
  }

  private presentMessage({ attachments, replyTo, channelId, senderType, senderAgentId, mentions, externalOrigin, ...message }: MessageRow, filtered?: boolean): ConversationMessage {
    const reference = replyTo ? unpack<MessageReference>(replyTo) : undefined;
    if (reference?.role === "assistant" && this.isFilteredMessage(reference.id)) {
      reference.excerpt = "此回答已被模型服务过滤";
    }
    const hideText = message.role === "assistant" && (filtered ?? this.isFilteredMessage(message.id));
    const parsedMentions = mentions ? unpack<string[]>(mentions) : [];
    let parsedOrigin: MessageExternalOrigin | undefined;
    if (externalOrigin) {
      try {
        parsedOrigin = unpack<MessageExternalOrigin>(externalOrigin);
      } catch { /* ignore malformed origin */ }
    }
    const text = hideText ? "" : message.role === "assistant" ? projectLegacyPartnerReply(this.db, message) : message.text;
    return { ...message, text, attachments: unpack<Artifact[]>(attachments),
      ...(reference ? { replyTo: reference } : {}),
      ...(channelId ? { channelId } : {}),
      ...(senderType ? { senderType } : {}),
      ...(senderAgentId ? { senderAgentId } : {}),
      ...(parsedMentions.length ? { mentions: parsedMentions } : {}),
      ...(parsedOrigin ? { externalOrigin: parsedOrigin } : {}),
    };
  }

  private withMessageArtifacts(message: ConversationMessage) {
    if (message.role !== "assistant") return message;
    const outputs = this.taskResult(message.runId)?.artifacts ?? [];
    return { ...message, attachments: [...message.attachments, ...outputs] };
  }

  messageReference(id: string) {
    if (typeof id !== "string" || !UUID.test(id)) throw new Error("消息标识无效。");
    const row = this.db.prepare(`SELECT ${messageColumns} FROM messages m WHERE m.id = ?`).get(id) as MessageRow | undefined;
    if (!row) throw new Error("找不到要引用的消息。");
    return this.withMessageArtifacts(this.presentMessage(row));
  }

  workIdForQuote(message: ConversationMessage) {
    const run = this.taskRun(message.runId);
    if (!run) return undefined;
    if (run.topicId) return run.topicId;
    const anchored = this.background.foregroundAtMessage(run.id, message.id);
    if (anchored && this.background.visibleTask(anchored.id)) return anchored.id;
    if (run.backgroundTaskId) return run.backgroundTaskId;
    const work = run.foregroundTaskId ? this.background.visibleTask(run.foregroundTaskId) : undefined;
    return work && !work.discussionOnly && work.runId === run.id ? work.id : undefined;
  }

  workContext(taskId: string) {
    const { task, messages, relatedMessages } = this.backgroundDetail(taskId, false);
    return { task, messages: [...relatedMessages ?? [], ...messages.map((message) => this.withMessageArtifacts(message))]
      .sort((left, right) => left.createdAt - right.createdAt).slice(-16) };
  }

  comparisonRecord(taskId: string, currentRunId: string, limit = 2_200, includeDiscussion = false): TaskComparisonRecord | undefined {
    const task = this.background.findTask(taskId);
    if (!task) return undefined;
    const link = `keyline://task/${task.id}`;
    const at = Date.now();
    const discussionRunId = includeDiscussion && task.mode === "foreground" ? this.db.prepare(`
      SELECT r.id FROM runs r WHERE r.topic_id = ? AND r.id != ? AND r.id IS NOT ? AND ${REINJECTABLE_RUN}
      ORDER BY r.rowid DESC LIMIT 1
    `).get(task.id, currentRunId, task.runId ?? null, at)?.id : undefined;
    const rows = this.db.prepare(`
      SELECT m.id, m.role, m.text, m.created_at AS createdAt, r.id AS runId,
        r.background_only AS backgroundOnly, r.background_task_id AS backgroundTaskId, r.topic_id AS topicId,
        (${REINJECTABLE_RUN}) AS resultReadable
      FROM runs r JOIN messages m ON m.run_id = r.id
      WHERE r.id != ? AND (m.id = ? OR (r.id IN (?, ?) AND m.id IN (r.user_id, r.assistant_id)))
    `).all(at, currentRunId, task.sourceMessageId ?? null, task.runId ?? null, discussionRunId ?? null) as unknown as (
      Omit<ComparisonMessage, "link"> & {
        id: string; runId: string; backgroundOnly: number; backgroundTaskId: string | null;
        topicId: string | null; resultReadable: number;
      }
    )[];

    // Leave room for the identifiers, status and navigable source/result links when comparing
    // several records in a small context budget.
    const compact = limit < 1_000;
    const textBudget = Math.max(60, limit - 410);
    const excerpt = (text: string | undefined, max: number, share: number) =>
      text?.trim() && !CREDENTIAL_IN_MEMORY.test(text)
        ? boundText(text.trim(), Math.min(max, Math.floor(textBudget * share))) : undefined;
    const messageLink = (row: typeof rows[number]) => !row.topicId && (row.backgroundOnly || (row.backgroundTaskId && row.role === "assistant"))
      ? `keyline://task/${row.backgroundTaskId ?? task.id}` : `keyline://message/${row.id}`;
    const asMessage = (row: typeof rows[number] | undefined, max: number, share: number): ComparisonMessage | undefined => {
      // A direct lookup can cite the selected task's original user statement even when
      // memory changes exclude this turn from automatic context. Derived replies still need validity.
      if (!row || (row.role === "assistant" && !row.resultReadable)) return undefined;
      const text = excerpt(row.text, max, share);
      return text ? { role: row.role, text, link: messageLink(row), createdAt: row.createdAt } : undefined;
    };

    const sourceRow = rows.find(({ id }) => id === task.sourceMessageId);
    const ownerRequest = rows.find(({ role, runId }) => role === "user" && runId === task.runId);
    const source = asMessage(sourceRow, 360, discussionRunId ? .19 : .24);
    const latestRequest = !compact && ownerRequest?.id !== sourceRow?.id ? asMessage(ownerRequest, 240, .12) : undefined;
    const objective = !task.sourceMessageId ? excerpt(task.text, 360, .24) : undefined;
    const error = excerpt(task.error, 140, .12);
    // Only the current owning attempt contributes an outcome. A discussion reply can be linked to
    // the same topic without becoming a recorded task result.
    const ownerReply = rows.find(({ role, runId, resultReadable }) => role === "assistant" && runId === task.runId && resultReadable);
    const resultText = task.finishedAt === undefined ? undefined : excerpt(ownerReply?.text, 760, discussionRunId ? .38 : .48);
    const discussionRequest = !compact ? asMessage(rows.find(({ role, runId }) => role === "user" && runId === discussionRunId), 160, .09) : undefined;
    const discussionReply = asMessage(rows.find(({ role, runId }) => role === "assistant" && runId === discussionRunId), 240, .14);
    const outputArtifacts = task.status === "completed" && ownerRequest?.resultReadable
      ? this.taskResult(ownerRequest.runId)?.artifacts
      : undefined;
    const artifact = !compact ? outputArtifacts?.find(({ name }) => !CREDENTIAL_IN_MEMORY.test(name)) : undefined;
    const artifacts = artifact ? [{ ...artifact, name: boundText(artifact.name, 96) }] : undefined;
    const step = task.status === "running" && ownerRequest ? this.db.prepare(`
      SELECT COALESCE(label, name) AS label, status FROM tool_executions
      WHERE run_id = ? ORDER BY rowid DESC LIMIT 1
    `).get(ownerRequest.runId) as { label: string; status: ToolExecution["status"] } | undefined : undefined;
    const operation = excerpt(step?.label, 110, .28);
    return {
      id: task.id, title: excerpt(task.title, 140, .12) ?? "任务", link,
      status: task.status, updatedAt: task.updatedAt, finishedAt: task.finishedAt,
      error, objective, source, latestRequest,
      ...(discussionRequest || discussionReply ? { discussion: { request: discussionRequest, reply: discussionReply } } : {}),
      ...(step && operation ? { progress: { operation, status: step.status } } : {}),
      ...(resultText || outputArtifacts?.length ? {
        result: {
          text: resultText, link: ownerReply ? messageLink(ownerReply) : link,
          artifactCount: outputArtifacts?.length, artifacts,
        },
      } : {}),
    };
  }

  searchWork(query: string) {
    return this.background.searchWork(query.trim()).map((task) => this.withTaskResults(task, true));
  }

  historyAnchor(messageId: string): Snapshot {
    const message = this.messageReference(messageId);
    const run = this.taskRun(message.runId);
    if (run?.topicId) {
      const anchorRunId = this.topicAnchorRunId(this.workTask(run.topicId));
      return { ...this.mainAnchorSnapshot(anchorRunId), anchorTopicId: run.topicId };
    }
    if (!run || this.isBackgroundOnly(run.id) || (run.backgroundTaskId && message.role === "assistant")) {
      throw new Error("这条消息在任务详情中。");
    }
    return this.mainAnchorSnapshot(run.id);
  }

  private mainAnchorSnapshot(runId?: string, channelId?: string): Snapshot {
    if (!runId) return this.snapshot(undefined, channelId);
    const resolvedChannel = channelId ?? this.channelForRun(runId);
    const cursor = this.db.prepare(`SELECT r.id FROM runs r
      WHERE ${MAIN_DISPLAY_RUN} AND r.channel_id = ? AND r.rowid > (SELECT rowid FROM runs WHERE id = ?)
      ORDER BY r.rowid LIMIT 1 OFFSET ?`).get(resolvedChannel, runId, CONVERSATION_PAGE_SIZE / 2);
    return this.snapshot(typeof cursor?.id === "string" ? cursor.id : undefined, resolvedChannel);
  }

  createSchedule(input: ScheduleInput & { requestId: string; startPaused?: boolean; packRuleId?: string }) {
    return this.transaction(() => this.background.createSchedule(input, Date.now()));
  }

  setScheduleEnabled(id: string, enabled: boolean) {
    this.transaction(() => this.background.setScheduleEnabled(id, enabled, Date.now()));
  }

  updateSchedule(id: string, input: ScheduleInput) {
    return this.transaction(() => this.background.updateSchedule(id, input, Date.now()));
  }

  deleteSchedule(id: string) {
    this.transaction(() => this.background.deleteSchedule(id));
  }

  runScheduleNow(id: string) {
    return this.transaction(() => this.background.runScheduleNow(id, Date.now()));
  }

  scheduleHistory(id: string, limit = 16) {
    return this.background.scheduleHistory(id, limit).map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      ...(task.matterPhase ? { matterPhase: task.matterPhase } : {}),
      ...(task.scheduledAt !== undefined ? { scheduledAt: task.scheduledAt } : {}),
      createdAt: task.createdAt,
      ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
      ...(task.error ? { error: task.error } : {}),
    }));
  }

  materializeSchedules(now: number) {
    return this.background.hasDueSchedule(now) && this.transaction(() => this.background.materializeSchedules(now));
  }

  private runExtensions(runId: string): ExtensionHandoff[] {
    return this.db.prepare(`SELECT DISTINCT payload FROM events
      WHERE run_id = ? AND kind = 'extension_handoff' ORDER BY seq LIMIT 8`).all(runId)
      .map(({ payload }) => unpack<ExtensionHandoff>(String(payload)));
  }

  private taskResult(runId: string): BackgroundTask["result"] {
    const row = this.db.prepare(`SELECT a.text, u.attachments, r.status, r.error
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      WHERE r.id = ?`).get(runId) as (Pick<RunRow, "status" | "error"> & { text: string | null; attachments: string }) | undefined;
    if (!row) return undefined;
    const inputs = new Set(unpack<Artifact[]>(row.attachments).map(({ id }) => id));
    const artifacts = this.runArtifacts(runId).filter(({ id }) => !inputs.has(id));
    const extensions = this.runExtensions(runId);
    const text = hasFilteredReply(row.status, row.error) ? "" : row.text ?? "";
    if (!text && !artifacts.length && !extensions.length) return undefined;
    return { text, artifacts, ...(extensions.length ? { extensions } : {}) };
  }

  private previewTaskResult(result: BackgroundTask["result"], bytes: number): BackgroundTask["result"] {
    if (!result || Buffer.byteLength(JSON.stringify(result)) <= bytes) return result;
    const preview = { text: boundText(result.text, Math.floor(bytes / 12)), artifacts: result.artifacts.slice(0, 12) };
    // View handoffs contain their original input and must never be partially restored from a preview.
    return preview;
  }

  private withTaskResults(task: BackgroundTask, preview = false, omitAttempts = false): BackgroundTask {
    const fullResult = task.runId && task.finishedAt !== undefined ? this.taskResult(task.runId) : undefined;
    const result = preview ? this.previewTaskResult(fullResult, 64 * 1024) : fullResult;
    const prior = omitAttempts ? [] : this.db.prepare(`SELECT id AS runId, updated_at AS finishedAt, status, error FROM runs
      WHERE background_task_id = ? AND id != ? AND status != 'running' ORDER BY rowid DESC LIMIT 5`)
      .all(task.id, task.runId ?? "") as unknown as (Omit<NonNullable<BackgroundTask["previousAttempts"]>[number], "error">
      & { error: string | null })[];
    const previousAttempts = prior.reverse().map(({ error, ...attempt }) => {
      const fullResult = this.taskResult(attempt.runId);
      const result = preview ? this.previewTaskResult(fullResult, 8 * 1024) : fullResult;
      return { ...attempt, ...(error ? { error } : {}), ...(result ? { result } : {}) };
    });
    const topicReplyCount = task.mode === "foreground" && this.topicAnchorRunId(task)
      ? Number(this.db.prepare(`SELECT COUNT(*) AS count FROM runs r JOIN messages m ON m.run_id = r.id
        WHERE r.topic_id = ? AND (trim(m.text) != '' OR m.attachments != '[]')`).get(task.id)?.count ?? 0)
      : undefined;
    const dependsOn = this.workspace.listDependencies(task.id);
    return {
      ...task, ...(preview ? { text: boundText(task.text, 4 * 1024) } : {}),
      ...(dependsOn.length ? { dependsOn } : {}),
      ...(result ? { result } : {}), ...(previousAttempts.length ? { previousAttempts } : {}),
      ...(topicReplyCount === undefined ? {} : { topicReplyCount }),
    };
  }

  private sanitizeArtifactName(name: string): string {
    return name.replace(/[\\/:\u0000-\u001F\u007F]/g, "_").trim().slice(0, 160) || "attachment";
  }

  private runOutputArtifactCandidates(runId: string, name: string, size: number): Artifact[] {
    const normalizedName = this.sanitizeArtifactName(name).toLowerCase();
    const row = this.db.prepare(`SELECT u.attachments
      FROM runs r JOIN messages u ON u.id = r.user_id
      WHERE r.id = ?`).get(runId) as { attachments?: string } | undefined;
    const inputIds = new Set(row?.attachments ? unpack<Artifact[]>(row.attachments).map(({ id }) => id) : []);
    return this.runArtifacts(runId).filter(
      (art) => !inputIds.has(art.id)
        && art.size === size
        && art.name.trim().toLowerCase() === normalizedName,
    );
  }

  /**
   * Finds an already-published output artifact in the same run whose sanitized name,
   * byte size, and content match `sourcePath` using constant-memory streaming comparison,
   * excluding the run's user input attachments.
   */
  findMatchingRunOutputArtifactByFile(
    runId: string | null,
    name: string,
    sourcePath: string,
    size: number,
  ): Artifact | undefined {
    if (!runId) return undefined;
    for (const candidate of this.runOutputArtifactCandidates(runId, name, size)) {
      try {
        const { path: existingPath } = this.resolveArtifactBlobPath(candidate.id);
        if (filesEqualStreaming(existingPath, sourcePath)) {
          return candidate;
        }
      } catch {
        // Ignore unreadable blobs and continue checking remaining candidates
      }
    }
    return undefined;
  }

  /**
   * Finds an already-published output artifact in the same run whose sanitized name,
   * byte size, and content match `binary`, excluding the run's user input attachments.
   */
  findMatchingRunOutputArtifact(runId: string | null, name: string, binary: Buffer): Artifact | undefined {
    if (!runId) return undefined;
    for (const candidate of this.runOutputArtifactCandidates(runId, name, binary.length)) {
      try {
        const { path: existingPath } = this.resolveArtifactBlobPath(candidate.id);
        if (fileEqualsBufferStreaming(existingPath, binary)) {
          return candidate;
        }
      } catch {
        // Ignore unreadable blobs and continue checking remaining candidates
      }
    }
    return undefined;
  }

  resolveStagedUploadPath(stagedPath: string): string {
    const clean = typeof stagedPath === "string" ? stagedPath.trim() : "";
    if (!clean) throw new Error("暂存附件路径无效。");
    const stagedRootRaw = join(this.dataDir, "staged-uploads");
    if (!existsSync(stagedRootRaw)) throw new Error("暂存附件目录不存在。");
    const stagedRoot = realpathSync(stagedRootRaw);
    let canonical: string;
    try {
      canonical = realpathSync(clean);
    } catch {
      throw new Error("找不到暂存附件文件。");
    }
    if (!canonical.startsWith(stagedRoot + sep)) {
      throw new Error("安全校验失败：暂存附件路径越界。");
    }
    const st = statSync(canonical);
    if (!st.isFile() || st.size <= 0) {
      throw new Error("暂存附件为空或不是普通文件。");
    }
    return canonical;
  }

  putArtifactFromStagedFile(
    runId: string | null,
    name: string,
    mimeType: string,
    stagedPath: string,
    pending?: string[],
    explicitOrgId?: string | null,
  ): Artifact {
    const canonical = this.resolveStagedUploadPath(stagedPath);
    const stat = statSync(canonical);
    const artifact: Artifact = {
      id: randomUUID(),
      name: this.sanitizeArtifactName(name),
      mimeType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType) && mimeType.length < 128
        ? mimeType.toLowerCase() : "application/octet-stream",
      size: stat.size,
      createdAt: Date.now(),
    };
    const orgId = explicitOrgId !== undefined ? (explicitOrgId || null) : this.resolveOrgIdForRun(runId);
    const filename = this.artifactBlobPath(artifact.id, orgId);
    let moved = false;
    try {
      mkdirSync(join(filename, ".."), { recursive: true, mode: 0o700 });
      try {
        renameSync(canonical, filename);
        moved = true;
      } catch {
        copyFileSync(canonical, filename, fsConstants.COPYFILE_EXCL);
        moved = true;
        rmSync(canonical, { force: true });
      }
      try { chmodSync(filename, 0o600); } catch { /* ignore on platforms without POSIX chmod */ }
      this.db.prepare("INSERT INTO artifacts (id, run_id, name, mime_type, size, created_at, org_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(artifact.id, runId, artifact.name, artifact.mimeType, artifact.size, artifact.createdAt, orgId);
      if (runId) this.invalidateRunCache(runId);
      pending?.push(filename);
    } catch (error) {
      if (moved) rmSync(filename, { force: true });
      throw error;
    }
    return artifact;
  }

  putArtifactFromFile(
    runId: string | null,
    name: string,
    mimeType: string,
    sourcePath: string,
    pending?: string[],
    explicitOrgId?: string | null,
  ): Artifact {
    const stat = statSync(sourcePath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error("文件为空或不是普通文件。");
    }
    const artifact: Artifact = {
      id: randomUUID(),
      name: this.sanitizeArtifactName(name),
      mimeType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType) && mimeType.length < 128
        ? mimeType.toLowerCase() : "application/octet-stream",
      size: stat.size,
      createdAt: Date.now(),
    };
    const orgId = explicitOrgId !== undefined ? (explicitOrgId || null) : this.resolveOrgIdForRun(runId);
    const filename = this.artifactBlobPath(artifact.id, orgId);
    try {
      mkdirSync(join(filename, ".."), { recursive: true, mode: 0o700 });
      copyFileSync(sourcePath, filename, fsConstants.COPYFILE_EXCL);
      try { chmodSync(filename, 0o600); } catch { /* ignore on platforms without POSIX chmod */ }
      this.db.prepare("INSERT INTO artifacts (id, run_id, name, mime_type, size, created_at, org_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(artifact.id, runId, artifact.name, artifact.mimeType, artifact.size, artifact.createdAt, orgId);
      if (runId) this.invalidateRunCache(runId);
      pending?.push(filename);
    } catch (error) {
      rmSync(filename, { force: true });
      throw error;
    }
    return artifact;
  }

  putArtifact(
    runId: string | null,
    name: string,
    mimeType: string,
    binary: Buffer,
    pending?: string[],
    explicitOrgId?: string | null,
  ): Artifact {
    const artifact: Artifact = {
      id: randomUUID(),
      name: this.sanitizeArtifactName(name),
      mimeType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType) && mimeType.length < 128
        ? mimeType.toLowerCase() : "application/octet-stream",
      size: binary.length,
      createdAt: Date.now(),
    };
    const orgId = explicitOrgId !== undefined ? (explicitOrgId || null) : this.resolveOrgIdForRun(runId);
    const filename = this.artifactBlobPath(artifact.id, orgId);
    try {
      mkdirSync(join(filename, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(filename, binary, { flag: "wx", mode: 0o600, flush: !process.permission });
      this.db.prepare("INSERT INTO artifacts (id, run_id, name, mime_type, size, created_at, org_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(artifact.id, runId, artifact.name, artifact.mimeType, artifact.size, artifact.createdAt, orgId);
      if (runId) this.invalidateRunCache(runId);
      pending?.push(filename);
    } catch (error) {
      rmSync(filename, { force: true });
      throw error;
    }
    return artifact;
  }

  archiveSearchResult(runId: string, toolCallId: string, text: string): Artifact {
    const written: string[] = [];
    try {
      return this.transaction(() => {
        const existing = this.db.prepare("SELECT artifact_id FROM search_result_archives WHERE run_id = ? AND tool_call_id = ?")
          .get(runId, toolCallId);
        if (existing) return this.artifact(String(existing.artifact_id));
        // Run outputs appear in the conversation and workbench. The archive
        // belongs to its tool call and is read by reference when context is compacted.
        const orgId = this.resolveOrgIdForRun(runId);
        const artifact = this.putArtifact(null, "网页工具原文.txt", "text/plain", Buffer.from(text, "utf8"), written, orgId);
        this.db.prepare("INSERT INTO search_result_archives (run_id, tool_call_id, artifact_id) VALUES (?, ?, ?)")
          .run(runId, toolCallId, artifact.id);
        return artifact;
      });
    } catch (error) {
      for (const filename of written) rmSync(filename, { force: true });
      throw error;
    }
  }

  summarySearchRefs(sourceRuns: string[], summary: string): string[] {
    return this.db.prepare(`SELECT artifact_id FROM search_result_archives
      WHERE run_id IN (SELECT value FROM json_each(?)) AND instr(?, artifact_id) > 0`)
      .all(JSON.stringify(sourceRuns), summary).map(({ artifact_id }) => String(artifact_id));
  }

  private loadArtifactMediaProvenanceMap(): Record<string, ArtifactMediaProvenance> {
    const raw = this.workspace.getWorkspaceSettingJson<unknown>(ARTIFACT_MEDIA_PROVENANCE_SETTING_KEY);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return raw as Record<string, ArtifactMediaProvenance>;
  }

  recordArtifactMediaProvenance(artifactId: string, provenance: ArtifactMediaProvenance): void {
    if (!artifactId) return;
    const map = { ...this.loadArtifactMediaProvenanceMap(), [artifactId]: provenance };
    const keys = Object.keys(map);
    if (keys.length > MAX_MEDIA_PROVENANCE_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_MEDIA_PROVENANCE_ENTRIES)) {
        delete map[stale];
      }
    }
    this.workspace.setWorkspaceSettingJson(ARTIFACT_MEDIA_PROVENANCE_SETTING_KEY, map);
  }

  private hydrateArtifact<T extends Artifact>(artifact: T, map?: Record<string, ArtifactMediaProvenance>): T {
    const provenance = (map ?? this.loadArtifactMediaProvenanceMap())[artifact.id];
    if (!provenance || provenance.provider !== "keyline") return artifact;
    return { ...artifact, mediaProvenance: provenance };
  }

  artifact(id: string, orgId?: string | null): Artifact {
    const row = this.db.prepare(`
      SELECT id, name, mime_type AS mimeType, size, created_at AS createdAt
      FROM artifacts WHERE id = ? AND (? IS NULL OR org_id IS NULL OR org_id = ?)
    `).get(id, orgId ?? null, orgId ?? null) as Artifact | undefined;
    if (!row) throw new Error("未找到附件。");
    return this.hydrateArtifact(row);
  }

  runArtifacts(runId: string): Artifact[] {
    const rows = this.db.prepare("SELECT id, name, mime_type AS mimeType, size, created_at AS createdAt FROM artifacts WHERE run_id = ? ORDER BY rowid")
      .all(runId) as unknown as ArtifactRecord[];
    if (rows.length === 0) return rows;
    const map = this.loadArtifactMediaProvenanceMap();
    if (Object.keys(map).length === 0) return rows;
    return rows.map((row) => this.hydrateArtifact(row, map));
  }

  getRunToolImageContext(runId: string): {
    runId: string;
    workspacePath?: string;
    backgroundTaskId?: string;
    tools: ToolExecution[];
  } | undefined {
    const runRow = this.db.prepare(
      "SELECT id, workspace_path AS workspacePath, background_task_id AS backgroundTaskId FROM runs WHERE id = ?",
    ).get(runId) as { id: string; workspacePath: string | null; backgroundTaskId: string | null } | undefined;
    if (!runRow) return undefined;
    const toolRows = this.db.prepare(
      "SELECT id, name, label, status, error, input, output FROM tool_executions WHERE run_id = ? ORDER BY rowid ASC",
    ).all(runId) as unknown as {
      id: string;
      name: string;
      label: string | null;
      status: ToolExecution["status"];
      error: string | null;
      input: string | null;
      output: string | null;
    }[];
    const tools: ToolExecution[] = toolRows.map((row) => ({
      id: row.id,
      name: row.name,
      ...(row.label ? { label: row.label } : {}),
      status: row.status,
      ...(row.error ? { error: row.error } : {}),
      ...(row.input ? { input: row.input } : {}),
      ...(row.output ? { output: row.output } : {}),
    }));
    return {
      runId: runRow.id,
      ...(runRow.workspacePath ? { workspacePath: runRow.workspacePath } : {}),
      ...(runRow.backgroundTaskId ? { backgroundTaskId: runRow.backgroundTaskId } : {}),
      tools,
    };
  }

  findImageArtifactByPrefix(prefix8: string, origName: string): Artifact | undefined {
    if (!/^[0-9a-f]{8}$/i.test(prefix8)) return undefined;
    const rows = this.db.prepare(
      "SELECT id, name, mime_type AS mimeType, size, created_at AS createdAt FROM artifacts WHERE lower(substr(id, 1, 8)) = lower(?) ORDER BY created_at DESC LIMIT 12",
    ).all(prefix8) as unknown as Artifact[];
    const imageRows = rows.filter((row) => /^image\//i.test(row.mimeType) || /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i.test(row.name));
    if (!imageRows.length) return undefined;
    const targetLower = origName.trim().toLowerCase();
    return imageRows.find((row) => row.name.toLowerCase() === targetLower) ?? imageRows[0];
  }

  readArtifact(id: string, offset: number, length: number, maximum = MAX_ARTIFACT_READ_BYTES) {
    const { artifact, path: resolvedPath } = this.resolveArtifactBlobPath(id);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > artifact.size ||
        !Number.isSafeInteger(length) || length < 1 || length > maximum) {
      throw new Error("读取范围无效。");
    }
    const buffer = Buffer.alloc(Math.min(artifact.size - offset, length));
    const descriptor = openSync(resolvedPath, "r");
    try {
      const count = readSync(descriptor, buffer, 0, buffer.length, offset);
      if (count !== buffer.length) throw new Error("文件内容不完整。");
      return { artifact, offset, nextOffset: offset + count < artifact.size ? offset + count : null, buffer };
    } finally {
      closeSync(descriptor);
    }
  }

  /**
   * Permanently deletes an organization, all of its SQLite rows (agents, channels,
   * messages, runs, tasks, docs, schedules, approvals, mailbox, artifacts,
   * org/agent-private memories), its Keyline internal state directory
   * (`<dataDir>/runtime-state/orgs/<folder>`), and its managed workspace directory
   * (`<dataDir>/workspaces/<folder>`, never touching user-bound external folders).
   */
  purgeOrganization(id: string, at = Date.now()): {
    deleted: boolean;
    nextActiveOrgId: string | null;
    removedWorkspaceDir: string | null;
    removedStateDir: string | null;
  } {
    const existing = this.workspace.findOrganization(id);
    if (!existing) {
      return {
        deleted: false,
        nextActiveOrgId: this.workspace.getActiveOrganizationId(),
        removedWorkspaceDir: null,
        removedStateDir: null,
      };
    }
    const cleanId = existing.id;
    const orgWorkspaceDir = existing.workspaceDir ?? null;
    const orgStateDir = existing.stateDir ?? null;
    const legacyOrgArtifactHint = this.workspace.legacyOrgArtifactPath(existing, "x");
    const legacyOrgDir = legacyOrgArtifactHint ? resolve(legacyOrgArtifactHint, "..", "..") : null;

    const toIdList = (rows: Record<string, unknown>[], key = "id"): string[] =>
      rows.map((r) => String(r[key] ?? "")).filter(Boolean);

    const deleteByIds = (table: string, col: string, ids: string[]) => {
      if (ids.length === 0) return;
      this.db.prepare(`DELETE FROM ${table} WHERE ${col} IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
    };

    const nullifyByIds = (table: string, col: string, ids: string[]) => {
      if (ids.length === 0) return;
      this.db.prepare(`UPDATE ${table} SET ${col} = NULL WHERE ${col} IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
    };

    let artifactIds: string[] = [];
    let taskIds: string[] = [];
    let runIds: string[] = [];

    this.transaction(() => {
      const agentIds = toIdList(this.db.prepare("SELECT id FROM agents WHERE org_id = ?").all(cleanId));
      const channelIds = toIdList(this.db.prepare("SELECT id FROM channels WHERE org_id = ?").all(cleanId));

      const taskIdSet = new Set<string>(toIdList(this.db.prepare("SELECT id FROM background_tasks WHERE org_id = ?").all(cleanId)));
      if (channelIds.length) {
        for (const tid of toIdList(
          this.db.prepare("SELECT id FROM background_tasks WHERE channel_id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(channelIds)),
        )) taskIdSet.add(tid);
      }
      if (agentIds.length) {
        for (const tid of toIdList(
          this.db.prepare(`SELECT id FROM background_tasks
            WHERE assignee_agent_id IN (SELECT value FROM json_each(?))`)
            .all(JSON.stringify(agentIds)),
        )) taskIdSet.add(tid);
      }
      taskIds = [...taskIdSet];

      const scheduleIdSet = new Set<string>(toIdList(this.db.prepare("SELECT id FROM task_schedules WHERE org_id = ?").all(cleanId)));
      if (channelIds.length) {
        for (const sid of toIdList(
          this.db.prepare("SELECT id FROM task_schedules WHERE channel_id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(channelIds)),
        )) scheduleIdSet.add(sid);
      }
      const scheduleIds = [...scheduleIdSet];

      const docIdSet = new Set<string>(toIdList(this.db.prepare("SELECT id FROM matter_documents WHERE org_id = ?").all(cleanId)));
      if (channelIds.length) {
        for (const did of toIdList(
          this.db.prepare("SELECT id FROM matter_documents WHERE channel_id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(channelIds)),
        )) docIdSet.add(did);
      }
      if (taskIds.length) {
        for (const did of toIdList(
          this.db.prepare("SELECT id FROM matter_documents WHERE root_task_id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(taskIds)),
        )) docIdSet.add(did);
      }
      const docIds = [...docIdSet];

      const runIdSet = new Set<string>();
      if (channelIds.length) {
        for (const rid of toIdList(
          this.db.prepare("SELECT id FROM runs WHERE channel_id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(channelIds)),
        )) runIdSet.add(rid);
      }
      if (agentIds.length) {
        for (const rid of toIdList(
          this.db.prepare("SELECT id FROM runs WHERE agent_id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(agentIds)),
        )) runIdSet.add(rid);
      }
      if (taskIds.length) {
        const jsonTasks = JSON.stringify(taskIds);
        for (const rid of toIdList(
          this.db.prepare(`SELECT id FROM runs
            WHERE background_task_id IN (SELECT value FROM json_each(?))
               OR foreground_task_id IN (SELECT value FROM json_each(?))
               OR topic_id IN (SELECT value FROM json_each(?))`)
            .all(jsonTasks, jsonTasks, jsonTasks),
        )) runIdSet.add(rid);
      }
      runIds = [...runIdSet];

      const messageIds = runIds.length
        ? toIdList(this.db.prepare("SELECT id FROM messages WHERE run_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(runIds)))
        : [];

      const artifactIdSet = new Set<string>(toIdList(this.db.prepare("SELECT id FROM artifacts WHERE org_id = ?").all(cleanId)));
      if (runIds.length) {
        const jsonRuns = JSON.stringify(runIds);
        for (const aid of toIdList(
          this.db.prepare("SELECT id FROM artifacts WHERE run_id IN (SELECT value FROM json_each(?))").all(jsonRuns),
        )) artifactIdSet.add(aid);
        for (const aid of toIdList(
          this.db.prepare("SELECT artifact_id AS id FROM search_result_archives WHERE run_id IN (SELECT value FROM json_each(?))").all(jsonRuns),
        )) artifactIdSet.add(aid);
      }
      artifactIds = [...artifactIdSet];

      // 1. Inbox dismissals & documents
      const dismissalTargets = [
        ...taskIds.map((t) => `matter:${t}`),
        ...docIds.map((d) => `plan:${d}`),
      ];
      deleteByIds("inbox_dismissals", "item_id", dismissalTargets);
      deleteByIds("matter_document_revisions", "document_id", docIds);
      deleteByIds("matter_documents", "id", docIds);
      deleteByIds("matter_document_revisions", "author_agent_id", agentIds);

      // 2. Approvals, mailbox, reviews, dependencies, usage, tool drafts
      deleteByIds("approval_requests", "channel_id", channelIds);
      deleteByIds("approval_requests", "task_id", taskIds);
      deleteByIds("approval_requests", "root_task_id", taskIds);
      deleteByIds("approval_requests", "run_id", runIds);
      deleteByIds("approval_requests", "agent_id", agentIds);

      deleteByIds("agent_mailbox", "channel_id", channelIds);
      deleteByIds("agent_mailbox", "task_id", taskIds);
      deleteByIds("agent_mailbox", "root_task_id", taskIds);
      deleteByIds("agent_mailbox", "from_agent_id", agentIds);
      deleteByIds("agent_mailbox", "to_agent_id", agentIds);

      deleteByIds("task_reviews", "task_id", taskIds);
      deleteByIds("task_reviews", "review_run_id", runIds);

      deleteByIds("task_dependencies", "task_id", taskIds);
      deleteByIds("task_dependencies", "depends_on_task_id", taskIds);

      deleteByIds("usage_ledger", "run_id", runIds);
      deleteByIds("usage_ledger", "root_task_id", taskIds);
      deleteByIds("usage_ledger", "agent_id", agentIds);

      deleteByIds("tool_drafts", "root_task_id", taskIds);
      deleteByIds("tool_drafts", "author_agent_id", agentIds);
      nullifyByIds("tool_registry", "author_agent_id", agentIds);

      // 3. Search archives & artifacts
      deleteByIds("search_result_archives", "run_id", runIds);
      deleteByIds("search_result_archives", "artifact_id", artifactIds);
      deleteByIds("artifacts", "id", artifactIds);

      // 4. Memory links & org/agent-private memories
      deleteByIds("memory_jobs", "run_id", runIds);
      deleteByIds("memory_task_runs", "run_id", runIds);
      deleteByIds("memory_episodes", "run_id", runIds);
      if (runIds.length) {
        this.db.prepare("DELETE FROM memory_episode_index WHERE run_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(runIds));
      }
      deleteByIds("run_memory", "run_id", runIds);
      deleteByIds("run_memory_versions", "run_id", runIds);
      nullifyByIds("memory_versions", "message_id", messageIds);
      nullifyByIds("memory_versions", "revised_by", messageIds);

      const privateScopePrefixes = [`org:${cleanId}`, ...agentIds.map((a) => `agent:${a}`)];
      if (privateScopePrefixes.length) {
        const privateItemIds = toIdList(
          this.db.prepare(`SELECT id FROM memory_items WHERE scope IN (SELECT value FROM json_each(?))`)
            .all(JSON.stringify(privateScopePrefixes)),
        );
        if (privateItemIds.length) {
          deleteByIds("memory_versions", "item_id", privateItemIds);
          deleteByIds("memory_items", "id", privateItemIds);
        }
      }
      this.db.exec(`DELETE FROM memory_tasks
        WHERE NOT EXISTS (SELECT 1 FROM memory_task_runs mtr WHERE mtr.task_id = memory_tasks.id)
          AND NOT EXISTS (SELECT 1 FROM memory_episodes me WHERE me.task_id = memory_tasks.id)`);

      // 5. Run child records, messages, runs, tasks, schedules
      deleteByIds("events", "run_id", runIds);
      deleteByIds("checkpoints", "run_id", runIds);
      deleteByIds("tool_executions", "run_id", runIds);
      deleteByIds("conversation_restarts", "after_run_id", runIds);
      deleteByIds("messages", "run_id", runIds);
      deleteByIds("messages", "channel_id", channelIds);
      nullifyByIds("messages", "sender_agent_id", agentIds);

      nullifyByIds("runs", "parent_run_id", runIds);
      nullifyByIds("runs", "topic_id", taskIds);
      deleteByIds("runs", "id", runIds);

      nullifyByIds("background_tasks", "parent_task_id", taskIds);
      nullifyByIds("background_tasks", "root_task_id", taskIds);
      deleteByIds("background_tasks", "id", taskIds);
      deleteByIds("task_schedules", "id", scheduleIds);
      this.db.prepare("DELETE FROM folder_watchers WHERE org_id = ?").run(cleanId);
      this.db.prepare("DELETE FROM github_watchers WHERE org_id = ?").run(cleanId);
      const hasTable = (table: string): boolean => Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      );
      if (hasTable("signal_flow_rules")) {
        const flowIds = toIdList(this.db.prepare("SELECT id FROM signal_flow_rules WHERE org_id = ?").all(cleanId));
        if (flowIds.length > 0) {
          if (hasTable("signal_flow_settings")) {
            for (const fid of flowIds) {
              this.db.prepare("DELETE FROM signal_flow_settings WHERE key = ? OR key LIKE ? OR key = ?").run(
                `baseline:${fid}`,
                `baseline:${fid}:%`,
                `delivery:rule:${fid}`,
              );
              this.db.prepare("DELETE FROM signal_flow_settings WHERE key GLOB 'delivery:job:*' AND json_extract(value_json,'$.flowId') = ?").run(fid);
            }
          }
          if (hasTable("signal_trigger_states")) deleteByIds("signal_trigger_states", "flow_id", flowIds);
          if (hasTable("signal_flow_runs")) deleteByIds("signal_flow_runs", "flow_id", flowIds);
          if (hasTable("signal_flow_pending_batches")) deleteByIds("signal_flow_pending_batches", "flow_id", flowIds);
          if (hasTable("signal_entity_states")) deleteByIds("signal_entity_states", "flow_id", flowIds);
          deleteByIds("signal_flow_rules", "id", flowIds);
        }
      }
      if (hasTable("web_watchers")) {
        this.db.prepare("DELETE FROM web_watchers WHERE org_id = ?").run(cleanId);
      }
      if (hasTable("wakeup_waits")) {
        deleteByIds("wakeup_waits", "root_task_id", taskIds);
        deleteByIds("wakeup_waits", "task_id", taskIds);
        deleteByIds("wakeup_waits", "channel_id", channelIds);
        deleteByIds("wakeup_waits", "agent_id", agentIds);
        deleteByIds("wakeup_waits", "target_agent_id", agentIds);
      }
      if (hasTable("space_device_bindings")) {
        this.db.prepare(
          "DELETE FROM space_device_bindings WHERE space_key IN (SELECT space_key FROM task_projects WHERE org_id = ? AND space_key IS NOT NULL)",
        ).run(cleanId);
      }
      this.db.prepare("DELETE FROM task_projects WHERE org_id = ?").run(cleanId);

      // 6. Channels, sessions, quick actions refs, agents, organization
      deleteByIds("channel_sessions", "channel_id", channelIds);
      deleteByIds("channel_sessions", "agent_id", agentIds);
      nullifyByIds("quick_actions", "channel_id", channelIds);
      nullifyByIds("channels", "primary_agent_id", agentIds);
      deleteByIds("channels", "id", channelIds);

      deleteByIds("agents", "id", agentIds);

      this.db.prepare("DELETE FROM organizations WHERE id = ?").run(cleanId);

      // Update active_org_id if the deleted org was active
      const currentActiveRow = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'active_org_id'")
        .get() as { value_json: string } | undefined;
      let storedActive: unknown = null;
      try { storedActive = currentActiveRow ? JSON.parse(currentActiveRow.value_json) : null; } catch { storedActive = null; }
      if (storedActive === cleanId) {
        const next = this.db.prepare("SELECT id FROM organizations WHERE archived = 0 ORDER BY created_at ASC LIMIT 1")
          .get() as { id: string } | undefined;
        this.workspace.setActiveOrganizationId(next?.id ?? null, at);
      }
    });

    // 7a. Delete Keyline-managed internal runtime state directory (strictly inside <dataDir>/runtime-state/orgs/)
    let removedStateDir: string | null = null;
    if (orgStateDir) {
      const stateOrgsRoot = resolve(this.dataDir, "runtime-state", "orgs");
      const targetStateDir = resolve(orgStateDir);
      if (targetStateDir.startsWith(stateOrgsRoot + sep) && existsSync(targetStateDir)) {
        rmSync(targetStateDir, { recursive: true, force: true });
        removedStateDir = targetStateDir;
      }
    }

    // 7b. Delete managed organization workspace directory (strictly inside <dataDir>/workspaces/ or legacy <dataDir>/orgs/;
    //     never touch an external user-bound folder!)
    let removedWorkspaceDir: string | null = null;
    if (orgWorkspaceDir && this.workspace.isManagedOrgWorkspaceDir(orgWorkspaceDir)) {
      const targetWorkspaceDir = resolve(orgWorkspaceDir);
      if (existsSync(targetWorkspaceDir)) {
        rmSync(targetWorkspaceDir, { recursive: true, force: true });
        removedWorkspaceDir = targetWorkspaceDir;
      }
    }

    // 7c. Remove any leftover legacy mixed folder (<dataDir>/orgs/<folder>)
    if (legacyOrgDir) {
      const legacyOrgsRoot = resolve(this.dataDir, "orgs");
      const resolvedLegacy = resolve(legacyOrgDir);
      if (resolvedLegacy.startsWith(legacyOrgsRoot + sep) && existsSync(resolvedLegacy)) {
        rmSync(resolvedLegacy, { recursive: true, force: true });
      }
    }

    // 8. Also clean up any legacy pre-v8 files belonging to deleted artifacts/tasks/runs
    for (const aid of artifactIds) {
      if (UUID.test(aid)) rmSync(join(this.blobs, aid), { force: true });
    }
    for (const tid of taskIds) {
      const safeTid = tid.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
      if (safeTid) rmSync(join(this.dataDir, "matters", safeTid), { recursive: true, force: true });
    }
    for (const rid of runIds) {
      if (UUID.test(rid)) rmSync(join(this.dataDir, "workspaces", rid), { recursive: true, force: true });
    }

    return {
      deleted: true,
      nextActiveOrgId: this.workspace.getActiveOrganizationId(),
      removedWorkspaceDir,
      removedStateDir,
    };
  }

  hasRun(runId: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM runs WHERE id = ?").get(runId);
    return Boolean(row);
  }

  saveAssistant(
    runId: string,
    assistantId: string,
    text: string,
    options?: { skipFts?: boolean },
  ) {
    this.invalidateRunCache(runId);
    if (!text) {
      this.db.prepare("DELETE FROM messages WHERE id = ? AND run_id = ? AND role = 'assistant'").run(assistantId, runId);
      return;
    }
    const owner = this.db.prepare("SELECT channel_id AS channelId, agent_id AS agentId FROM runs WHERE id = ?")
      .get(runId) as { channelId: string | null; agentId: string | null } | undefined;
    const now = Date.now();
    if (options?.skipFts) {
      this.db.prepare(`INSERT INTO messages (id, run_id, role, text, attachments, created_at, channel_id, sender_type, sender_agent_id)
        VALUES (?, ?, 'assistant', ?, '[]', ?, ?, 'agent', ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text`)
        .run(assistantId, runId, text, now, owner?.channelId ?? DEFAULT_CHANNEL_ID, owner?.agentId ?? DEFAULT_AGENT_ID);
      return;
    }
    let ch: { orgId?: string; title?: string } | undefined;
    if (owner?.channelId) {
      try {
        ch = this.workspace.getChannel(owner.channelId);
      } catch {
        ch = undefined;
      }
    }
    this.transaction(() => {
      this.db.prepare(`INSERT INTO messages (id, run_id, role, text, attachments, created_at, channel_id, sender_type, sender_agent_id)
        VALUES (?, ?, 'assistant', ?, '[]', ?, ?, 'agent', ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text`)
        .run(assistantId, runId, text, now, owner?.channelId ?? DEFAULT_CHANNEL_ID, owner?.agentId ?? DEFAULT_AGENT_ID);
      this.fts.upsert({
        kind: "message",
        entityId: assistantId,
        orgId: ch?.orgId ?? null,
        title: ch?.title ?? "",
        body: stripProactiveHints(text),
        updatedAt: now,
      });
    });
  }

  /**
   * Atomically materializes an L1 ephemeral presence cue into a persisted assistant message
   * in the partner's direct channel when the user actively engages with it (L1 -> L2).
   * Idempotent per `cueId` so repeated clicks never duplicate the message.
   */
  recordPresenceCueMessage(input: {
    channelId: string;
    agentId: string;
    cueId: string;
    text: string;
    createdAt?: number;
  }): {
    runId: string;
    assistantMessageId: string;
    channelId: string;
    agentId: string;
  } {
    const requestId = `presence:${input.cueId}`;
    const existing = this.db
      .prepare("SELECT id, assistant_id AS assistantId, channel_id AS channelId, agent_id AS agentId FROM runs WHERE request_id = ?")
      .get(requestId) as { id: string; assistantId: string; channelId: string; agentId: string } | undefined;
    if (existing) {
      return {
        runId: existing.id,
        assistantMessageId: existing.assistantId,
        channelId: existing.channelId,
        agentId: existing.agentId,
      };
    }

    const runId = randomUUID();
    const userMessageId = randomUUID();
    const assistantMessageId = randomUUID();
    const now = input.createdAt ?? Date.now();
    const text = input.text.trim();

    this.transaction(() => {
      const channel = this.workspace.getChannel(input.channelId);
      const orgId = channel.orgId ?? null;
      this.db.prepare(`INSERT INTO runs
        (id, request_id, user_id, assistant_id, status, created_at, updated_at, reinject,
         background_task_id, background_only, foreground_task_id, topic_id,
         channel_id, agent_id, runtime_kind, workspace_path)
        VALUES (?, ?, ?, ?, 'completed', ?, ?, 0, NULL, 0, NULL, NULL, ?, ?, 'presence_cue', NULL)`)
        .run(
          runId,
          requestId,
          userMessageId,
          assistantMessageId,
          now,
          now,
          channel.id,
          input.agentId,
        );
      this.db.prepare(`INSERT INTO messages
        (id, run_id, role, text, attachments, created_at, channel_id, sender_type, sender_agent_id)
        VALUES (?, ?, 'assistant', ?, '[]', ?, ?, 'agent', ?)`)
        .run(
          assistantMessageId,
          runId,
          text,
          now,
          channel.id,
          input.agentId,
        );
      if (text) {
        this.fts.upsert({
          kind: "message",
          entityId: assistantMessageId,
          orgId,
          title: channel.title ?? "",
          body: text,
          updatedAt: now,
        });
      }
      this.invalidateRunCache(runId);
    });

    return {
      runId,
      assistantMessageId,
      channelId: input.channelId,
      agentId: input.agentId,
    };
  }

  recordQuickRunTurn(input: {
    channelId: string;
    agentId: string;
    userText: string;
    assistantText: string;
    attachments?: Array<{ name: string; mimeType: string; base64: string }>;
    externalOrigin: MessageExternalOrigin;
    replyToMessageId?: string;
    runtimeKind?: string;
    reinject?: boolean;
    createdAt?: number;
  }): {
    runId: string;
    userMessageId: string;
    assistantMessageId: string;
    channelId: string;
    agentId: string;
  } {
    const runId = randomUUID();
    const userMessageId = randomUUID();
    const assistantMessageId = randomUUID();
    const now = input.createdAt ?? Date.now();
    const written: string[] = [];
    try {
      const result = this.transaction(() => {
        const channel = this.workspace.getChannel(input.channelId);
        const orgId = channel.orgId ?? null;
        let replyTo: string | null = null;
        if (input.replyToMessageId) {
          try {
            const original = this.messageReference(input.replyToMessageId);
            if (original && original.channelId === channel.id) {
              replyTo = JSON.stringify({
                id: original.id,
                role: original.role,
                excerpt: boundText(
                  original.text.trim().replace(/\s+/g, " ")
                    || original.attachments.map(({ name }) => name).join("、"),
                  480,
                ),
              } satisfies MessageReference);
            }
          } catch {
            replyTo = null;
          }
        }
        const reinject = input.reinject ? 1 : 0;
        this.db.prepare(`INSERT INTO runs
          (id, request_id, user_id, assistant_id, status, created_at, updated_at, reinject,
           background_task_id, background_only, foreground_task_id, topic_id,
           channel_id, agent_id, runtime_kind, workspace_path)
          VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, NULL, 0, NULL, NULL, ?, ?, ?, NULL)`)
          .run(
            runId,
            `quick:${runId}`,
            userMessageId,
            assistantMessageId,
            now,
            now + 1,
            reinject,
            channel.id,
            input.agentId,
            input.runtimeKind ?? "quick_dispatch",
          );
        const savedAttachments = input.attachments?.length
          ? this.saveAttachments(runId, input.attachments, written, orgId)
          : [];
        this.db.prepare(`INSERT INTO messages
          (id, run_id, role, text, attachments, created_at, reply_to, channel_id, sender_type, mentions_json, external_origin_json)
          VALUES (?, ?, 'user', ?, ?, ?, ?, ?, 'user', '[]', ?)`)
          .run(
            userMessageId,
            runId,
            input.userText,
            JSON.stringify(savedAttachments),
            now,
            replyTo,
            channel.id,
            JSON.stringify(input.externalOrigin),
          );
        this.db.prepare(`INSERT INTO messages
          (id, run_id, role, text, attachments, created_at, channel_id, sender_type, sender_agent_id)
          VALUES (?, ?, 'assistant', ?, '[]', ?, ?, 'agent', ?)`)
          .run(
            assistantMessageId,
            runId,
            input.assistantText,
            now + 1,
            channel.id,
            input.agentId,
          );
        if (input.userText.trim()) {
          this.fts.upsert({
            kind: "message",
            entityId: userMessageId,
            orgId,
            title: channel.title ?? "",
            body: input.userText,
            updatedAt: now,
          });
        }
        if (input.assistantText.trim()) {
          this.fts.upsert({
            kind: "message",
            entityId: assistantMessageId,
            orgId,
            title: channel.title ?? "",
            body: stripProactiveHints(input.assistantText),
            updatedAt: now + 1,
          });
        }
        this.workspace.touchChannel(channel.id, now + 1);
        this.event(runId, "submitted", {
          userId: userMessageId,
          channelId: channel.id,
          agentId: input.agentId,
          attachments: savedAttachments.map(({ id }) => id),
        });
        this.event(runId, "completed", { assistantId: assistantMessageId });
        return {
          runId,
          userMessageId,
          assistantMessageId,
          channelId: channel.id,
          agentId: input.agentId,
        };
      });
      this.invalidateRunCache(runId);
      return result;
    } catch (error) {
      for (const filename of written) rmSync(filename, { force: true });
      throw error;
    }
  }

  toolStart(runId: string, id: string, name: string, label?: string, input?: string) {
    this.invalidateRunCache(runId);
    this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT input, status FROM tool_executions WHERE run_id = ? AND id = ?",
      ).get(runId, id) as { input?: string | null; status?: string | null } | undefined;
      let mergedInput = input ?? null;
      if (mergedInput && existing && isMediaToolName(name, mergedInput)) {
        if (typeof existing.input === "string" && existing.input.trim().startsWith("{") && mergedInput.trim().startsWith("{")) {
          try {
            const prevObj = JSON.parse(existing.input) as unknown;
            const nextObj = JSON.parse(mergedInput) as unknown;
            if (prevObj && typeof prevObj === "object" && !Array.isArray(prevObj)
              && nextObj && typeof nextObj === "object" && !Array.isArray(nextObj)) {
              mergedInput = boundMediaAwareToolPayload(
                name,
                JSON.stringify({ ...(prevObj as Record<string, unknown>), ...(nextObj as Record<string, unknown>) }),
                1_600,
              );
            }
          } catch { /* keep incoming input */ }
        }
      }
      this.db.prepare(`INSERT INTO tool_executions (run_id, id, name, label, status, input)
        VALUES (?, ?, ?, ?, 'running', ?)
        ON CONFLICT(run_id, id) DO UPDATE SET
          label = COALESCE(excluded.label, tool_executions.label),
          input = COALESCE(excluded.input, tool_executions.input)`)
        .run(runId, id, name, label ?? null, mergedInput);
      if (!existing) {
        this.event(runId, "tool_started", { id, name, label });
      }
    });
  }

  toolEnd(
    runId: string,
    id: string,
    name: string,
    error?: string,
    output?: string,
    opts?: { status?: "completed" | "failed"; label?: string; input?: string },
  ) {
    this.invalidateRunCache(runId);
    this.transaction(() => {
      const status = opts?.status ?? (error ? "failed" : "completed");
      let mergedInput = opts?.input ?? null;
      let mergedOutput = output ?? null;
      let mergedLabel = opts?.label ?? null;
      if (isSubagentToolName(name)) {
        const existing = this.db.prepare(
          "SELECT label, output FROM tool_executions WHERE run_id = ? AND id = ?",
        ).get(runId, id) as { label?: string | null; output?: string | null } | undefined;
        const existingProgress = parseSubagentProgressPayload(existing?.output);
        const incomingProgress = parseSubagentProgressPayload(mergedOutput);
        if (existingProgress && !incomingProgress) {
          // Preserve structured subagent step trace & output written by the host runner
          // instead of letting the outer CLI's truncated raw tool result clobber it.
          mergedOutput = existing?.output ?? mergedOutput;
          if (!mergedLabel && existing?.label) mergedLabel = existing.label;
        }
      }
      if (mergedInput && isMediaToolName(name, mergedInput)) {
        const existing = this.db.prepare(
          "SELECT input FROM tool_executions WHERE run_id = ? AND id = ?",
        ).get(runId, id) as { input?: string | null } | undefined;
        if (typeof existing?.input === "string" && existing.input.trim().startsWith("{") && mergedInput.trim().startsWith("{")) {
          try {
            const prevObj = JSON.parse(existing.input) as unknown;
            const nextObj = JSON.parse(mergedInput) as unknown;
            if (prevObj && typeof prevObj === "object" && !Array.isArray(prevObj)
              && nextObj && typeof nextObj === "object" && !Array.isArray(nextObj)) {
              mergedInput = boundMediaAwareToolPayload(
                name,
                JSON.stringify({ ...(prevObj as Record<string, unknown>), ...(nextObj as Record<string, unknown>) }),
                1_600,
              );
            }
          } catch { /* keep incoming input */ }
        }
      }
      this.db.prepare(`INSERT INTO tool_executions (run_id, id, name, label, status, error, input, output)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, id) DO UPDATE SET
          status = excluded.status,
          error = excluded.error,
          label = COALESCE(excluded.label, tool_executions.label),
          input = COALESCE(excluded.input, tool_executions.input),
          output = COALESCE(excluded.output, tool_executions.output)`)
        .run(runId, id, name, mergedLabel, status, error ?? null, mergedInput, mergedOutput);
      this.event(runId, "tool_finished", { id, name, status, error });
    });
  }

  findRunningSubagentToolCall(
    runId: string,
    canonicalTool: "run_engine_subagent" | "subagent",
    hint: { engine?: string; title?: string; prompt?: string },
    claimedIds?: ReadonlySet<string>,
  ): { id: string; name: string } | undefined {
    const rows = this.db.prepare(
      "SELECT id, name, input FROM tool_executions WHERE run_id = ? AND status = 'running' ORDER BY rowid DESC",
    ).all(runId) as unknown as { id: string; name: string; input: string | null }[];
    const matching = rows.filter((row) => {
      if (claimedIds?.has(row.id)) return false;
      if (!isSubagentToolName(row.name)) return false;
      const lower = row.name.trim().toLowerCase();
      return canonicalTool === "run_engine_subagent"
        ? lower.endsWith("run_engine_subagent")
        : lower === "subagent" || lower.endsWith("__subagent") || lower.endsWith("_subagent");
    });
    if (matching.length === 0) return undefined;
    if (matching.length === 1) return { id: matching[0]!.id, name: matching[0]!.name };
    const titleNeedle = hint.title?.trim();
    const promptNeedle = hint.prompt?.trim().slice(0, 80);
    const engineNeedle = hint.engine?.trim().toLowerCase();
    for (const row of matching) {
      if (!row.input) continue;
      if (titleNeedle && row.input.includes(titleNeedle)) return { id: row.id, name: row.name };
      if (promptNeedle && row.input.includes(promptNeedle)) return { id: row.id, name: row.name };
    }
    if (engineNeedle) {
      const byEngine = matching.find((row) => row.input?.toLowerCase().includes(engineNeedle));
      if (byEngine) return { id: byEngine.id, name: byEngine.name };
    }
    return { id: matching[0]!.id, name: matching[0]!.name };
  }

  updateSubagentProgress(
    runId: string,
    id: string,
    name: string,
    label: string,
    payloadJson: string,
    opts?: { status?: "running" | "completed" | "failed"; error?: string; createIfMissing?: boolean },
  ) {
    this.invalidateRunCache(runId);
    this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT status FROM tool_executions WHERE run_id = ? AND id = ?",
      ).get(runId, id) as { status?: string | null } | undefined;
      if (!existing && opts?.createIfMissing === false) return;
      const nextStatus = opts?.status ?? existing?.status ?? "running";
      this.db.prepare(`INSERT INTO tool_executions (run_id, id, name, label, status, error, output)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, id) DO UPDATE SET
          label = CASE WHEN tool_executions.status = 'failed' AND excluded.status != 'failed' THEN tool_executions.label ELSE excluded.label END,
          status = CASE
            WHEN tool_executions.status = 'failed' THEN 'failed'
            WHEN tool_executions.status = 'completed' AND excluded.status = 'running' THEN 'completed'
            ELSE excluded.status
          END,
          error = CASE
            WHEN tool_executions.status = 'failed' AND excluded.status != 'failed' THEN tool_executions.error
            ELSE COALESCE(excluded.error, tool_executions.error)
          END,
          output = CASE WHEN tool_executions.status = 'failed' AND excluded.status != 'failed' THEN tool_executions.output ELSE excluded.output END`)
        .run(runId, id, name, label, nextStatus, opts?.error ?? null, payloadJson);
      if (!existing) {
        this.event(runId, "tool_started", { id, name, label });
      }
    });
  }

  toolExecutionDetail(runId: string, toolCallId: string): { input?: string; output: string } {
    const row = this.db.prepare(`SELECT name, input, output FROM tool_executions
      WHERE run_id = ? AND id = ?`).get(runId, toolCallId) as { name?: string; input?: string | null; output?: string | null } | undefined;
    if (!row?.name) throw new Error("找不到这次执行的结果。");
    if ((WEB_SEARCH_HISTORY_NAMES as readonly string[]).includes(row.name)) {
      if (typeof row.output !== "string") throw new Error("找不到这次搜索的结果。");
      return { output: row.output };
    }
    if (isMediaToolName(row.name, row.input ?? undefined) || isSubagentToolName(row.name)) {
      return {
        ...(typeof row.input === "string" ? { input: row.input } : {}),
        output: typeof row.output === "string" ? row.output : "",
      };
    }
    throw new Error("找不到这次搜索的结果。");
  }

  webSearchOutput(runId: string, toolCallId: string) {
    return this.toolExecutionDetail(runId, toolCallId);
  }

  lookupConversationBrowserTab(
    tabId: string,
    scope: { taskId?: string; rootTaskId?: string; channelId?: string; agentId?: string },
  ): {
    url: string;
    title?: string;
    profileId?: string;
    receiptId?: string;
    linkId?: string;
    taskId?: string;
    channelId?: string;
    agentId?: string;
  } | null {
    const cleanTabId = tabId.trim();
    if (!/^[a-zA-Z0-9_-]{1,96}$/u.test(cleanTabId)) return null;
    const targetTaskId = (scope.rootTaskId || scope.taskId || "").trim();
    const targetChannelId = scope.channelId?.trim() || "";
    const targetAgentId = scope.agentId?.trim() || null;

    type CandidateRow = {
      name: string;
      input: string | null;
      output: string | null;
      taskId: string | null;
      channelId: string | null;
      agentId: string | null;
    };
    let rows: CandidateRow[] = [];
    if (targetTaskId) {
      rows = this.db.prepare(`
        SELECT te.name, te.input, te.output,
          COALESCE(r.foreground_task_id, r.background_task_id) AS taskId,
          r.channel_id AS channelId,
          r.agent_id AS agentId
        FROM tool_executions te
        JOIN runs r ON r.id = te.run_id
        WHERE (
          r.background_task_id = ?
          OR r.foreground_task_id = ?
          OR r.topic_id = ?
          OR r.background_task_id IN (SELECT id FROM background_tasks WHERE root_task_id = ?)
          OR r.foreground_task_id IN (SELECT id FROM background_tasks WHERE root_task_id = ?)
        )
        AND te.output IS NOT NULL
        AND instr(te.output, ?) > 0
        ORDER BY r.created_at DESC, te.rowid DESC
        LIMIT 30
      `).all(targetTaskId, targetTaskId, targetTaskId, targetTaskId, targetTaskId, cleanTabId) as CandidateRow[];
    } else if (targetChannelId) {
      rows = this.db.prepare(`
        SELECT te.name, te.input, te.output,
          COALESCE(r.foreground_task_id, r.background_task_id) AS taskId,
          r.channel_id AS channelId,
          r.agent_id AS agentId
        FROM tool_executions te
        JOIN runs r ON r.id = te.run_id
        WHERE r.channel_id = ?
          AND r.background_task_id IS NULL
          AND r.foreground_task_id IS NULL
          AND r.topic_id IS NULL
          AND (? IS NULL OR r.agent_id = ? OR r.agent_id IS NULL)
          AND te.output IS NOT NULL
          AND instr(te.output, ?) > 0
        ORDER BY r.created_at DESC, te.rowid DESC
        LIMIT 30
      `).all(targetChannelId, targetAgentId, targetAgentId, cleanTabId) as CandidateRow[];
    } else {
      return null;
    }

    const parseSafeHttp = (value: unknown): string | null => {
      if (typeof value !== "string") return null;
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 8_192 || /[\u0000-\u001f\u007f]/u.test(trimmed) || !/^https?:\/\//i.test(trimmed)) {
        return null;
      }
      try {
        const parsed = new URL(trimmed);
        if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || parsed.username || parsed.password) {
          return null;
        }
        return parsed.href.length <= 8_192 ? parsed.href : null;
      } catch {
        return null;
      }
    };

    const unwrapToolInput = (raw: string | null): Record<string, unknown> | null => {
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const rec = parsed as Record<string, unknown>;
        if (rec.arguments && typeof rec.arguments === "object" && !Array.isArray(rec.arguments)) {
          return rec.arguments as Record<string, unknown>;
        }
        return rec;
      } catch {
        return null;
      }
    };

    const parseJsonCandidate = (raw: string): unknown => {
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    };

    const collectPayloads = (raw: string): Record<string, unknown>[] => {
      const parsed = parseJsonCandidate(raw);
      const out: Record<string, unknown>[] = [];
      const visit = (node: unknown, depth = 0) => {
        if (depth > 4 || !node) return;
        if (typeof node === "string") {
          if (node.includes(cleanTabId)) {
            const inner = parseJsonCandidate(node);
            if (inner && typeof inner === "object") visit(inner, depth + 1);
          }
          return;
        }
        if (Array.isArray(node)) {
          for (const item of node) visit(item, depth + 1);
          return;
        }
        if (typeof node === "object") {
          const rec = node as Record<string, unknown>;
          out.push(rec);
          if (typeof rec.text === "string") visit(rec.text, depth + 1);
          if (rec.content) visit(rec.content, depth + 1);
          if (rec.result) visit(rec.result, depth + 1);
        }
      };
      visit(parsed);
      return out;
    };

    let best: {
      url: string;
      title?: string;
      profileId?: string;
      receiptId?: string;
      linkId?: string;
      taskId?: string;
      channelId?: string;
      agentId?: string;
    } | null = null;

    for (const row of rows) {
      const lowerName = row.name.toLowerCase();
      if (!lowerName.includes("browser") && !lowerName.includes("toolset")) continue;
      const inputArgs = unwrapToolInput(row.input);
      const inputProfile = typeof inputArgs?.profileId === "string" ? inputArgs.profileId.trim() : undefined;
      const inputReceiptId = typeof inputArgs?.receiptId === "string" && inputArgs.receiptId.trim() ? inputArgs.receiptId.trim() : undefined;
      const inputLinkId = typeof inputArgs?.linkId === "string" && inputArgs.linkId.trim() ? inputArgs.linkId.trim() : undefined;

      const payloads = row.output ? collectPayloads(row.output) : [];
      for (const payload of payloads) {
        if (payload.tabId === cleanTabId) {
          if (inputProfile && (inputProfile.toLowerCase() === "incognito" || inputProfile.toLowerCase() === "ephemeral")) {
            return null;
          }
          const url = parseSafeHttp(payload.url);
          const profileId = inputProfile && inputProfile !== "default" && !/^kl-site-/i.test(inputProfile) ? inputProfile : undefined;
          if (!best && url) {
            const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim().slice(0, 240) : undefined;
            best = {
              url,
              ...(title ? { title } : {}),
              ...(profileId ? { profileId } : {}),
              ...(inputReceiptId ? { receiptId: inputReceiptId } : {}),
              ...(inputLinkId ? { linkId: inputLinkId } : {}),
              ...(row.taskId ? { taskId: row.taskId } : {}),
              ...(row.channelId ? { channelId: row.channelId } : {}),
              ...(row.agentId ? { agentId: row.agentId } : {}),
            };
          } else if (best) {
            if (!best.profileId && profileId) best.profileId = profileId;
            if (!best.receiptId && inputReceiptId) {
              best.receiptId = inputReceiptId;
              if (inputLinkId) best.linkId = inputLinkId;
              if (row.taskId) best.taskId = row.taskId;
              if (row.channelId) best.channelId = row.channelId;
              if (row.agentId) best.agentId = row.agentId;
            }
          }
        }
        if (!best && Array.isArray(payload.tabs)) {
          for (const item of payload.tabs) {
            if (!item || typeof item !== "object") continue;
            const tabRec = item as Record<string, unknown>;
            if (tabRec.tabId !== cleanTabId) continue;
            const url = parseSafeHttp(tabRec.url);
            if (url) {
              const title = typeof tabRec.title === "string" && tabRec.title.trim() ? tabRec.title.trim().slice(0, 240) : undefined;
              best = {
                url,
                ...(title ? { title } : {}),
                ...(row.taskId ? { taskId: row.taskId } : {}),
                ...(row.channelId ? { channelId: row.channelId } : {}),
                ...(row.agentId ? { agentId: row.agentId } : {}),
              };
            }
          }
        }
      }
    }
    return best;
  }

  /** Only use this owner's matter binding. Stopped turns can carry restrictions, never a reply. */
  groupMatterTurns(runId: string, session: ChannelSession): MatterSessionTurn[] {
    if (!session.taskId) return [];
    const { taskId, channelId, agentId, externalSessionId } = session;
    const source = this.db.prepare(`SELECT 1 FROM background_tasks root
      JOIN runs r ON r.id = root.source_run_id JOIN messages u ON u.id = r.user_id
      JOIN external_channel_links link ON link.channel_id = r.channel_id AND link.agent_id = r.agent_id
        AND link.source_kind = 'group' AND link.platform = u.external_origin_json ->> 'platform'
      WHERE root.id = ? AND root.task_kind = 'matter' AND root.channel_id = ? AND r.channel_id = root.channel_id
        AND root.assignee_agent_id = ?
        AND r.background_task_id IS NULL AND r.request_id LIKE 'ext:%'
        AND ${REINJECTABLE_RUN} AND history_safe(u.text) AND u.external_origin_json ->> 'sourceKind' = 'group'
        AND coalesce(u.external_origin_json ->> 'externalChatId',link.external_chat_id) = link.external_chat_id`)
      .get(taskId, channelId, agentId, Date.now());
    if (!source) return [];
    const rows = this.db.prepare(`SELECT t.id AS taskId, r.id AS runId, t.task_kind AS kind, t.request_id AS requestId,
        u.text AS user, CASE WHEN r.status = 'completed' THEN a.text ELSE '' END AS reply,
        r.status, u.attachments, e.payload ->> 'inputTokens' AS tokens,
        (${REINJECTABLE_RUN} AND r.status IN ('completed','stopped')
          AND history_safe(u.text) AND history_safe(a.text) AND l.provider_id = ?
          AND (e.run_id IS NULL OR (e.payload ->> 'bindingId' = ? AND e.payload ->> 'scope' = ?))
          AND r.id = t.run_id AND r.workspace_path = ? AND r.agent_id = t.assignee_agent_id) AS safe
      FROM runs r JOIN background_tasks t ON t.id = r.background_task_id
      JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      LEFT JOIN usage_ledger l ON l.run_id = r.id
      LEFT JOIN events e ON e.run_id = r.id AND e.kind = 'group_matter_context'
      WHERE r.background_task_id IN (SELECT ? UNION SELECT id FROM background_tasks WHERE root_task_id = ?)
        AND r.channel_id = ? AND r.agent_id = ? AND r.external_session_id = ?
        AND r.rowid < (SELECT rowid FROM runs WHERE id = ?)
        AND t.channel_id = r.channel_id
      ORDER BY r.rowid DESC LIMIT 16`)
      .all(Date.now(), session.runtimeProviderId, session.id, taskId, session.cwd, taskId, taskId,
        channelId, agentId, externalSessionId, runId);
    // A superseded attempt or revoked turn cuts off all older evidence, even across a retry.
    const barrier = rows.findIndex(row => !row.safe);
    return rows.slice(0, barrier < 0 ? rows.length : barrier).reverse().map(row => ({
      taskId: String(row.taskId), runId: String(row.runId), user: String(row.user), reply: String(row.reply ?? "").trim(),
      stopped: row.status === "stopped",
      root: row.status === "completed" && row.taskId === taskId && row.kind === "matter" && row.attachments === "[]",
      ordinary: row.kind === "followup" && String(row.requestId).startsWith("boss-instruct:" + taskId + ":")
        && row.attachments === "[]",
      inputTokens: Number(row.tokens ?? 0),
    }));
  }

  groupMatterEvidence(session: ChannelSession, turns: readonly MatterSessionTurn[]) {
    return groupMatterEvidence(this.db, session, turns);
  }

  prepareGroupContext(input: {
    runId: string; channelId: string; agentId: string; providerId: string; cwd: string;
    scope: string; candidate?: ChannelSession; canResume: boolean; relay: boolean; retry?: boolean;
    deferRotation: () => boolean;
  }): { attempt: GroupContextAttempt; summary?: string; loadFallback?: () => string | undefined } {
    const { runId, channelId, agentId, providerId, cwd, scope, candidate } = input;
    const attempt: GroupContextAttempt = {
      scope, providerId, cwd, anchorRunId: runId, turns: 1,
      ...(input.relay ? { excludeHistory: true } : {}),
      ...(candidate ? { prior: { id: candidate.id, externalSessionId: candidate.externalSessionId, updatedAt: candidate.updatedAt } } : {}),
    };
    if (!candidate || (!input.retry && (!input.canResume || candidate.runtimeProviderId !== providerId))) return { attempt };

    // Inspect the actual last user of the binding before filtering by scope.
    // A local desktop turn, different principal or different thread starts clean.
    const boundary = this.contextStart(runId);
    const last = this.db.prepare(`
      SELECT e.payload
      FROM runs r LEFT JOIN events e ON e.run_id = r.id AND e.kind = 'group_context'
      WHERE r.channel_id = ? AND r.agent_id = ? AND r.external_session_id = ?
        AND r.rowid > ? AND r.rowid < (SELECT rowid FROM runs WHERE id = ?)
        AND r.background_task_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM events f WHERE f.run_id = r.id AND f.kind = 'group_resume_failed'
            AND f.payload ->> 'scope' = ? AND f.payload ->> 'bindingId' = ?
        )
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
    `).get(channelId, agentId, candidate.externalSessionId, boundary, runId, scope, candidate.id);
    // An unmarked legacy session cannot prove its connector identity or thread.
    if (!last?.payload) return { attempt };
    const previous = unpack<GroupContextState & { bindingId: string }>(String(last.payload));
    if (previous.scope !== scope || previous.bindingId !== candidate.id) return { attempt };
    attempt.anchorRunId = previous.anchorRunId;
    const loadFallback = input.relay ? undefined : () =>
      this.groupContextSummary(runId, channelId, agentId, candidate.id, scope, previous.anchorRunId);
    // Capability refresh / failover already starts a fresh session; never resume a failed attempt.
    if (input.retry) return { attempt, summary: loadFallback?.() };
    attempt.turns = previous.turns + 1;
    attempt.resumeSessionId = candidate.externalSessionId;
    const reason = groupRotationReason(previous);
    if (!reason || !loadFallback || input.deferRotation()) return { attempt, loadFallback };
    const summary = loadFallback();
    if (!summary) return { attempt };
    attempt.turns = 1;
    attempt.rotated = reason;
    attempt.resumeSessionId = undefined;
    return { attempt, summary };
  }

  // Rebuild only on rotation or failed resume. Keep the original objective and a bounded tail.
  private groupContextSummary(runId: string, channelId: string, agentId: string, bindingId: string, scope: string, anchorRunId: string) {
    if (this.workspace.getActiveSession(channelId, agentId)?.id !== bindingId) return;
    const eligible = `
      SELECT r.id, u.text AS user, u.attachments, u.external_origin_json ->> 'senderName' AS sender,
        CASE WHEN EXISTS (SELECT 1 FROM events sent WHERE sent.run_id = r.id AND sent.kind = 'group_reply_sent')
          THEN a.text ELSE '' END AS assistant
      FROM runs r JOIN messages u ON u.id = r.user_id JOIN messages a ON a.id = r.assistant_id
      JOIN events e ON e.run_id = r.id AND e.kind = 'group_context'
      WHERE r.channel_id = ? AND r.agent_id = ? AND r.background_task_id IS NULL AND ${MAIN_DISPLAY_RUN}
        AND r.rowid > ? AND r.rowid < (SELECT rowid FROM runs WHERE id = ?)
        AND r.status = 'completed' AND ${REINJECTABLE_RUN}
        AND e.payload ->> 'scope' = ? AND e.payload ->> 'bindingId' = ? AND e.payload ->> 'anchorRunId' = ?
        AND NOT COALESCE(e.payload ->> 'excludeHistory', 0)
        AND u.external_origin_json ->> 'sourceKind' = 'group' AND history_safe(u.text) AND history_safe(a.text)`;
    const params = [channelId, agentId, this.contextStart(runId), runId, Date.now(), scope, bindingId, anchorRunId];
    const rows = this.db.prepare(eligible + " ORDER BY r.created_at DESC, r.rowid DESC LIMIT 30").all(...params);
    if (rows.length === 30 && !rows.some(row => row.id === anchorRunId)) {
      const anchor = this.db.prepare(eligible + " AND r.id = ?").get(...params, anchorRunId);
      if (anchor) rows.push(anchor);
    }
    return buildGroupContextSummary(rows.reverse().map(row => ({
      user: String(row.user), assistant: String(row.assistant), sender: row.sender ? String(row.sender) : undefined,
      attachments: unpack<Artifact[]>(String(row.attachments)).map(file => file.name),
    })));
  }

  /** Commit the new binding and its counters with the completed run, never on session_bound alone. */
  private commitGroupContext(runId: string, channelId: string, agentId: string, attempt: GroupContextAttempt) {
    const { prior, resumeSessionId, externalSessionId = resumeSessionId, cwd, providerId, matterId, ...state } = attempt;
    if (!externalSessionId?.trim() || Buffer.byteLength(externalSessionId) > 512 || !cwd?.trim()
      || Buffer.byteLength(cwd) > 2048 || !this.workspace.findProvider(providerId)) return;
    const current = this.workspace.getActiveSession(channelId, agentId, matterId, providerId);
    if (current?.id !== prior?.id || current?.externalSessionId !== prior?.externalSessionId
      || current?.updatedAt !== prior?.updatedAt) return;
    if (resumeSessionId && externalSessionId !== resumeSessionId) state.turns = 1;
    const binding = this.workspace.upsertSession({ channelId, agentId, taskId: matterId, runtimeProviderId: providerId, externalSessionId, cwd });
    this.setRunExternalSession(runId, binding.externalSessionId);
    this.event(runId, matterId ? "group_matter_context" : "group_context", { ...state, bindingId: binding.id });
  }

  markGroupReplySent(runId: string, channelId: string, agentId: string, text: string) {
    if (!text.trim()) return;
    const row = this.db.prepare(`SELECT a.text FROM runs r JOIN messages a ON a.id = r.assistant_id
      JOIN events e ON e.run_id = r.id AND e.kind = 'group_context'
      WHERE r.id = ? AND r.channel_id = ? AND r.agent_id = ? AND r.status = 'completed'
        AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = r.id AND kind = 'group_reply_sent')`)
      .get(runId, channelId, agentId);
    if (row && String(row.text).trim() === text.trim()) this.event(runId, "group_reply_sent");
  }

  finish(runId: string, status: Exclude<RunStatus, "running">, error?: string, groupContext?: GroupContextAttempt) {
    this.invalidateRunCache(runId);
    this.transaction(() => {
      const at = Date.now();
      const run = this.db.prepare(`UPDATE runs SET status = ?, error = ?, updated_at = ?
        WHERE id = ? AND status = 'running' RETURNING background_task_id, topic_id, channel_id, agent_id`).get(status, error ?? null, at, runId);
      if (!run) return;
      if (status === "completed") {
        // Dispatched async/detached subagents continue running independently after the parent
        // turn completes, while subagent rows that already reached a terminal payload state
        // must preserve that exact terminal status (completed vs failed).
        const runningSubagentRows = this.db.prepare(
          "SELECT id, name, error, output FROM tool_executions WHERE run_id = ? AND status = 'running'",
        ).all(runId) as unknown as { id: string; name: string; error: string | null; output: string | null }[];
        if (runningSubagentRows.length > 0) {
          const markSubagentCompleted = this.db.prepare(
            "UPDATE tool_executions SET status = 'completed', error = NULL WHERE run_id = ? AND id = ? AND status = 'running'",
          );
          const markSubagentFailed = this.db.prepare(
            "UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND id = ? AND status = 'running'",
          );
          for (const candidate of runningSubagentRows) {
            if (!isSubagentToolName(candidate.name)) continue;
            const payload = parseSubagentProgressPayload(candidate.output);
            if (!payload) continue;
            if (payload.status === "failed") {
              markSubagentFailed.run(this.pickSubagentError(payload.error, candidate.error), runId, candidate.id);
            } else if (
              payload.status === "completed"
              || payload.asyncMode === "async"
              || payload.asyncMode === "detached"
            ) {
              markSubagentCompleted.run(runId, candidate.id);
            }
          }
        }
      }
      this.db.prepare("UPDATE tool_executions SET status = 'failed', error = ? WHERE run_id = ? AND status = 'running'")
        .run("执行结果未知。", runId);
      if (groupContext?.matterId && run.background_task_id && status === "completed") {
        const task = this.background.findTask(String(run.background_task_id));
        if (task?.rootTaskId === groupContext.matterId && task.runId === runId && task.taskKind === "followup") {
          this.commitGroupContext(runId, String(run.channel_id), String(run.agent_id), groupContext);
        }
      } else if (groupContext && !groupContext.matterId && !run.background_task_id && !run.topic_id) {
        if (status === "completed") {
          this.commitGroupContext(runId, String(run.channel_id), String(run.agent_id), groupContext);
        } else if (groupContext.resumeSessionId && groupContext.prior) {
          // Skip only failed attempts known to be from this very same group, never failed desktop turns.
          this.event(runId, "group_resume_failed", { scope: groupContext.scope, bindingId: groupContext.prior.id });
        }
      }
      this.event(runId, status, { error });
      this.background.finishRun(runId, status, at, error);
      if (!run.background_task_id && !run.topic_id) {
        if (run.channel_id && status !== "stopped") {
          this.workspace.recordChannelReply(String(run.channel_id), at);
        }
        // Background `scheduleMemoryJobs()` is disabled; do not enqueue unused `memory_jobs` rows.
      }
    });
  }

  checkpoint(runId: string, kind: "turn" | "run" | "budget", checkpoint: Checkpoint) {
    this.db.prepare(`INSERT INTO checkpoints (run_id, kind, created_at, payload)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE id = ? AND reinject = 1)`)
      .run(runId, kind, Date.now(), JSON.stringify(checkpoint), runId);
  }

  drainMemoryJob() {
    return this.transaction(() => this.memory.drainOne());
  }

  saveContextSummary(runId: string, summary: ContextSummary) {
    if (!summary.text.trim()) return;
    const coveredRuns = [...new Set(summary.coveredRuns)].filter((id) => id !== runId);
    const sourceRuns = [...new Set([runId, ...summary.sourceRuns, ...coveredRuns])];
    this.transaction(() => {
      const owner = this.db.prepare("SELECT 1 FROM runs WHERE id = ? AND reinject = 1").get(runId);
      if (!owner) return;
      // The owner can still be running. All other sources must still be valid at save time.
      const valid = this.db.prepare(`SELECT COUNT(*) AS n FROM runs r
        JOIN json_each(?) source ON r.id = source.value WHERE r.id != ? AND ${REINJECTABLE_RUN}`)
        .get(JSON.stringify(sourceRuns), runId, Date.now());
      if (valid?.n !== sourceRuns.length - 1) return;
      this.db.prepare("DELETE FROM events WHERE kind = 'context_summary' AND run_id = ?").run(runId);
      this.event(runId, "context_summary", { text: summary.text, coveredRuns, sourceRuns } satisfies ContextSummary);
    });
  }

  restoreContextSummary(eligibleRunIds: string[]): ContextSummary | undefined {
    if (!eligibleRunIds.length) return undefined;
    // The caller supplies the current task/topic lane, restart boundary and applicable memory scopes.
    // Recheck memory expiry here as well, including every indirect source of a rolling summary.
    const row = this.db.prepare(`WITH eligible(id) AS (
        SELECT r.id FROM runs r JOIN json_each(?) allowed ON r.id = allowed.value WHERE ${REINJECTABLE_RUN}
      )
      SELECT e.payload FROM events e JOIN eligible owner ON owner.id = e.run_id
      WHERE e.kind = 'context_summary' AND NOT EXISTS (
        SELECT 1 FROM json_each(e.payload, '$.sourceRuns') src WHERE src.value NOT IN (SELECT id FROM eligible)
      )
      ORDER BY e.seq DESC LIMIT 1`).get(JSON.stringify(eligibleRunIds), Date.now());
    return row ? unpack<ContextSummary>(String(row.payload)) : undefined;
  }

  private historyLane(topicId?: string, channelId?: string) {
    if (!topicId) {
      return channelId
        ? { condition: "r.topic_id IS NULL AND r.background_task_id IS NULL AND r.rewound_at IS NULL AND r.channel_id = ?", params: [channelId] }
        : { condition: "r.topic_id IS NULL AND r.background_task_id IS NULL AND r.rewound_at IS NULL", params: [] };
    }
    return {
      condition: "(r.topic_id = ? OR r.id = ?)",
      params: [topicId, this.topicAnchorRunId(this.workTask(topicId)) ?? null],
    };
  }

  precedingRuns(runId: string, limit: number, topicId = this.topicForRun(runId)) {
    if (this.isBackgroundOnly(runId)) return [];
    const lane = this.historyLane(topicId, this.channelForRun(runId));
    return this.db.prepare(`SELECT r.id FROM runs r
      WHERE r.rowid > ? AND r.rowid < (SELECT rowid FROM runs WHERE id = ?) AND ${lane.condition}
      ORDER BY r.rowid DESC LIMIT ?`)
      .all(topicId ? 0 : this.contextStart(runId), runId, ...lane.params, limit).map(({ id }) => String(id));
  }

  /** Only the latest completed, reinjectable text from this exact Pi session.
   * Never use other providers, attachments, tool output or model reasoning as a restart fallback. */
  piResumeContext(runId: string, agentId: string, channelId: string, sessionId: string): string | undefined {
    const rows = this.db.prepare(`
      SELECT substr(u.text, 1, 600) AS question, substr(a.text, 1, 1200) AS answer
      FROM runs r JOIN messages u ON u.id = r.user_id JOIN messages a ON a.id = r.assistant_id
      WHERE r.external_session_id = ? AND r.agent_id = ? AND r.channel_id = ?
        AND r.rowid > ? AND r.rowid < (SELECT rowid FROM runs WHERE id = ?)
        AND r.status = 'completed' AND ${REINJECTABLE_RUN}
        AND history_safe(u.text) AND history_safe(a.text)
      ORDER BY r.rowid DESC LIMIT 3
    `).all(sessionId, agentId, channelId, this.contextStart(runId), runId, Date.now());
    if (!rows.length) return undefined;
    return "此前会话节选，仅供参考，操作前重新核实状态。\n" + JSON.stringify(rows.reverse());
  }

  history(runId: string, limit: number, taskId?: string, includeRecent = true, topicId = this.topicForRun(runId)): HistoricalRun[] {
    if (this.isBackgroundOnly(runId)) return [];
    const channelId = this.channelForRun(runId);
    const lane = this.historyLane(topicId, channelId);
    const selectRecent = topicId ? "" : `AND (tr.task_id = ? OR (? AND r.rowid IN (
      SELECT rowid FROM runs WHERE topic_id IS NULL AND background_task_id IS NULL AND rewound_at IS NULL AND channel_id = ? ORDER BY rowid DESC LIMIT ?)))`;
    const rows = this.db.prepare(`
      SELECT r.id, r.status, r.error, r.rowid AS chronology, r.created_at AS createdAt, r.updated_at AS updatedAt,
             r.foreground_task_id AS taskId, r.topic_id AS topicId, r.agent_id AS agentId,
             r.user_id AS userId, r.assistant_id AS assistantId, u.text AS userText,
             a.text AS assistantText, u.attachments,
             (SELECT payload FROM checkpoints WHERE run_id = r.id AND kind = 'run' ORDER BY seq DESC LIMIT 1) AS checkpoint
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id
      LEFT JOIN memory_task_runs tr ON tr.run_id = r.id
      WHERE r.rowid > ? AND r.rowid < (SELECT rowid FROM runs WHERE id = ?) AND ${REINJECTABLE_RUN}
        AND ${lane.condition} ${selectRecent}
      ORDER BY (tr.task_id = ?) DESC, r.rowid DESC LIMIT ?
    `).all(topicId ? 0 : this.contextStart(runId), runId, Date.now(), ...lane.params,
      ...(topicId ? [] : [taskId ?? null, Number(includeRecent), channelId, limit + 1]), taskId ?? "", limit) as unknown as (Omit<HistoricalRun, "checkpoint" | "inputRefs" | "refs" | "taskId" | "topicId" | "agentId"> & {
      checkpoint: string | null;
      attachments: string; chronology: number; taskId: string | null; topicId: string | null; agentId: string | null;
    })[];
    const scopes = this.db.prepare("SELECT DISTINCT scope FROM run_memory WHERE run_id = ?");
    return rows.sort((left, right) => left.chronology - right.chronology).map(({ checkpoint, attachments, chronology: _chronology, taskId, topicId, agentId, ...row }) => {
      const inputRefs = unpack<Artifact[]>(attachments);
      const artifacts = [...inputRefs, ...this.runArtifacts(row.id)];
      return {
        ...row,
        ...(taskId ? { taskId } : {}),
        ...(topicId ? { topicId } : {}),
        ...(agentId ? { agentId } : {}),
        checkpoint: checkpoint ? unpack<Checkpoint>(checkpoint) : null,
        inputRefs,
        refs: [...new Map(artifacts.map((artifact) => [artifact.id, artifact])).values()],
        memoryScopes: [...new Set([
          ...(scopes.all(row.id) as { scope: string }[]).map(({ scope }) => scope),
          this.memory.taskForRun(row.id)?.scope ?? "global",
        ])],
      };
    });
  }

  previousHistoryLookup(runId: string): string | undefined {
    if (this.isBackgroundOnly(runId)) return;
    const topicId = this.topicForRun(runId);
    const channelId = this.channelForRun(runId);
    // Pick the immediately preceding visible turn first. An intervening turn
    // about something else must not revive a more distant history lookup.
    const prior = this.db.prepare(`WITH prior AS (
      SELECT r.id FROM runs r WHERE r.background_only = 0 AND r.rewound_at IS NULL AND r.topic_id IS ? AND r.channel_id = ? AND r.rowid > ?
        AND r.rowid < (SELECT rowid FROM runs WHERE id = ?) ORDER BY r.rowid DESC LIMIT 1
    ) SELECT u.text FROM prior JOIN runs r ON r.id = prior.id JOIN messages u ON u.id = r.user_id
      WHERE r.reinject = 1 AND r.background_task_id IS NULL AND history_safe(u.text)
        AND EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id AND e.kind = 'history_browse')`
    ).get(topicId ?? null, channelId, topicId ? 0 : this.contextStart(runId), runId);
    return typeof prior?.text === "string" ? prior.text : undefined;
  }

  searchHistoryPage(runId: string, options: HistorySearchOptions = {}): HistoryPage {
    if (this.isBackgroundOnly(runId)) return { turns: [], hasMore: false };
    const topicId = this.topicForRun(runId);
    const segment = this.contextStart(runId);
    const owner = Number(this.db.prepare("SELECT rowid AS sequence FROM runs WHERE id = ?").get(runId)?.sequence);
    if (!Number.isSafeInteger(owner)) throw new Error("找不到当前对话。");
    let sourceRunId = runId;
    let rechecked: HistoryBrowseState | undefined;
    if (options.continuePrevious) {
      const last = this.db.prepare(`SELECT e.payload, r.id, r.reinject AND origin.reinject AND history_safe(u.text) AS accessible
        FROM events e JOIN runs r ON r.id = e.run_id JOIN messages u ON u.id = r.user_id
        LEFT JOIN runs origin ON origin.id = COALESCE(e.payload ->> 'sourceRunId', e.run_id)
        WHERE e.kind = 'history_browse' AND r.background_only = 0 AND r.topic_id IS ? AND r.rowid > ? AND r.rowid <= ?
        ORDER BY e.seq DESC LIMIT 1`).get(topicId ?? null, topicId ? 0 : segment, owner);
      if (!last?.accessible) return { turns: [], hasMore: false, continuation: "missing" };
      const previous = unpack<HistoryBrowseState>(String(last.payload));
      sourceRunId = previous.sourceRunId ?? String(last.id);
      if (!previous.cursor) {
        if (!options.recheckExhausted || previous.ceiling === undefined) {
          this.event(runId, "history_browse", { ...previous, sourceRunId });
          return { turns: [], hasMore: false, totalMatches: previous.totalMatches, continuation: "exhausted" };
        }
        rechecked = previous;
      }
      options = { ...previous, cursor: rechecked ? previous.pageCursor : previous.cursor,
        limit: options.limit ?? previous.limit, continuePrevious: true };
    }
    const { query = "", scope = "all", role = "both", order = "newest", since = 0,
      until = Number.MAX_SAFE_INTEGER, limit = 6, cursor } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("每页可查看 1 至 20 轮历史。");
    if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since >= until) throw new Error("历史查询时间范围无效。");
    const term = query.trim().toLowerCase();
    const forward = order === "oldest";
    const direction = forward ? "ASC" : "DESC";
    let ceiling = rechecked?.ceiling ?? owner - 1;
    let pivotAt = forward ? -1 : Number.MAX_SAFE_INTEGER;
    let pivotRow = pivotAt;
    if (cursor !== undefined) {
      const match = /^(oldest|newest):(\d+):(\d+):(\d+)$/.exec(cursor);
      if (!match || match[1] !== order) throw new Error("历史分页游标无效。");
      [ceiling, pivotAt, pivotRow] = match.slice(2).map(Number);
      if (![ceiling, pivotAt, pivotRow].every(Number.isSafeInteger) || ceiling >= owner || pivotRow > ceiling) {
        throw new Error("历史分页游标无效。");
      }
    }
    // The SQL selects original messages, not model context. Expiry or a replacement
    // may retire a choice without retracting the conversation that recorded it.
    const channelId = this.channelForRun(runId);
    const lane = topicId ? this.historyLane(topicId, channelId)
      : { condition: `${MAIN_DISPLAY_RUN} AND r.channel_id = ?`, params: [channelId] };
    const lower = scope === "current" ? segment : 0;
    const upper = scope === "archive" ? Math.min(ceiling, segment) : ceiling;
    const searchSql = `WITH visible AS (
      SELECT r.rowid AS sequence, r.id AS runId, r.status, u.id AS userMessageId,
        CASE WHEN $user AND u.created_at >= $since AND u.created_at < $until THEN u.text END AS request,
        CASE WHEN $user AND u.created_at >= $since AND u.created_at < $until THEN u.attachments ELSE '[]' END AS inputs,
        CASE WHEN $assistant AND a.created_at >= $since AND a.created_at < $until THEN a.text END AS reply,
        u.attachments AS originalInputs, u.created_at AS userAt, a.created_at AS replyAt, a.id AS replyMessageId
      FROM runs r JOIN messages u ON u.id = r.user_id LEFT JOIN messages a ON a.id = r.assistant_id AND r.background_task_id IS NULL
      WHERE r.rowid > $lower AND r.rowid <= $upper AND r.background_only = 0 AND ${lane.condition}
        AND history_safe(u.text) AND history_safe(a.text)
        AND NOT EXISTS (SELECT 1 FROM run_memory_versions used LEFT JOIN memory_versions v ON v.version = used.version
          WHERE used.run_id = r.id AND (v.version IS NULL OR v.corrected = 1))
        AND NOT EXISTS (SELECT 1 FROM run_memory used JOIN memory_items i ON i.scope = used.scope AND i.key = used.key
          WHERE used.run_id = r.id AND i.forgotten = 1)
        -- An excluded legacy run may only identify a key. Recreating a forgotten key
        -- must never grant access to a run whose original version cannot be identified.
        AND (r.reinject = 1 OR (
          EXISTS (SELECT 1 FROM run_memory_versions used WHERE used.run_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM run_memory keys WHERE keys.run_id = r.id AND NOT EXISTS (
            SELECT 1 FROM run_memory_versions used JOIN memory_versions v ON v.version = used.version
            JOIN memory_items i ON i.id = v.item_id
            WHERE used.run_id = r.id AND i.scope = keys.scope AND i.key = keys.key))))
    ), hits AS (
      SELECT *, request IS NOT NULL AND ($term = '' OR instr(lower(request), $term) > 0
        OR EXISTS (SELECT 1 FROM json_each(inputs) f WHERE history_safe(f.value ->> 'name') AND instr(lower(f.value ->> 'name'), $term) > 0)) AS userHit,
        reply IS NOT NULL AND ($term = '' OR instr(lower(reply), $term) > 0
          OR EXISTS (SELECT 1 FROM artifacts f WHERE f.run_id = visible.runId AND history_safe(f.name) AND instr(lower(f.name), $term) > 0
            AND NOT EXISTS (SELECT 1 FROM json_each(originalInputs) input WHERE input.value ->> 'id' = f.id))) AS replyHit FROM visible
    ), matches AS (
      SELECT *, CASE WHEN userHit THEN userAt ELSE replyAt END AS createdAt FROM hits WHERE userHit OR replyHit
    )`;
    const filters = { $user: Number(role !== "assistant"), $assistant: Number(role !== "user"), $since: since,
      $until: until, $lower: lower, $upper: upper, $term: term };
    // Count matching turns in the original range, before the pagination cursor.
    const totalMatches = Number(this.db.prepare(searchSql + " SELECT count(*) AS n FROM matches").get(filters, ...lane.params)!.n);
    const candidates = this.db.prepare(searchSql + ` SELECT * FROM matches WHERE (createdAt, sequence) ${forward ? ">" : "<"} ($pivotAt, $pivotRow)
      ORDER BY createdAt ${direction}, sequence ${direction} LIMIT $take`).all(
        { ...filters, $pivotAt: pivotAt, $pivotRow: pivotRow, $take: limit + 1 },
        ...lane.params,
      ) as unknown as (Pick<ArchivedTurn, "runId" | "status" | "createdAt"> & {
        sequence: number; userMessageId: string; request: string | null; reply: string | null; inputs: string; originalInputs: string; replyMessageId: string | null;
      })[];
    const excerpt = (text: string, bytes: number) => {
      const start = Math.max(0, text.toLowerCase().indexOf(term) - 64);
      return boundText((start ? "…" : "") + text.slice(start), bytes);
    };
    const page = candidates.slice(0, limit);
    const turns = page.map(({ sequence: _sequence, runId, status, createdAt, userMessageId, request, reply, inputs, originalInputs, replyMessageId }) => {
      const refs = unpack<Artifact[]>(inputs);
      if (reply !== null) {
        const inputIds = new Set(unpack<Artifact[]>(originalInputs).map(({ id }) => id));
        refs.push(...this.runArtifacts(runId).filter(({ id }) => !inputIds.has(id)));
      }
      const safeRefs = refs.filter(({ name }) => !CREDENTIAL_IN_MEMORY.test(name));
      safeRefs.sort((a, b) => Number(b.name.toLowerCase().includes(term)) - Number(a.name.toLowerCase().includes(term)));
      return { runId, status, createdAt, ...(request !== null ? { userMessageId } : {}), request: excerpt(request ?? "", 360),
        ...(reply !== null && replyMessageId ? { reply: excerpt(reply, 900), replyMessageId } : {}),
        refs: safeRefs.slice(0, 4) };
    });
    const hasMore = !rechecked && candidates.length > limit;
    const last = page.at(-1);
    const nextCursor = hasMore && last ? `${order}:${ceiling}:${last.createdAt}:${last.sequence}` : undefined;
    // For a recheck, rerun the final page against its original upper bound and
    // today's visibility rules. Never copy historical excerpts into browse state.
    const state: HistoryBrowseState = CREDENTIAL_IN_MEMORY.test(query) ? { totalMatches, sourceRunId }
      : { sourceRunId, query, scope, role, order, since, until, limit: rechecked?.limit ?? limit,
          ceiling, pageCursor: cursor, cursor: nextCursor, totalMatches };
    this.event(runId, "history_browse", state);
    const continuation = rechecked ? "rechecked" : options.continuePrevious ? "resumed" : undefined;
    return { turns, hasMore, totalMatches, ...(nextCursor ? { nextCursor } : {}), ...(continuation ? { continuation } : {}) };
  }

  listMemory(): Memory[] {
    return this.memory.list();
  }

  useMemory(runId: string, records: (Pick<Memory, "scope" | "key"> & { version?: number })[]) {
    const insert = this.db.prepare("INSERT OR IGNORE INTO run_memory VALUES (?, ?, ?)");
    const insertVersion = this.db.prepare("INSERT OR IGNORE INTO run_memory_versions VALUES (?, ?)");
    for (const { scope, key, version } of records) {
      insert.run(runId, scope, key);
      if (version !== undefined) insertVersion.run(runId, version);
    }
  }

  inheritMemory(runId: string, ancestors: string[]) {
    const inherit = this.db.prepare(`INSERT OR IGNORE INTO run_memory
      SELECT ?, scope, key FROM run_memory WHERE run_id = ?`);
    const inheritVersions = this.db.prepare(`INSERT OR IGNORE INTO run_memory_versions
      SELECT ?, version FROM run_memory_versions WHERE run_id = ?`);
    for (const ancestor of ancestors) {
      inherit.run(runId, ancestor);
      inheritVersions.run(runId, ancestor);
    }
  }

  tracksMemory(runId: string, scope: string, key: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM run_memory WHERE run_id = ? AND scope = ? AND key = ?")
      .get(runId, scope, key));
  }

  memoryUpdate(scope: string, key: string, value: string, source: string) {
    const { record, invalidated } = this.changeMemory({ operation: "save", scope, key, value, source });
    if (!record) throw new Error("未能保存该记忆。");
    const { scope: savedScope, key: savedKey, value: savedValue, source: savedSource, updatedAt } = record;
    return { record: { scope: savedScope, key: savedKey, value: savedValue, source: savedSource, updatedAt }, invalidated };
  }

  memoryRestorePrevious(scope: string, key: string, previousValue: string) {
    return this.transaction(() => {
      const result = this.memory.rollbackLatestVersion(scope, key, previousValue);
      const invalidated = result.previous !== undefined && result.status === "updated";
      const affected = result.previous ?? result.record;
      if (invalidated && affected) this.invalidateMemory(affected.scope, affected.key, false);
      const record = result.record;
      if (!record) throw new Error("未能恢复该记忆的上一版本。");
      const { scope: savedScope, key: savedKey, value: savedValue, source: savedSource, updatedAt } = record;
      return {
        record: { scope: savedScope, key: savedKey, value: savedValue, source: savedSource, updatedAt },
        invalidated,
      };
    });
  }

  memoryDelete(scope: string, key: string) {
    return this.changeMemory({ operation: "forget", scope, key, source: "user" }).status === "forgotten";
  }

  changeMemory(change: MemoryChange, runId?: string, aliases: string[] = []) {
    return this.transaction(() => {
      const result = this.memory.write(change);
      const invalidated = result.previous !== undefined && ["updated", "ended", "forgotten"].includes(result.status);
      const affected = result.previous ?? result.record;
      if (invalidated && affected) this.invalidateMemory(affected.scope, affected.key, result.status === "forgotten");
      if (runId && affected) {
        this.useMemory(runId, [result.record ?? affected]);
        if (invalidated && result.status !== "updated") this.excludeFromHistory(runId);
      }
      if (result.record) for (const alias of aliases) this.memory.addAlias(change.scope, alias);
      return { ...result, invalidated };
    });
  }

  excludeFromHistory(runId: string, removeIndex = true) {
    this.invalidateRunCache(runId);
    this.db.prepare("UPDATE runs SET reinject = 0 WHERE id = ?").run(runId);
    this.db.prepare("DELETE FROM checkpoints WHERE run_id = ?").run(runId);
    this.db.prepare(`DELETE FROM events WHERE kind = 'context_summary' AND (run_id = ?
      OR EXISTS (SELECT 1 FROM json_each(events.payload, '$.sourceRuns') src WHERE src.value = ?))`).run(runId, runId);
    if (removeIndex) this.memory.removeIndex([runId]);
  }

  private invalidateMemory(scope: string, key: string, removeIndex: boolean) {
    const affected = this.db.prepare("SELECT run_id AS runId FROM run_memory WHERE scope = ? AND key = ?")
      .all(scope, key);
    for (const { runId } of affected) this.excludeFromHistory(String(runId), removeIndex);
  }

  channelRecentRunsSignature(channelId: string): string {
    const rows = this.db.prepare(
      `SELECT id, status, updated_at AS updatedAt, rewound_at AS rewoundAt
       FROM runs WHERE channel_id = ? ORDER BY created_at DESC LIMIT 3`,
    ).all(channelId) as { id: string; status: string; updatedAt: number; rewoundAt: number | null }[];
    if (rows.length === 0) return "";
    return rows.map((r) => `${r.id}:${r.status}:${r.updatedAt}:${r.rewoundAt ?? 0}`).join(",");
  }

  snapshot(beforeRunId?: string, channelId = DEFAULT_CHANNEL_ID, conversationPage = false): Snapshot {
    const channel = this.workspace.getChannel(channelId);
    const pageSize = conversationPage ? REMOTE_CONVERSATION_PAGE_SIZE : CONVERSATION_PAGE_SIZE;
    // Legacy restart markers may be attached to a turn that now belongs inside its topic.
    // Project those onto the preceding visible turn without changing any stored boundary.
    const list = this.db.prepare(`SELECT ${runFields}, (
      SELECT MAX(marker.created_at) FROM conversation_restarts marker CROSS JOIN runs after ON after.id = marker.after_run_id
      WHERE after.channel_id = r.channel_id AND after.rowid >= r.rowid AND after.rowid < COALESCE((
        SELECT next.rowid FROM runs next WHERE next.channel_id = r.channel_id AND next.rowid > r.rowid AND next.background_only = 0 AND next.topic_id IS NULL AND next.rewound_at IS NULL
        ORDER BY next.rowid LIMIT 1
      ), 9223372036854775807)
    ) AS restartAfter FROM runs r
      WHERE ${MAIN_DISPLAY_RUN} AND r.channel_id = ? AND (? IS NULL OR r.rowid < (SELECT older.rowid FROM runs older
        WHERE older.id = ? AND older.channel_id = r.channel_id))
      ORDER BY r.rowid DESC LIMIT ?`);
    const rows = list.all(channel.id, beforeRunId ?? null, beforeRunId ?? null, pageSize + 1) as unknown as RunRow[];
    const page = rows.slice(0, pageSize);
    const { messages, runs } = this.readRuns(page.reverse(), true, conversationPage);
    const background = beforeRunId || conversationPage ? undefined : this.backgroundSnapshot(undefined, channel.id);
    const activeTopicRows = beforeRunId ? [] : this.db.prepare(`SELECT ${runFields}, NULL AS restartAfter FROM runs r
      WHERE r.channel_id = ? AND r.topic_id IS NOT NULL AND r.status = 'running' AND r.background_task_id IS NULL
      ORDER BY r.rowid DESC LIMIT 1`).all(channel.id) as unknown as RunRow[];
    const activeTopicRun = activeTopicRows.length ? this.readRuns(activeTopicRows, false, conversationPage).runs[0] : undefined;
    const latest = beforeRunId ? undefined : this.db.prepare(`SELECT id AS runId, topic_id AS taskId
      FROM runs WHERE channel_id = ? AND background_only = 0 ORDER BY rowid DESC LIMIT 1`)
      .get(channel.id) as { runId: string; taskId: string | null } | undefined;
    const latestTopicReply = latest?.taskId ? { runId: latest.runId, taskId: latest.taskId } : undefined;
    const taskMap = new Map(background?.tasks.map((task) => [task.id, task]));
    for (const taskId of [...this.background.linkedTaskIdsForSourceRuns(page.map(({ id }) => id)),
      ...page.flatMap((run) => [run.taskId, run.backgroundTaskId]),
      activeTopicRun?.topicId, latestTopicReply?.taskId]) {
      if (!taskId || taskMap.has(taskId)) continue;
      const task = this.background.visibleTask(taskId);
      if (task) taskMap.set(taskId, this.withTaskResults(task, true));
    }
    const tasks = [...taskMap.values()];
    const localDeviceId = conversationPage ? null : this.workspace.getOrCreateLocalDeviceId();
    const visibleMemory = conversationPage
      ? []
      : this.listMemory().filter((m) => (
          !isDeviceMemoryScope(m.scope) || isCurrentDeviceMemoryScope(m.scope, localDeviceId)
        ));
    return {
      channelId: channel.id,
      messages, runs, memory: visibleMemory, hasEarlier: rows.length > pageSize,
      ...(tasks.length ? { tasks } : {}),
      ...(background?.schedules.length ? { schedules: background.schedules } : {}),
      ...(background?.hasEarlierTasks ? { hasEarlierTasks: true, nextTaskCursor: background.nextTaskCursor } : {}),
      ...(activeTopicRun ? { activeTopicRun } : {}),
      ...(latestTopicReply ? { latestTopicReply } : {}),
    };
  }

  runTrace(runId: string, scope: { taskId?: string; channelId?: string }): RunTrace {
    const { taskId, channelId } = scope;
    if (Boolean(taskId) === Boolean(channelId)) throw new Error("请指定运行记录所属的任务或对话。");
    const run = (taskId
      ? this.db.prepare(`SELECT ${runFields}, NULL AS restartAfter FROM runs r JOIN background_tasks t ON t.id = r.background_task_id
          WHERE r.id = ? AND r.rewound_at IS NULL AND (t.id = ? OR t.root_task_id = ?)`).get(runId, taskId, taskId)
      : this.db.prepare(`SELECT ${runFields}, NULL AS restartAfter FROM runs r
          LEFT JOIN background_tasks mt ON mt.id = r.background_task_id
          WHERE r.id = ? AND r.channel_id = ? AND ${MAIN_DISPLAY_RUN}
            AND (r.background_task_id IS NULL OR mt.request_id LIKE 'migrated-chat:%')`).get(runId, channelId!)
    ) as RunRow | undefined;
    if (!run) throw new Error("找不到此任务或对话的运行记录。");
    const { tools, thinking, cliLogCount } = this.readRuns([run]).runs[0]!;
    // Paged RunTrace omits ephemeral live draftText, so omit empty-detail model_request entries
    // to match readTraceSummaries and avoid exposing empty expandable rows.
    const visibleThinking = thinking?.filter((step) => Boolean(step.detail?.trim()));
    return {
      tools: taskId ? tools.map((tool) => {
        const isMedia = isMediaToolName(tool.name, tool.input);
        const compactSubagent = isSubagentToolName(tool.name)
          ? compactSubagentProgressPayload(tool.output)
          : null;
        const boundedInput = tool.input ? boundMediaAwareToolPayload(tool.name, tool.input, 1_600) : undefined;
        const boundedOutput = compactSubagent
          ? compactSubagent.compactJson
          : (tool.output ? boundMediaAwareToolPayload(tool.name, tool.output, 2_000) : undefined);
        const outputDeferred = Boolean(
          compactSubagent?.deferred
          || (isMedia && ((tool.input && boundedInput !== tool.input) || (tool.output && boundedOutput !== tool.output))),
        );
        return {
          ...tool,
          ...(boundedInput ? { input: boundedInput } : {}),
          ...(boundedOutput ? { output: boundedOutput } : {}),
          ...(outputDeferred ? { outputDeferred: true as const } : {}),
        };
      }) : tools,
      ...(visibleThinking?.length ? { thinking: visibleThinking } : {}),
      ...(cliLogCount ? { cliLogCount } : {}),
    };
  }

  private readPagedMediaTools(runIds: readonly string[]): Map<string, ToolExecution[]> {
    const byRun = new Map<string, ToolExecution[]>();
    if (!runIds.length) return byRun;
    const scope = JSON.stringify(runIds);
    const rows = this.db.prepare(`SELECT run_id AS runId, id, name, label, status, error, input, output
      FROM tool_executions
      WHERE run_id IN (SELECT value FROM json_each(?))
        AND name IN (${MEDIA_TOOL_SQL_IN})
      ORDER BY rowid ASC`).all(scope) as {
        runId: string; id: string; name: string; label: string | null; status: ToolExecution["status"];
        error: string | null; input: string | null; output: string | null;
      }[];
    if (!rows.length) return byRun;
    const mediaRunIds = [...new Set(rows.map((r) => r.runId))];
    const timingEvents = this.db.prepare(`SELECT run_id AS runId, seq, kind, created_at AS createdAt, payload
      FROM events
      WHERE run_id IN (SELECT value FROM json_each(?))
        AND kind IN ('tool_started', 'tool_finished')
      ORDER BY seq ASC`).all(JSON.stringify(mediaRunIds)) as unknown as (ActivityEvent & { runId: string })[];
    const evsByRun = new Map<string, ActivityEvent[]>();
    for (const ev of timingEvents) {
      const bucket = evsByRun.get(ev.runId);
      if (bucket) bucket.push(ev);
      else evsByRun.set(ev.runId, [ev]);
    }
    const timingByRun = new Map<string, ReturnType<typeof timeline>["toolTiming"]>();
    for (const [rid, evs] of evsByRun) {
      timingByRun.set(rid, timeline(evs).toolTiming);
    }
    for (const row of rows) {
      if (!isMediaToolName(row.name, row.input ?? undefined)) continue;
      const timing = timingByRun.get(row.runId)?.get(row.id);
      const compact = compactMediaToolForPagePreview({
        id: row.id,
        name: canonicalToolName(row.name),
        ...(timing ?? {}),
        ...(row.label ? { label: row.label } : {}),
        status: row.status,
        ...(row.error ? { error: row.error } : {}),
        ...(row.input ? { input: row.input } : {}),
        ...(row.output ? { output: row.output } : {}),
      });
      const list = byRun.get(row.runId);
      if (list) list.push(compact);
      else byRun.set(row.runId, [compact]);
    }
    return byRun;
  }

  private readTraceSummaries(runIds: readonly string[]) {
    const summaries = new Map<string, { count: number; stepTimes: number[]; digest?: RunTraceDigest }>();
    if (!runIds.length) return summaries;
    const ensure = (runId: string) => {
      let item = summaries.get(runId);
      if (!item) {
        item = { count: 0, stepTimes: [] };
        summaries.set(runId, item);
      }
      return item;
    };
    const scope = JSON.stringify(runIds);
    const toolRows = this.db.prepare(`SELECT run_id AS runId, id, name, label, status, error,
      CASE
        WHEN input IS NULL THEN NULL
        WHEN lower(name) IN ('todo_list', 'todowrite', 'todo_write', 'plan', 'update_plan', 'matter_plan_update')
          OR lower(name) LIKE '%__update_plan'
          OR lower(name) LIKE '%__matter_plan_update'
          OR lower(name) LIKE '%__todowrite'
          OR lower(name) LIKE '%__todo_write' THEN substr(input, 1, 4096)
        ELSE substr(input, 1, 512)
      END AS input,
      CASE
        WHEN output IS NULL THEN NULL
        WHEN lower(name) IN ('todo_list', 'todowrite', 'todo_write', 'plan', 'update_plan', 'matter_plan_update')
          OR lower(name) LIKE '%__update_plan'
          OR lower(name) LIKE '%__matter_plan_update'
          OR lower(name) LIKE '%__todowrite'
          OR lower(name) LIKE '%__todo_write' THEN substr(output, 1, 4096)
        ELSE substr(output, 1, 256)
      END AS output
      FROM tool_executions
      WHERE run_id IN (SELECT value FROM json_each(?)) AND name != 'capability_overview'
      ORDER BY rowid ASC`)
      .all(scope) as unknown as (TraceDigestToolRow & { runId: string })[];
    if (toolRows.length > 0) {
      const runsWithTools = [...new Set(toolRows.map((r) => r.runId))];
      const timingRows = this.db.prepare(`SELECT run_id AS runId, seq, kind, created_at AS createdAt, payload
        FROM events
        WHERE run_id IN (SELECT value FROM json_each(?))
          AND kind IN ('tool_started', 'tool_finished')
        ORDER BY seq ASC`).all(JSON.stringify(runsWithTools)) as unknown as (ActivityEvent & { runId: string })[];
      const timingEventsByRun = new Map<string, ActivityEvent[]>();
      for (const ev of timingRows) {
        const list = timingEventsByRun.get(ev.runId);
        if (list) list.push(ev);
        else timingEventsByRun.set(ev.runId, [ev]);
      }
      const toolTimingByRun = new Map<string, ReturnType<typeof timeline>["toolTiming"]>();
      for (const [rid, evs] of timingEventsByRun) {
        toolTimingByRun.set(rid, timeline(evs).toolTiming);
      }
      const digestRowsByRun = new Map<string, TraceDigestToolRow[]>();
      for (const row of toolRows) {
        const item = ensure(row.runId);
        item.count += 1;
        const digestList = digestRowsByRun.get(row.runId);
        if (digestList) digestList.push(row);
        else digestRowsByRun.set(row.runId, [row]);
        // Still-running tools always stay in the tail segment (matching filterToolsForSegmentWindow),
        // so omit their timestamps from stepTimes while retaining them in total count.
        if (row.status === "running") continue;
        const timing = toolTimingByRun.get(row.runId)?.get(row.id);
        const ts = timing?.startedAt ?? timing?.finishedAt;
        if (typeof ts === "number" && Number.isFinite(ts)) {
          item.stepTimes.push(ts);
        }
      }
      for (const [rid, rows] of digestRowsByRun) {
        const digest = buildRunTraceDigest(rows);
        if (digest) ensure(rid).digest = digest;
      }
    }
    // Preserve activity order and model request/finish behavior while avoiding loading trace text.
    const thinkingRows = this.db.prepare(`SELECT e.run_id AS runId, r.status AS runStatus, e.seq, e.created_at AS createdAt,
      CASE WHEN e.kind = 'answer_finished' THEN 'model_finished' ELSE e.kind END AS kind,
      json_object('ordinal', json_extract(e.payload, '$.ordinal'), 'detail', CASE
        WHEN e.kind = 'thinking_finished' AND typeof(json_extract(e.payload, '$.detail')) = 'text'
          AND trim(json_extract(e.payload, '$.detail'), char(9, 10, 13, 32)) != ''
          AND json_extract(e.payload, '$.detail') NOT IN (SELECT value FROM json_each(?))
          AND (r.status = 'running' OR json_extract(e.payload, '$.detail') IS NOT r.error)
        THEN 'visible' ELSE '' END) AS payload
      FROM events e JOIN runs r ON r.id = e.run_id
      WHERE e.run_id IN (SELECT value FROM json_each(?)) AND json_valid(e.payload)
        AND e.kind IN ('model_request', 'model_finished', 'answer_finished', 'thinking_finished')
      ORDER BY e.seq`).all(JSON.stringify([...LEGACY_MODEL_STATUS]), scope) as unknown as (ActivityEvent & { runId: string; runStatus: string })[];
    const byRun = new Map<string, ActivityEvent[]>();
    const runStatusByRun = new Map<string, string>();
    for (const row of thinkingRows) {
      runStatusByRun.set(row.runId, row.runStatus);
      const events = byRun.get(row.runId);
      if (events) events.push(row);
      else byRun.set(row.runId, [row]);
    }
    for (const [id, events] of byRun) {
      const isRunRunning = runStatusByRun.get(id) === "running";
      // Count only thinking steps with visible detail (matching paged runTrace and UI visibility),
      // so bare in-flight model_request events do not advertise empty expandable traces.
      const visibleThinking = timeline(events).thinking.filter(({ detail }) => Boolean(detail));
      if (!visibleThinking.length) continue;
      const item = ensure(id);
      item.count += visibleThinking.length;
      for (const th of visibleThinking) {
        if (isRunRunning && th.finishedAt === undefined) continue;
        if (typeof th.startedAt === "number" && Number.isFinite(th.startedAt)) {
          item.stepTimes.push(th.startedAt);
        }
      }
    }
    for (const item of summaries.values()) {
      item.stepTimes.sort((a, b) => a - b);
    }
    return summaries;
  }

  private readRuns(rows: RunRow[], hideMovedReplies = false, conversationPage = false) {
    if (rows.length === 0) return { messages: [] as ConversationMessage[], runs: [] as Run[] };

    const hideFlag = hideMovedReplies ? "1" : "0";
    const pageVariant = conversationPage ? "page" : "full";
    const resolvedByIndex = new Array<{ run: Run; messages: ConversationMessage[] } | undefined>(rows.length);
    const uncachedIndices: number[] = [];

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.status !== "running") {
        const cacheKey = `${row.id}|${hideFlag}|${pageVariant}`;
        const sig = `${row.status}|${row.updatedAt}|${row.error ?? ""}|${row.backgroundTaskId ?? ""}|${row.taskId ?? ""}|${row.topicId ?? ""}|${row.restartAfter ?? ""}`;
        const hit = this.completedRunCache.get(cacheKey);
        if (hit && hit.sig === sig) {
          // Promote to MRU position
          this.completedRunCache.delete(cacheKey);
          this.completedRunCache.set(cacheKey, hit);
          resolvedByIndex[i] = { run: hit.run, messages: hit.messages };
          continue;
        }
      }
      uncachedIndices.push(i);
    }

    if (uncachedIndices.length > 0) {
      const uncachedRows = uncachedIndices.map((idx) => rows[idx]!);
      const allUncachedIds = uncachedRows.map((r) => r.id);
      const allPlaceholders = allUncachedIds.map(() => "?").join(", ");

      // Batch 1: messages for all uncached runs
      const messagesByRun = new Map<string, MessageRow[]>();
      const allMessageRows = this.db.prepare(
        `SELECT ${messageColumns} FROM messages m WHERE m.run_id IN (${allPlaceholders}) ORDER BY m.rowid`,
      ).all(...allUncachedIds) as unknown as MessageRow[];
      for (const mRow of allMessageRows) {
        const bucket = messagesByRun.get(mRow.runId);
        if (bucket) bucket.push(mRow);
        else messagesByRun.set(mRow.runId, [mRow]);
      }

      // Only query activity/tools/artifacts/extensions for runs that don't hide activity
      const detailIds = uncachedRows
        .filter((r) => !(hideMovedReplies && Boolean(r.backgroundTaskId)))
        .map((r) => r.id);

      const traceSummaries = conversationPage ? this.readTraceSummaries(detailIds) : undefined;
      const pagedMediaToolsByRun = conversationPage ? this.readPagedMediaTools(detailIds) : undefined;
      const activitiesByRun = new Map<string, ActivityEvent[]>();
      const cliLogCountsByRun = new Map<string, number>();
      const toolsByRun = new Map<string, (ToolExecution & { deferred: number | null })[]>();
      const artifactsByRun = new Map<string, Artifact[]>();
      const extensionsByRun = new Map<string, ExtensionHandoff[]>();

      if (detailIds.length > 0) {
        const detailPlaceholders = detailIds.map(() => "?").join(", ");

        // Batch 2: activity events
        const activityRows = this.db.prepare(`SELECT run_id AS runId, seq,
          CASE WHEN kind = 'answer_finished' THEN 'model_finished' ELSE kind END AS kind,
          created_at AS createdAt, payload FROM events
          WHERE run_id IN (${detailPlaceholders})
            AND kind IN (${runActivityKinds(conversationPage)})
          ORDER BY seq`).all(...detailIds) as unknown as (ActivityEvent & { runId: string })[];
        for (const ev of activityRows) {
          const bucket = activitiesByRun.get(ev.runId);
          if (bucket) bucket.push(ev);
          else activitiesByRun.set(ev.runId, [ev]);
        }

        // Batch 3: cli_log counts
        const cliRows = this.db.prepare(
          `SELECT run_id AS runId, COUNT(*) AS count FROM events WHERE run_id IN (${detailPlaceholders}) AND kind = 'cli_log' GROUP BY run_id`,
        ).all(...detailIds) as unknown as { runId: string; count: number }[];
        for (const cr of cliRows) {
          cliLogCountsByRun.set(cr.runId, Number(cr.count ?? 0));
        }

        // Batch 4: tool_executions
        const toolRows = conversationPage ? [] : this.db.prepare(`WITH calls AS (
          SELECT run_id AS runId, id, name, label, status, error, input, output, rowid,
            name IN (?, ?) AND length(CAST(output AS BLOB)) > ? AS deferred
          FROM tool_executions WHERE run_id IN (${detailPlaceholders})
        )
        SELECT runId, id, name, label, status, error, input, deferred, CASE WHEN deferred THEN NULL ELSE output END AS output
        FROM calls ORDER BY rowid`).all(
          ...WEB_SEARCH_HISTORY_NAMES,
          INLINE_SEARCH_OUTPUT_BYTES,
          ...detailIds,
        ) as unknown as (ToolExecution & { runId: string; deferred: number | null })[];
        for (const tr of toolRows) {
          const bucket = toolsByRun.get(tr.runId);
          if (bucket) bucket.push(tr);
          else toolsByRun.set(tr.runId, [tr]);
        }

        // Batch 5: artifacts
        const artRows = this.db.prepare(
          `SELECT run_id AS runId, id, name, mime_type AS mimeType, size, created_at AS createdAt FROM artifacts WHERE run_id IN (${detailPlaceholders}) ORDER BY rowid`,
        ).all(...detailIds) as unknown as (ArtifactRecord & { runId: string })[];
        for (const ar of artRows) {
          const { runId: rId, ...artifact } = ar;
          const bucket = artifactsByRun.get(rId);
          if (bucket) bucket.push(artifact);
          else artifactsByRun.set(rId, [artifact]);
        }

        // Batch 6: extension handoffs (deduplicated per run, max 8)
        const extRows = this.db.prepare(
          `SELECT run_id AS runId, payload FROM events WHERE run_id IN (${detailPlaceholders}) AND kind = 'extension_handoff' ORDER BY seq`,
        ).all(...detailIds) as unknown as { runId: string; payload: string }[];
        const seenExtPayload = new Map<string, Set<string>>();
        for (const er of extRows) {
          let seen = seenExtPayload.get(er.runId);
          if (!seen) {
            seen = new Set<string>();
            seenExtPayload.set(er.runId, seen);
          }
          if (seen.size >= 8 || seen.has(er.payload)) continue;
          seen.add(er.payload);
          const bucket = extensionsByRun.get(er.runId);
          const parsed = unpack<ExtensionHandoff>(String(er.payload));
          if (bucket) bucket.push(parsed);
          else extensionsByRun.set(er.runId, [parsed]);
        }
      }

      for (const idx of uncachedIndices) {
        const rawRow = rows[idx]!;
        const {
          error, restartAfter, backgroundTaskId, taskId, topicId,
          channelId, agentId, runtimeKind, externalSessionId, workspacePath, parentRunId, ...run
        } = rawRow;
        const summary = {
          ...run, ...(backgroundTaskId ? { backgroundTaskId } : {}), ...(taskId ? { taskId } : {}), ...(error ? { error } : {}),
          ...(topicId ? { topicId } : {}),
          ...(channelId ? { channelId } : {}),
          ...(agentId ? { agentId } : {}),
          ...(runtimeKind ? { runtimeKind } : {}),
          ...(externalSessionId ? { externalSessionId } : {}),
          ...(workspacePath ? { workspacePath } : {}),
          ...(parentRunId ? { parentRunId } : {}),
          ...(restartAfter !== null ? { restartAfter } : {}),
        };
        const inputs = new Set<string>();
        const hideActivity = hideMovedReplies && Boolean(backgroundTaskId);
        const filtered = hasFilteredReply(run.status, error);
        let filteredReplyId: string | undefined;
        let hasReplyReference = false;
        const runMessages: ConversationMessage[] = [];
        for (const mRow of messagesByRun.get(run.id) ?? []) {
          if (hideActivity && mRow.role === "assistant") continue;
          if (mRow.replyTo) hasReplyReference = true;
          const message = this.presentMessage(mRow, filtered);
          if (filtered && mRow.role === "assistant" && !message.attachments.length) filteredReplyId = mRow.id;
          for (const artifact of message.attachments) inputs.add(artifact.id);
          runMessages.push(message);
        }
        let builtRun: Run;
        if (hideActivity) {
          builtRun = { ...summary, ...(conversationPage ? { traceCount: 0 } : {}), tools: [], artifacts: [] };
        } else {
          const {
            thinking: activity,
            toolTiming,
            runtimeProviderId,
            runtimeModel,
            reasoningEffort,
            usage,
          } = timeline(activitiesByRun.get(run.id) ?? []);
          const cliLogCount = cliLogCountsByRun.get(run.id) ?? 0;
          const tools = (toolsByRun.get(run.id) ?? [])
            .map(({ error: toolErr, label, input, output, deferred, ...tool }) => {
              const compactSubagent = isSubagentToolName(tool.name)
                ? compactSubagentProgressPayload(output)
                : null;
              const nextOutput = compactSubagent ? compactSubagent.compactJson : output;
              const nextDeferred = Boolean(deferred || compactSubagent?.deferred);
              return {
                ...tool,
                name: canonicalToolName(tool.name),
                ...toolTiming.get(tool.id),
                ...(label ? { label } : {}),
                ...(toolErr ? { error: toolErr } : {}),
                ...(input ? { input } : {}),
                ...(nextOutput ? { output: nextOutput } : {}),
                ...(nextDeferred ? { outputDeferred: true as const } : {}),
              };
            });
          const thinking = run.status === "running" ? activity
            : activity.filter(({ detail }) => detail?.trim() && detail !== error);
          const artifacts = (artifactsByRun.get(run.id) ?? []).filter(({ id }) => !inputs.has(id));
          const extensions = extensionsByRun.get(run.id) ?? [];
          const pagedMedia = pagedMediaToolsByRun?.get(run.id);
          builtRun = {
            ...summary,
            ...(filteredReplyId ? { filteredReplyId } : {}),
            ...(runtimeProviderId ? { runtimeProviderId } : {}),
            ...(runtimeModel ? { runtimeModel } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(usage ? { usage } : {}),
            ...(cliLogCount > 0 ? { cliLogCount } : {}),
            ...(traceSummaries ? { traceCount: traceSummaries.get(run.id)?.count ?? 0 } : {}),
            ...(thinking.length ? { thinking } : {}),
            tools,
            ...(pagedMedia?.length ? { mediaTools: pagedMedia } : {}),
            artifacts,
            ...(extensions.length ? { extensions } : {}),
          };
        }

        resolvedByIndex[idx] = { run: builtRun, messages: runMessages };

        if (rawRow.status !== "running" && !hasReplyReference) {
          const cacheKey = `${rawRow.id}|${hideFlag}|${pageVariant}`;
          const sig = `${rawRow.status}|${rawRow.updatedAt}|${rawRow.error ?? ""}|${rawRow.backgroundTaskId ?? ""}|${rawRow.taskId ?? ""}|${rawRow.topicId ?? ""}|${rawRow.restartAfter ?? ""}`;
          this.completedRunCache.set(cacheKey, { sig, run: builtRun, messages: runMessages });
          if (this.completedRunCache.size > 384) {
            const oldest = this.completedRunCache.keys().next().value;
            if (oldest !== undefined) this.completedRunCache.delete(oldest);
          }
        }
      }
    }

    const messages: ConversationMessage[] = [];
    const runs: Run[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      const entry = resolvedByIndex[i]!;
      runs[i] = entry.run;
      for (let j = 0; j < entry.messages.length; j += 1) {
        messages.push(entry.messages[j]!);
      }
    }
    return { messages, runs };
  }

  listPartnerChannelThreads(agentId: string, platform?: "desktop" | ConnectorPlatform) {
    const externalLinks = this.connectors.listChannelLinksForAgent(
      agentId,
      platform && platform !== "desktop" ? platform : undefined,
    );
    const linkByChannelId = new Map(externalLinks.map((l) => [l.channelId, l]));
    const rows = this.db.prepare(`
      SELECT c.id, c.title, c.kind, c.last_activity_at AS lastActivityAt,
             (SELECT COUNT(*) FROM runs r WHERE r.channel_id = c.id AND r.background_only = 0) AS turnCount
      FROM channels c
      WHERE c.archived = 0 AND (
        c.primary_agent_id = ?
        OR EXISTS (SELECT 1 FROM external_channel_links l WHERE l.channel_id = c.id AND l.agent_id = ?)
      )
      ORDER BY c.last_activity_at DESC
      LIMIT 60
    `).all(agentId, agentId) as Array<{
      id: string;
      title: string;
      kind: string;
      lastActivityAt: number;
      turnCount: number;
    }>;

    const results: Array<{
      channelId: string;
      title: string;
      platform: "desktop" | ConnectorPlatform;
      sourceKind: string;
      trustScope: string;
      endpointId?: string;
      externalChatId?: string;
      turnCount: number;
      lastActivityAt: number;
    }> = [];

    for (const row of rows) {
      const link = linkByChannelId.get(row.id);
      const itemPlatform = link ? link.platform : "desktop";
      if (platform && itemPlatform !== platform) continue;
      results.push({
        channelId: row.id,
        title: link?.externalTitle ?? row.title,
        platform: itemPlatform,
        sourceKind: link?.sourceKind ?? "desktop",
        trustScope: link?.trustScope ?? "owner",
        ...(link ? { endpointId: link.endpointId, externalChatId: link.externalChatId } : {}),
        turnCount: Number(row.turnCount ?? 0),
        lastActivityAt: Number(link?.lastMessageAt ?? row.lastActivityAt ?? 0),
      });
    }
    return results;
  }

  searchPartnerChannelHistory(params: {
    agentId: string;
    allowedChannelIds: string[];
    query?: string;
    since?: number;
    until?: number;
    limit?: number;
  }) {
    const channelIds = [...new Set(params.allowedChannelIds.filter(Boolean))];
    if (!channelIds.length) return [];
    const limit = Math.max(1, Math.min(30, params.limit ?? 12));
    const term = (params.query ?? "").trim().toLowerCase();
    const since = params.since ?? 0;
    const until = params.until ?? Number.MAX_SAFE_INTEGER;
    const placeholders = channelIds.map(() => "?").join(", ");

    const rows = this.db.prepare(`
      SELECT r.id AS runId, r.channel_id AS channelId, r.created_at AS createdAt,
             c.title AS channelTitle,
             u.id AS userMessageId, u.text AS request, u.attachments AS userAttachments,
             u.external_origin_json AS externalOriginJson,
             a.id AS replyMessageId, a.text AS reply, a.attachments AS replyAttachments,
             l.platform AS extPlatform, l.source_kind AS extSourceKind, l.external_title AS extTitle,
             l.external_chat_id AS extChatId
      FROM runs r
      JOIN channels c ON c.id = r.channel_id
      JOIN messages u ON u.id = r.user_id
      LEFT JOIN messages a ON a.id = r.assistant_id
      LEFT JOIN external_channel_links l ON l.channel_id = r.channel_id
      WHERE r.channel_id IN (${placeholders})
        AND r.agent_id = ?
        AND r.background_only = 0
        AND r.created_at >= ?
        AND r.created_at < ?
        AND history_safe(u.text)
        AND (a.text IS NULL OR history_safe(a.text))
        AND (? = '' OR instr(lower(u.text), ?) > 0 OR (a.text IS NOT NULL AND instr(lower(a.text), ?) > 0))
      ORDER BY r.created_at DESC
      LIMIT ?
    `).all(
      ...channelIds,
      params.agentId,
      since,
      until,
      term,
      term,
      term,
      limit,
    ) as Array<{
      runId: string;
      channelId: string;
      createdAt: number;
      channelTitle: string;
      userMessageId: string;
      request: string;
      userAttachments: string | null;
      externalOriginJson: string | null;
      replyMessageId: string | null;
      reply: string | null;
      replyAttachments: string | null;
      extPlatform: string | null;
      extSourceKind: string | null;
      extTitle: string | null;
      extChatId: string | null;
    }>;

    const toAttachmentRefs = (raw: string | null) => {
      if (!raw) return [];
      try {
        const list = unpack<Artifact[]>(raw);
        if (!Array.isArray(list)) return [];
        return list
          .filter((att): att is Artifact => Boolean(att && typeof att.id === "string"))
          .map((att) => ({
            artifactId: att.id,
            name: att.name,
            mimeType: att.mimeType,
            size: att.size,
          }));
      } catch {
        return [];
      }
    };

    const parseOrigin = (raw: string | null): Partial<MessageExternalOrigin> => {
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Partial<MessageExternalOrigin>)
          : {};
      } catch {
        return {};
      }
    };

    return rows.map((row) => {
      const attachments = toAttachmentRefs(row.userAttachments);
      const replyAttachments = toAttachmentRefs(row.replyAttachments);
      const origin = parseOrigin(row.externalOriginJson);
      const externalChatId = origin.externalChatId?.trim() || row.extChatId?.trim() || undefined;
      return {
        runId: row.runId,
        channelId: row.channelId,
        channelTitle: row.extTitle || row.channelTitle,
        platform: (row.extPlatform || "desktop") as "desktop" | "feishu" | "dingtalk" | "wechat" | "wecom" | "webhook" | `ext:${string}`,
        sourceKind: row.extSourceKind || "desktop",
        ...(externalChatId ? { externalChatId } : {}),
        ...(origin.senderName?.trim() ? { senderName: origin.senderName.trim() } : {}),
        ...(origin.senderId?.trim() ? { senderId: origin.senderId.trim() } : {}),
        ...(origin.externalMessageId?.trim() ? { externalMessageId: origin.externalMessageId.trim() } : {}),
        ...(origin.externalThreadId?.trim() ? { externalThreadId: origin.externalThreadId.trim() } : {}),
        ...(origin.rootMessageId?.trim() ? { rootMessageId: origin.rootMessageId.trim() } : {}),
        ...(origin.parentMessageId?.trim() ? { parentMessageId: origin.parentMessageId.trim() } : {}),
        createdAt: Number(row.createdAt),
        userMessageId: row.userMessageId,
        request: boundText(row.request, 420),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(row.replyMessageId ? { replyMessageId: row.replyMessageId } : {}),
        ...(row.reply ? { reply: boundText(row.reply, 520) } : {}),
        ...(replyAttachments.length > 0 ? { replyAttachments } : {}),
        citationLink: `keyline://message/${row.userMessageId}`,
      };
    });
  }

  searchObservedChannelEvents(params: {
    allowedChannelIds: string[];
    query?: string;
    since?: number;
    until?: number;
    limit?: number;
  }) {
    const channelIds = [...new Set(params.allowedChannelIds.filter(Boolean))];
    if (!channelIds.length) return [];
    const limit = Math.max(1, Math.min(30, params.limit ?? 12));
    const term = (params.query ?? "").trim().toLowerCase();
    const since = params.since ?? 0;
    const until = params.until ?? Number.MAX_SAFE_INTEGER;
    const placeholders = channelIds.map(() => "?").join(", ");

    const rows = this.db.prepare(`
      SELECT e.id AS eventId, l.channel_id AS channelId,
             COALESCE(l.external_title, c.title, l.channel_id) AS channelTitle,
             l.platform AS platform, l.external_chat_id AS externalChatId, e.source_kind AS sourceKind,
             COALESCE(e.sender_name, a.display_name) AS senderName,
             a.external_open_id AS actorOpenId,
             e.text AS text,
             e.payload_json AS payloadJson, e.created_at AS createdAt
      FROM external_events e
      JOIN external_channel_links l ON l.id = e.channel_link_id
      LEFT JOIN channels c ON c.id = l.channel_id
      LEFT JOIN external_actor_aliases a ON a.id = e.actor_alias_id
      WHERE l.channel_id IN (${placeholders})
        AND e.handled_at IS NULL
        AND e.created_at >= ?
        AND e.created_at < ?
        AND history_safe(e.text)
        AND (? = '' OR instr(lower(e.text), ?) > 0 OR (COALESCE(e.sender_name, a.display_name) IS NOT NULL AND instr(lower(COALESCE(e.sender_name, a.display_name)), ?) > 0))
      ORDER BY e.created_at DESC
      LIMIT ?
    `).all(
      ...channelIds,
      since,
      until,
      term,
      term,
      term,
      limit,
    ) as Array<{
      eventId: string;
      channelId: string;
      channelTitle: string;
      platform: string;
      externalChatId: string | null;
      sourceKind: string;
      senderName: string | null;
      actorOpenId: string | null;
      text: string;
      payloadJson: string;
      createdAt: number;
    }>;

    return rows.map((row) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.payloadJson || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }
      const attachmentCount = Array.isArray(payload.attachments) ? payload.attachments.length : 0;
      const externalMessageId = typeof payload.externalMessageId === "string" && payload.externalMessageId.trim()
        ? payload.externalMessageId.trim()
        : undefined;
      const externalThreadId = typeof payload.externalThreadId === "string" && payload.externalThreadId.trim()
        ? payload.externalThreadId.trim()
        : undefined;
      const rootMessageId = typeof payload.rootMessageId === "string" && payload.rootMessageId.trim()
        ? payload.rootMessageId.trim()
        : undefined;
      const parentMessageId = typeof payload.parentMessageId === "string" && payload.parentMessageId.trim()
        ? payload.parentMessageId.trim()
        : undefined;
      const senderId = (typeof payload.senderOpenId === "string" && payload.senderOpenId.trim()
        ? payload.senderOpenId.trim()
        : undefined) ?? (row.actorOpenId?.trim() || undefined);
      return {
        eventId: row.eventId,
        channelId: row.channelId,
        channelTitle: row.channelTitle,
        platform: row.platform as ConnectorPlatform,
        sourceKind: row.sourceKind,
        ...(row.externalChatId?.trim() ? { externalChatId: row.externalChatId.trim() } : {}),
        ...(row.senderName ? { senderName: row.senderName } : {}),
        ...(senderId ? { senderId } : {}),
        text: boundText(row.text, 420),
        createdAt: Number(row.createdAt),
        ...(externalMessageId ? { externalMessageId } : {}),
        ...(externalThreadId ? { externalThreadId } : {}),
        ...(rootMessageId ? { rootMessageId } : {}),
        ...(parentMessageId ? { parentMessageId } : {}),
        ...(attachmentCount > 0 ? { hasAttachments: true, attachmentCount } : {}),
      };
    });
  }

  syncProjectWikiFts(project: TaskProject): void {
    this.fts.removeByPrefix("wiki", `${project.id}::`);
    const orgWorkspaceDir = this.orgWorkspaceRoot(project.orgId);
    const entries = collectProjectWikiIndexEntries(orgWorkspaceDir, project);
    for (const entry of entries) {
      this.fts.upsert({
        kind: "wiki",
        entityId: entry.entityId,
        orgId: project.orgId,
        title: `${entry.title} ${entry.relativePath}`,
        body: entry.body,
        updatedAt: entry.updatedAt,
      });
    }
  }

  removeProjectWikiFts(projectId: string): void {
    this.fts.removeByPrefix("wiki", `${projectId}::`);
  }

  workspaceFulltextSearch(rawQuery: string, orgId?: string, limit = 10) {
    const query = rawQuery.trim();
    if (query.length < 2) {
      return { messages: [], memories: [], documents: [], tasks: [], wiki: [] as FulltextWikiHit[] };
    }
    this.fts.backfillIfEmpty();
    const cap = Math.max(1, Math.min(20, Math.floor(limit)));
    const escaped = query.replace(/[\\%_]/g, "\\$&");
    const likePattern = `%${escaped}%`;
    const lowerQ = query.toLowerCase();
    const buildExcerpt = (full: string): string => {
      const flat = full.replace(/\s+/g, " ").trim();
      const idx = flat.toLowerCase().indexOf(lowerQ);
      if (idx < 0) return boundText(flat, 110);
      const start = Math.max(0, idx - 26);
      const end = Math.min(flat.length, idx + query.length + 72);
      return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
    };

    // 1. Messages: hybrid FTS5 BM25 + LIKE fallback
    const ftsMsgIds = this.fts.search({ query, kind: "message", orgId, limit: cap }).map((h) => h.entityId);
    const msgSql = orgId
      ? `SELECT m.id AS messageId, m.run_id AS runId, m.channel_id AS channelId,
                COALESCE(m.sender_agent_id, r.agent_id) AS agentId,
                m.role AS role, m.text AS text, m.created_at AS createdAt,
                COALESCE(c.title, '') AS channelTitle
         FROM messages m
         JOIN runs r ON r.id = m.run_id
         LEFT JOIN channels c ON c.id = m.channel_id
         WHERE (c.org_id = ? OR c.org_id IS NULL)
           AND r.background_task_id IS NULL
           AND m.text LIKE ? ESCAPE '\\'
         ORDER BY m.created_at DESC
         LIMIT ?`
      : `SELECT m.id AS messageId, m.run_id AS runId, m.channel_id AS channelId,
                COALESCE(m.sender_agent_id, r.agent_id) AS agentId,
                m.role AS role, m.text AS text, m.created_at AS createdAt,
                COALESCE(c.title, '') AS channelTitle
         FROM messages m
         JOIN runs r ON r.id = m.run_id
         LEFT JOIN channels c ON c.id = m.channel_id
         WHERE r.background_task_id IS NULL
           AND m.text LIKE ? ESCAPE '\\'
         ORDER BY m.created_at DESC
         LIMIT ?`;

    type MsgHitRow = {
      messageId: string;
      runId: string;
      channelId: string | null;
      agentId: string | null;
      role: string;
      text: string;
      createdAt: number;
      channelTitle: string;
    };
    const msgMap = new Map<string, MsgHitRow>();
    if (ftsMsgIds.length > 0) {
      const placeholders = ftsMsgIds.map(() => "?").join(", ");
      const ftsRows = this.db.prepare(`
        SELECT m.id AS messageId, m.run_id AS runId, m.channel_id AS channelId,
               COALESCE(m.sender_agent_id, r.agent_id) AS agentId,
               m.role AS role, m.text AS text, m.created_at AS createdAt,
               COALESCE(c.title, '') AS channelTitle
        FROM messages m
        JOIN runs r ON r.id = m.run_id
        LEFT JOIN channels c ON c.id = m.channel_id
        WHERE m.id IN (${placeholders}) AND r.background_task_id IS NULL
      `).all(...ftsMsgIds) as MsgHitRow[];
      const byId = new Map(ftsRows.map((r) => [r.messageId, r]));
      for (const id of ftsMsgIds) {
        const hit = byId.get(id);
        if (hit) msgMap.set(hit.messageId, hit);
      }
    }
    const likeMsgs = (orgId
      ? this.db.prepare(msgSql).all(orgId, likePattern, cap)
      : this.db.prepare(msgSql).all(likePattern, cap)) as MsgHitRow[];
    for (const row of likeMsgs) {
      if (!msgMap.has(row.messageId)) msgMap.set(row.messageId, row);
    }

    // LIKE is also used when FTS is unavailable. Keep hidden suggestion metadata
    // out of excerpts and discard matches found only in the private card.
    const visibleMessages = [...msgMap.values()].filter(row => {
      if (row.role !== "assistant") return true;
      const text = stripProactiveHints(row.text);
      if (text === row.text) return true;
      row.text = text;
      return !!text && (ftsMsgIds.includes(row.messageId) || text.toLowerCase().includes(lowerQ));
    });
    const messages = visibleMessages.slice(0, cap).map((row) => ({
      messageId: row.messageId,
      runId: row.runId,
      channelId: row.channelId ?? DEFAULT_CHANNEL_ID,
      ...(row.agentId ? { agentId: row.agentId } : {}),
      channelTitle: row.channelTitle,
      role: row.role,
      snippet: buildExcerpt(row.text),
      createdAt: Number(row.createdAt),
    }));

    // 2. Memories (hybrid token + substring match)
    const queryTerms = lowerQ.split(/\s+/).filter((t) => t.length >= 2);
    const memories = this.listMemory()
      .map((mem) => {
        const hay = `${mem.key} ${mem.value} ${mem.scope}`.toLowerCase();
        let score = hay.includes(lowerQ) ? 4 : 0;
        for (const t of queryTerms) {
          if (hay.includes(t)) score += 1;
        }
        return { mem, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.mem.updatedAt - a.mem.updatedAt)
      .slice(0, cap)
      .map(({ mem }) => ({
        scope: mem.scope,
        key: mem.key,
        value: boundText(mem.value, 140),
        updatedAt: mem.updatedAt,
      }));

    // 3. Documents (FTS5 + LIKE)
    const ftsDocHits = this.fts.search({ query, kind: "document", orgId, limit: cap });
    const docIds = new Set<string>(ftsDocHits.map((h) => h.entityId));
    const allDocs = this.workspace.listDocuments({ ...(orgId ? { orgId } : {}), limit: 120 });
    const docById = new Map(allDocs.map((d) => [d.id, d]));
    const orderedDocs = [];
    for (const id of docIds) {
      const d = docById.get(id);
      if (d) orderedDocs.push(d);
    }
    for (const d of allDocs) {
      if (docIds.has(d.id)) continue;
      if (`${d.title} ${d.docKey} ${d.content}`.toLowerCase().includes(lowerQ)) {
        orderedDocs.push(d);
      }
    }
    const documents = orderedDocs.slice(0, cap).map((d) => ({
      documentId: d.id,
      title: d.title,
      docKey: d.docKey,
      kind: d.kind,
      ...(d.rootTaskId ? { rootTaskId: d.rootTaskId } : {}),
      snippet: buildExcerpt(d.content),
      updatedAt: d.updatedAt,
    }));

    // 4. Tasks / Matters (FTS5 + LIKE)
    const ftsTaskHits = this.fts.search({ query, kind: "task", orgId, limit: cap });
    const taskIds = new Set<string>(ftsTaskHits.map((h) => h.entityId));
    const allMatters = this.listMatters({ ...(orgId ? { orgId } : {}), limit: 120 });
    const matterById = new Map(allMatters.map((m) => [m.task.id, m]));
    const orderedMatters = [];
    for (const id of taskIds) {
      const m = matterById.get(id);
      if (m) orderedMatters.push(m);
    }
    for (const m of allMatters) {
      if (taskIds.has(m.task.id)) continue;
      const hay = `${m.task.title} ${m.task.text} ${m.bossSummary}`.toLowerCase();
      if (hay.includes(lowerQ)) orderedMatters.push(m);
    }
    const tasks = orderedMatters.slice(0, cap).map((m) => ({
      taskId: m.task.id,
      title: m.task.title,
      snippet: buildExcerpt(m.bossSummary || m.task.text),
      disposition: m.disposition ?? "in_progress",
      updatedAt: m.lastDeliveredAt ?? m.task.updatedAt,
    }));

    // 5. Project Wiki (FTS5 + live disk fallback for externally edited files)
    const activeOrgProjects = this.workspace.listProjects(false, orgId);
    const projectsById = new Map(activeOrgProjects.map((p) => [p.id, p]));
    const wikiMap = new Map<string, FulltextWikiHit>();
    const ftsWikiHits = this.fts.search({ query, kind: "wiki", orgId, limit: cap });
    for (const h of ftsWikiHits) {
      const sepIdx = h.entityId.indexOf("::");
      if (sepIdx <= 0) continue;
      const pid = h.entityId.slice(0, sepIdx);
      const relPath = h.entityId.slice(sepIdx + 2);
      const proj = projectsById.get(pid);
      if (!proj) continue;
      const displayTitle = h.title.endsWith(` ${relPath}`)
        ? h.title.slice(0, h.title.length - relPath.length - 1).trim() || relPath
        : h.title;
      wikiMap.set(h.entityId, {
        projectId: proj.id,
        projectName: proj.name,
        projectColor: proj.color,
        rootKey: "wiki",
        relativePath: relPath,
        title: displayTitle,
        snippet: buildExcerpt(h.body),
        updatedAt: h.updatedAt,
      });
    }
    // Group by orgWorkspaceDir so multi-org fallback works accurately
    const projectsByRoot = new Map<string, TaskProject[]>();
    for (const proj of activeOrgProjects) {
      const rootDir = this.orgWorkspaceRoot(proj.orgId);
      const bucket = projectsByRoot.get(rootDir) ?? [];
      bucket.push(proj);
      projectsByRoot.set(rootDir, bucket);
    }
    for (const [rootDir, bucket] of projectsByRoot) {
      const directHits = searchProjectWikiDirect({
        orgWorkspaceDir: rootDir,
        projects: bucket,
        query,
        limit: cap,
      });
      for (const hit of directHits) {
        const key = `${hit.projectId}::${hit.relativePath}`;
        if (!wikiMap.has(key)) {
          wikiMap.set(key, hit);
        }
      }
    }
    const wiki = [...wikiMap.values()].slice(0, cap);

    return { messages, memories, documents, tasks, wiki };
  }

  listRecentRunDiagnostics(limit = 50): {
    id: string;
    status: string;
    error?: string;
    createdAt: number;
    updatedAt: number;
  }[] {
    const cap = Math.max(1, Math.min(200, Math.round(limit)));
    const rows = this.db.prepare(
      "SELECT id, status, error, created_at AS createdAt, updated_at AS updatedAt FROM runs ORDER BY updated_at DESC LIMIT ?",
    ).all(cap) as { id: string; status: string; error: string | null; createdAt: number; updatedAt: number }[];
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      ...(r.error ? { error: r.error } : {}),
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
    }));
  }

  /**
   * Exports B-tier conversation & matter thread shards deterministically (sorted by createdAt/id)
   * so unchanged threads produce identical SHA-256 hashes and are skipped during incremental upload.
   */
  exportSyncThreadShards(): SyncThreadShardV3[] {
    const allTasks = this.db.prepare(`
      SELECT
        id, request_id, title, text, attachments, status, run_id, source_run_id,
        schedule_id, scheduled_at, error, finished_at, created_at, updated_at,
        mode, source_message_id, channel_id, assignee_agent_id,
        reviewer_runtime_provider_id, reviewer_model, parent_task_id, workspace_mode, review_round, max_review_rounds,
        priority, task_kind, matter_role, source_matter_id, root_task_id,
        matter_phase, progress_done, progress_total, boss_summary, org_id, project_id,
        execution_safety_mode, reasoning_effort, disposition, last_delivered_at, last_viewed_at, closed_at,
        waiting_meta_json, handoff_brief_json, working_ledger_json, execution_plan_json, title_source
      FROM background_tasks
      ORDER BY created_at ASC, id ASC
    `).all() as unknown as SyncThreadTaskRow[];

    const allRuns = this.db.prepare(`
      SELECT
        id, request_id, user_id, assistant_id, status, error, created_at, updated_at,
        reinject, background_task_id, background_only, foreground_task_id, topic_id,
        channel_id, agent_id, runtime_kind, parent_run_id
      FROM runs
      ORDER BY created_at ASC, id ASC
    `).all() as unknown as SyncThreadRunRow[];

    const allMessages = this.db.prepare(`
      SELECT
        id, run_id, role, text, attachments, created_at, reply_to,
        channel_id, sender_type, sender_agent_id, mentions_json, external_origin_json
      FROM messages
      ORDER BY created_at ASC, id ASC
    `).all() as unknown as SyncThreadMessageRow[];

    const allDocs = this.db.prepare(`
      SELECT
        id, scope_key, channel_id, root_task_id, doc_key, title, kind, format,
        content, status, author_type, author_agent_id, source_run_id,
        current_revision, created_at, updated_at
      FROM matter_documents
      ORDER BY created_at ASC, id ASC
    `).all() as unknown as SyncThreadDocumentRow[];

    const allRevisions = this.db.prepare(`
      SELECT
        id, document_id, revision, content, summary, author_type, author_agent_id, created_at
      FROM matter_document_revisions
      ORDER BY document_id ASC, revision ASC
    `).all() as unknown as SyncThreadDocumentRevisionRow[];

    const sanitizeAttachments = (raw: string): string => {
      if (!raw || raw === "[]") return "[]";
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return "[]";
        return JSON.stringify(parsed.map((item) => {
          if (!item || typeof item !== "object") return item;
          const rec = item as Record<string, unknown>;
          const { base64: _b64, data: _data, ...meta } = rec;
          return meta;
        }));
      } catch {
        return "[]";
      }
    };

    const messagesByRun = new Map<string, SyncThreadMessageRow[]>();
    for (const msg of allMessages) {
      const sanitized: SyncThreadMessageRow = {
        ...msg,
        attachments: sanitizeAttachments(msg.attachments),
      };
      const bucket = messagesByRun.get(msg.run_id) ?? [];
      bucket.push(sanitized);
      messagesByRun.set(msg.run_id, bucket);
    }

    const revisionsByDoc = new Map<string, SyncThreadDocumentRevisionRow[]>();
    for (const rev of allRevisions) {
      const bucket = revisionsByDoc.get(rev.document_id) ?? [];
      bucket.push(rev);
      revisionsByDoc.set(rev.document_id, bucket);
    }

    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const resolveRootId = (task: SyncThreadTaskRow): string => {
      if (task.root_task_id && taskById.has(task.root_task_id)) return task.root_task_id;
      let cur = task;
      const seen = new Set<string>();
      while (cur.parent_task_id && taskById.has(cur.parent_task_id) && !seen.has(cur.id)) {
        seen.add(cur.id);
        cur = taskById.get(cur.parent_task_id)!;
      }
      return cur.id;
    };

    const taskGroups = new Map<string, SyncThreadTaskRow[]>();
    for (const task of allTasks) {
      const rootId = resolveRootId(task);
      const bucket = taskGroups.get(rootId) ?? [];
      bucket.push({ ...task, attachments: sanitizeAttachments(task.attachments) });
      taskGroups.set(rootId, bucket);
    }

    const runToRootTask = new Map<string, string>();
    for (const [rootId, tasks] of taskGroups) {
      for (const t of tasks) {
        if (t.run_id) runToRootTask.set(t.run_id, rootId);
        if (t.source_run_id) runToRootTask.set(t.source_run_id, rootId);
      }
    }
    for (const run of allRuns) {
      const linkedTaskId = run.background_task_id ?? run.topic_id ?? run.foreground_task_id;
      if (linkedTaskId && taskById.has(linkedTaskId)) {
        runToRootTask.set(run.id, resolveRootId(taskById.get(linkedTaskId)!));
      }
    }

    const shards: SyncThreadShardV3[] = [];
    const claimedRunIds = new Set<string>();
    const claimedDocIds = new Set<string>();

    for (const [rootId, tasks] of taskGroups) {
      const runs = allRuns.filter((r) => runToRootTask.get(r.id) === rootId);
      const messages: SyncThreadMessageRow[] = [];
      for (const r of runs) {
        claimedRunIds.add(r.id);
        const rMsgs = messagesByRun.get(r.id);
        if (rMsgs) messages.push(...rMsgs);
      }
      const documents = allDocs.filter((d) => d.root_task_id === rootId);
      const documentRevisions: SyncThreadDocumentRevisionRow[] = [];
      for (const doc of documents) {
        claimedDocIds.add(doc.id);
        const revs = revisionsByDoc.get(doc.id);
        if (revs) documentRevisions.push(...revs);
      }
      const updatedAt = Math.max(
        0,
        ...tasks.map((t) => Number(t.updated_at) || 0),
        ...runs.map((r) => Number(r.updated_at) || 0),
        ...documents.map((d) => Number(d.updated_at) || 0),
      );
      shards.push({
        schemaVersion: 3,
        minReaderVersion: 3,
        threadId: `task_${rootId}`,
        kind: "matter",
        updatedAt,
        tasks,
        runs,
        messages,
        documents,
        documentRevisions,
      });
    }

    // Group remaining standalone direct-chat runs & channel-scoped documents by channel
    const directByChannel = new Map<string, {
      runs: SyncThreadRunRow[];
      messages: SyncThreadMessageRow[];
      documents: SyncThreadDocumentRow[];
      documentRevisions: SyncThreadDocumentRevisionRow[];
    }>();

    for (const r of allRuns) {
      if (claimedRunIds.has(r.id)) continue;
      const ch = r.channel_id || "default";
      const bucket = directByChannel.get(ch) ?? { runs: [], messages: [], documents: [], documentRevisions: [] };
      bucket.runs.push(r);
      const rMsgs = messagesByRun.get(r.id);
      if (rMsgs) bucket.messages.push(...rMsgs);
      directByChannel.set(ch, bucket);
    }

    for (const doc of allDocs) {
      if (claimedDocIds.has(doc.id)) continue;
      const ch = doc.channel_id || "default";
      const bucket = directByChannel.get(ch) ?? { runs: [], messages: [], documents: [], documentRevisions: [] };
      bucket.documents.push(doc);
      const revs = revisionsByDoc.get(doc.id);
      if (revs) bucket.documentRevisions.push(...revs);
      directByChannel.set(ch, bucket);
    }

    for (const [ch, bucket] of [...directByChannel.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const updatedAt = Math.max(
        0,
        ...bucket.runs.map((r) => Number(r.updated_at) || 0),
        ...bucket.documents.map((d) => Number(d.updated_at) || 0),
      );
      const safeChannelKey = ch.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "default";
      shards.push({
        schemaVersion: 3,
        minReaderVersion: 3,
        threadId: `direct_${safeChannelKey}`,
        kind: "direct",
        updatedAt,
        tasks: [],
        runs: bucket.runs,
        messages: bucket.messages,
        documents: bucket.documents,
        documentRevisions: bucket.documentRevisions,
      });
    }

    return shards.sort((a, b) => a.threadId.localeCompare(b.threadId));
  }

  /**
   * Idempotently merges a B-tier conversation/matter thread shard from a remote device.
   * Never drops local messages; preserves conflict copies if both devices diverged on the same document.
   */
  importSyncThreadShard(
    shard: SyncThreadShardV3,
    opts?: {
      sourceDeviceId?: string;
      sourceDeviceName?: string;
      idMaps?: {
        orgs?: Map<string, string>;
        projects?: Map<string, string>;
        agents?: Map<string, string>;
      };
    },
  ): SyncThreadImportResult {
    const result: SyncThreadImportResult = {
      importedTasks: 0,
      updatedTasks: 0,
      importedRuns: 0,
      importedMessages: 0,
      importedDocuments: 0,
      updatedDocuments: 0,
      conflictDocuments: 0,
    };
    const sourceDeviceName = opts?.sourceDeviceName?.trim() || "其他设备";
    const deviceTag = (opts?.sourceDeviceId?.trim() || "peer").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "peer";

    const existingChannels = new Set(
      (this.db.prepare("SELECT id FROM channels").all() as { id: string }[]).map((r) => r.id),
    );
    const existingAgents = new Set(
      (this.db.prepare("SELECT id FROM agents").all() as { id: string }[]).map((r) => r.id),
    );
    const existingOrgs = new Set(
      (this.db.prepare("SELECT id FROM organizations").all() as { id: string }[]).map((r) => r.id),
    );
    const existingProjects = new Set(
      (this.db.prepare("SELECT id FROM task_projects").all() as { id: string }[]).map((r) => r.id),
    );

    const resolveAgent = (raw?: string | null): string | null => {
      if (!raw) return null;
      const mapped = opts?.idMaps?.agents?.get(raw) ?? raw;
      return existingAgents.has(mapped) ? mapped : null;
    };
    const resolveOrg = (raw?: string | null): string | null => {
      if (!raw) return null;
      const mapped = opts?.idMaps?.orgs?.get(raw) ?? raw;
      return existingOrgs.has(mapped) ? mapped : null;
    };
    const resolveProject = (raw?: string | null): string | null => {
      if (!raw) return null;
      const mapped = opts?.idMaps?.projects?.get(raw) ?? raw;
      return existingProjects.has(mapped) ? mapped : null;
    };
    const resolveChannel = (raw?: string | null): string | null => {
      if (!raw) return null;
      return existingChannels.has(raw) ? raw : null;
    };

    const normalizeRemoteRunStatus = (status: string): string => {
      if (status === "running" || status === "queued") return "interrupted";
      if (status === "completed" || status === "stopped" || status === "failed" || status === "interrupted") return status;
      return "completed";
    };
    const normalizeRemoteTaskStatus = (status: string): string => {
      if (status === "running" || status === "queued") return "stopped";
      if (status === "completed" || status === "stopped" || status === "failed" || status === "interrupted") return status;
      return "completed";
    };

    this.transaction(() => {
      // 1. Runs (pass 1: insert without topic_id / parent_run_id FK cycles)
      const existingRunStmt = this.db.prepare("SELECT id, status, updated_at FROM runs WHERE id = ?");
      const existingReqRunStmt = this.db.prepare("SELECT id FROM runs WHERE request_id = ?");
      const insertRunStmt = this.db.prepare(`
        INSERT OR IGNORE INTO runs (
          id, request_id, user_id, assistant_id, status, error, created_at, updated_at,
          reinject, background_task_id, background_only, foreground_task_id, topic_id,
          channel_id, agent_id, runtime_kind, external_session_id, workspace_path, parent_run_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL)
      `);
      const updateRunStmt = this.db.prepare(`
        UPDATE runs SET status = ?, error = ?, updated_at = ? WHERE id = ?
      `);

      for (const r of shard.runs ?? []) {
        if (!r?.id || !r.request_id) continue;
        const existing = existingRunStmt.get(r.id) as { id: string; status: string; updated_at: number } | undefined;
        const safeStatus = normalizeRemoteRunStatus(r.status);
        if (!existing) {
          const conflictReq = existingReqRunStmt.get(r.request_id) as { id: string } | undefined;
          if (conflictReq) continue;
          const info = insertRunStmt.run(
            r.id,
            r.request_id,
            r.user_id,
            r.assistant_id,
            safeStatus,
            r.error ?? null,
            Number(r.created_at) || Date.now(),
            Number(r.updated_at) || Date.now(),
            Number(r.reinject ?? 1) ? 1 : 0,
            r.background_task_id ?? null,
            Number(r.background_only ?? 0) ? 1 : 0,
            r.foreground_task_id ?? null,
            resolveChannel(r.channel_id),
            resolveAgent(r.agent_id),
            r.runtime_kind ?? null,
          );
          if (Number(info.changes) > 0) result.importedRuns += 1;
        } else if (existing.status !== "running" && Number(r.updated_at) > Number(existing.updated_at)) {
          updateRunStmt.run(safeStatus, r.error ?? null, Number(r.updated_at), r.id);
        }
      }

      const runExistsStmt = this.db.prepare("SELECT 1 FROM runs WHERE id = ?");
      const hasRun = (id?: string | null): string | null => (id && runExistsStmt.get(id) ? id : null);

      // 2. Background Tasks / Matters
      const existingTaskStmt = this.db.prepare("SELECT id, status, updated_at FROM background_tasks WHERE id = ?");
      const existingReqTaskStmt = this.db.prepare("SELECT id FROM background_tasks WHERE request_id = ?");
      const insertTaskStmt = this.db.prepare(`
        INSERT OR IGNORE INTO background_tasks (
          id, request_id, title, text, attachments, status, run_id, source_run_id,
          schedule_id, scheduled_at, error, finished_at, created_at, updated_at,
          mode, source_message_id, channel_id, assignee_agent_id,
          reviewer_runtime_provider_id, reviewer_model, parent_task_id, workspace_mode, workspace_path,
          review_round, max_review_rounds, priority, task_kind, matter_role, source_matter_id, root_task_id,
          matter_phase, progress_done,
          progress_total, boss_summary, org_id, project_id, execution_safety_mode, reasoning_effort,
          disposition, last_delivered_at, last_viewed_at, closed_at,
          waiting_meta_json, handoff_brief_json, working_ledger_json, execution_plan_json, title_source
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `);
      const updateTaskStmt = this.db.prepare(`
        UPDATE background_tasks SET
          title = ?, text = ?, status = ?, run_id = COALESCE(?, run_id),
          error = ?, finished_at = ?, updated_at = ?, matter_phase = ?,
          progress_done = ?, progress_total = ?, boss_summary = ?,
          org_id = COALESCE(?, org_id), project_id = COALESCE(?, project_id),
          disposition = ?, last_delivered_at = ?, closed_at = ?,
          waiting_meta_json = ?, handoff_brief_json = ?, working_ledger_json = ?, execution_plan_json = ?,
          title_source = COALESCE(?, title_source),
          matter_role = COALESCE(?, matter_role),
          source_matter_id = COALESCE(?, source_matter_id)
        WHERE id = ?
      `);

      for (const t of shard.tasks ?? []) {
        if (!t?.id || !t.request_id) continue;
        const existing = existingTaskStmt.get(t.id) as { id: string; status: string; updated_at: number } | undefined;
        const safeStatus = normalizeRemoteTaskStatus(t.status);
        const mappedRunId = hasRun(t.run_id);
        const mappedSourceRunId = hasRun(t.source_run_id);
        if (!existing) {
          const conflictReq = existingReqTaskStmt.get(t.request_id) as { id: string } | undefined;
          if (conflictReq) continue;
          const info = insertTaskStmt.run(
            t.id,
            t.request_id,
            t.title ?? "",
            t.text ?? "",
            t.attachments ?? "[]",
            safeStatus,
            mappedRunId,
            mappedSourceRunId,
            t.schedule_id ?? null,
            t.scheduled_at ?? null,
            t.error ?? null,
            t.finished_at ?? null,
            Number(t.created_at) || Date.now(),
            Number(t.updated_at) || Date.now(),
            t.mode ?? null,
            t.source_message_id ?? null,
            resolveChannel(t.channel_id),
            resolveAgent(t.assignee_agent_id ?? t.owner_agent_id),
            t.reviewer_runtime_provider_id ?? null,
            t.reviewer_model ?? null,
            t.parent_task_id ?? null,
            t.workspace_mode ?? "isolated_dir",
            Number(t.review_round ?? 0) || 0,
            Number(t.max_review_rounds ?? 3) || 3,
            Number(t.priority ?? 0) || 0,
            t.task_kind ?? "matter",
            t.matter_role === "global_lobby" ? "global_lobby" : "standard",
            t.source_matter_id ?? null,
            t.root_task_id ?? null,
            t.matter_phase === "planning" || t.matter_phase === "triaged" ? "running" : (t.matter_phase ?? null),
            Number(t.progress_done ?? 0) || 0,
            Number(t.progress_total ?? 0) || 0,
            t.boss_summary ?? null,
            resolveOrg(t.org_id),
            resolveProject(t.project_id),
            t.execution_safety_mode ?? null,
            t.reasoning_effort ?? null,
            t.disposition ?? null,
            t.last_delivered_at ?? null,
            t.last_viewed_at ?? null,
            t.closed_at ?? null,
            t.waiting_meta_json ?? null,
            t.handoff_brief_json ?? null,
            t.working_ledger_json ?? null,
            t.execution_plan_json ?? null,
            t.title_source ?? null,
          );
          if (Number(info.changes) > 0) result.importedTasks += 1;
        } else if (
          existing.status !== "running"
          && existing.status !== "queued"
          && Number(t.updated_at) > Number(existing.updated_at)
        ) {
          updateTaskStmt.run(
            t.title ?? "",
            t.text ?? "",
            safeStatus,
            mappedRunId,
            t.error ?? null,
            t.finished_at ?? null,
            Number(t.updated_at),
            t.matter_phase === "planning" || t.matter_phase === "triaged" ? "running" : (t.matter_phase ?? null),
            Number(t.progress_done ?? 0) || 0,
            Number(t.progress_total ?? 0) || 0,
            t.boss_summary ?? null,
            resolveOrg(t.org_id),
            resolveProject(t.project_id),
            t.disposition ?? null,
            t.last_delivered_at ?? null,
            t.closed_at ?? null,
            t.waiting_meta_json ?? null,
            t.handoff_brief_json ?? null,
            t.working_ledger_json ?? null,
            t.execution_plan_json ?? null,
            t.title_source ?? null,
            t.matter_role === "global_lobby" ? "global_lobby" : null,
            t.source_matter_id ?? null,
            t.id,
          );
          result.updatedTasks += 1;
        }
      }

      // 3. Runs (pass 2: link topic_id and parent_run_id safely now that tasks & runs exist)
      const taskExistsStmt = this.db.prepare("SELECT 1 FROM background_tasks WHERE id = ?");
      const linkRunStmt = this.db.prepare("UPDATE runs SET topic_id = COALESCE(topic_id, ?), parent_run_id = COALESCE(parent_run_id, ?) WHERE id = ?");
      for (const r of shard.runs ?? []) {
        if (!r?.id || (!r.topic_id && !r.parent_run_id)) continue;
        const validTopic = r.topic_id && taskExistsStmt.get(r.topic_id) ? r.topic_id : null;
        const validParent = hasRun(r.parent_run_id);
        if (validTopic || validParent) {
          linkRunStmt.run(validTopic, validParent, r.id);
        }
      }

      // 4. Messages (append-only by UUID)
      const insertMsgStmt = this.db.prepare(`
        INSERT OR IGNORE INTO messages (
          id, run_id, role, text, attachments, created_at, reply_to,
          channel_id, sender_type, sender_agent_id, mentions_json, external_origin_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const m of shard.messages ?? []) {
        if (!m?.id || !hasRun(m.run_id)) continue;
        const info = insertMsgStmt.run(
          m.id,
          m.run_id,
          m.role,
          m.text ?? "",
          m.attachments ?? "[]",
          Number(m.created_at) || Date.now(),
          m.reply_to ?? null,
          resolveChannel(m.channel_id),
          m.sender_type ?? (m.role === "assistant" ? "agent" : "user"),
          resolveAgent(m.sender_agent_id),
          m.mentions_json ?? "[]",
          m.external_origin_json ?? null,
        );
        if (Number(info.changes) > 0) result.importedMessages += 1;
      }

      // 5. Matter Documents & Revisions (with conflict-copy protection)
      const revisionsByDoc = new Map<string, SyncThreadDocumentRevisionRow[]>();
      for (const rev of shard.documentRevisions ?? []) {
        const bucket = revisionsByDoc.get(rev.document_id) ?? [];
        bucket.push(rev);
        revisionsByDoc.set(rev.document_id, bucket);
      }

      const findDocByIdStmt = this.db.prepare("SELECT * FROM matter_documents WHERE id = ?");
      const findDocByKeyStmt = this.db.prepare("SELECT * FROM matter_documents WHERE scope_key = ? AND doc_key = ?");
      const insertDocStmt = this.db.prepare(`
        INSERT OR IGNORE INTO matter_documents (
          id, scope_key, channel_id, root_task_id, doc_key, title, kind, format,
          content, status, author_type, author_agent_id, source_run_id,
          current_revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const updateDocStmt = this.db.prepare(`
        UPDATE matter_documents SET
          title = ?, content = ?, status = ?, current_revision = ?, updated_at = ?
        WHERE id = ?
      `);
      const insertRevStmt = this.db.prepare(`
        INSERT OR IGNORE INTO matter_document_revisions (
          id, document_id, revision, content, summary, author_type, author_agent_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const listLocalRevContentsStmt = this.db.prepare(
        "SELECT content FROM matter_document_revisions WHERE document_id = ?",
      );

      for (const doc of shard.documents ?? []) {
        if (!doc?.id || !doc.scope_key || !doc.doc_key) continue;
        const validRootTask = doc.root_task_id && taskExistsStmt.get(doc.root_task_id) ? doc.root_task_id : null;
        const existing = (findDocByIdStmt.get(doc.id) ?? findDocByKeyStmt.get(doc.scope_key, doc.doc_key)) as
          | SyncThreadDocumentRow
          | undefined;
        const remoteRevs = revisionsByDoc.get(doc.id) ?? [];

        if (!existing) {
          const info = insertDocStmt.run(
            doc.id,
            doc.scope_key,
            resolveChannel(doc.channel_id),
            validRootTask,
            doc.doc_key,
            doc.title,
            doc.kind || "doc",
            doc.format || "markdown",
            doc.content ?? "",
            doc.status === "archived" ? "archived" : "draft",
            doc.author_type || "agent",
            resolveAgent(doc.author_agent_id),
            hasRun(doc.source_run_id),
            Math.max(1, Number(doc.current_revision) || 1),
            Number(doc.created_at) || Date.now(),
            Number(doc.updated_at) || Date.now(),
          );
          if (Number(info.changes) > 0) result.importedDocuments += 1;
          for (const rev of remoteRevs) {
            insertRevStmt.run(
              rev.id,
              doc.id,
              Number(rev.revision) || 1,
              rev.content ?? "",
              rev.summary ?? "",
              rev.author_type || "agent",
              resolveAgent(rev.author_agent_id),
              Number(rev.created_at) || Date.now(),
            );
          }
          continue;
        }

        if (existing.content === (doc.content ?? "")) {
          // Same content — safely backfill missing revisions only
          for (const rev of remoteRevs) {
            insertRevStmt.run(
              rev.id,
              existing.id,
              Number(rev.revision) || 1,
              rev.content ?? "",
              rev.summary ?? "",
              rev.author_type || "agent",
              resolveAgent(rev.author_agent_id),
              Number(rev.created_at) || Date.now(),
            );
          }
          continue;
        }

        const localRevContents = new Set(
          (listLocalRevContentsStmt.all(existing.id) as { content: string }[]).map((r) => r.content),
        );
        const remoteRevContents = new Set(remoteRevs.map((r) => r.content));
        const remoteSupersedesLocal = remoteRevContents.has(existing.content)
          || (Number(doc.current_revision) > Number(existing.current_revision) && Number(doc.updated_at) > Number(existing.updated_at));
        const localSupersedesRemote = localRevContents.has(doc.content ?? "");

        if (localSupersedesRemote) {
          continue;
        }

        if (remoteSupersedesLocal && (remoteRevContents.has(existing.content) || Number(existing.current_revision) <= 1)) {
          updateDocStmt.run(
            doc.title,
            doc.content ?? "",
            (doc.status || existing.status) === "archived" ? "archived" : "draft",
            Math.max(Number(existing.current_revision) + 1, Number(doc.current_revision) || 1),
            Math.max(Number(existing.updated_at), Number(doc.updated_at) || Date.now()),
            existing.id,
          );
          for (const rev of remoteRevs) {
            insertRevStmt.run(
              rev.id,
              existing.id,
              Number(rev.revision) || 1,
              rev.content ?? "",
              rev.summary ?? "",
              rev.author_type || "agent",
              resolveAgent(rev.author_agent_id),
              Number(rev.created_at) || Date.now(),
            );
          }
          result.updatedDocuments += 1;
        } else {
          // True divergent offline edit on both devices -> create conflict copy so zero text is lost
          const conflictDocKey = `${doc.doc_key}__conflict_${deviceTag}`;
          const conflictId = `${doc.id}__conflict_${deviceTag}`;
          const existingConflict = findDocByKeyStmt.get(doc.scope_key, conflictDocKey) as SyncThreadDocumentRow | undefined;
          if (!existingConflict) {
            insertDocStmt.run(
              conflictId,
              doc.scope_key,
              resolveChannel(doc.channel_id),
              validRootTask,
              conflictDocKey,
              `${doc.title}（来自 ${sourceDeviceName} 的冲突副本）`,
              doc.kind || "doc",
              doc.format || "markdown",
              doc.content ?? "",
              "draft",
              doc.author_type || "agent",
              resolveAgent(doc.author_agent_id),
              hasRun(doc.source_run_id),
              1,
              Number(doc.created_at) || Date.now(),
              Number(doc.updated_at) || Date.now(),
            );
            result.conflictDocuments += 1;
          } else if (Number(doc.updated_at) > Number(existingConflict.updated_at)) {
            updateDocStmt.run(
              `${doc.title}（来自 ${sourceDeviceName} 的冲突副本）`,
              doc.content ?? "",
              "draft",
              Number(existingConflict.current_revision) + 1,
              Number(doc.updated_at),
              existingConflict.id,
            );
          }
        }
      }
    });

    if (
      result.importedTasks > 0
      || result.updatedTasks > 0
      || result.importedRuns > 0
      || result.importedMessages > 0
      || result.importedDocuments > 0
      || result.updatedDocuments > 0
      || result.conflictDocuments > 0
    ) {
      this.invalidateRunCache();
    }
    return result;
  }

  /**
   * Applies a peer deletion tombstone if the local entity has not been edited more recently than `deletedAt`.
   */
  applySyncTombstone(entry: SyncTombstoneEntry): boolean {
    const deletedAt = Number(entry.deletedAt) || 0;
    if (!entry.entityId || deletedAt <= 0) return false;
    try {
      switch (entry.entityType) {
        case "agent": {
          const agent = this.workspace.findAgent(entry.entityId);
          if (!agent || agent.archived || agent.updatedAt > deletedAt) return false;
          this.workspace.setAgentArchived(agent.id, true, deletedAt);
          return true;
        }
        case "project": {
          const row = this.db.prepare("SELECT id, updated_at FROM task_projects WHERE id = ?").get(entry.entityId) as
            | { id: string; updated_at: number }
            | undefined;
          if (!row || Number(row.updated_at) > deletedAt) return false;
          this.workspace.deleteProject(row.id);
          return true;
        }
        case "memory": {
          // entityId formatted as `${scope}::${key}`
          const sepIdx = entry.entityId.indexOf("::");
          if (sepIdx <= 0) return false;
          const scope = entry.entityId.slice(0, sepIdx);
          if (isDeviceMemoryScope(scope)) return false;
          const key = entry.entityId.slice(sepIdx + 2);
          const existing = this.memory.list().find((m) => m.scope === scope && m.key.toLowerCase() === key.toLowerCase());
          if (!existing || existing.updatedAt > deletedAt) return false;
          this.memoryDelete(existing.scope, existing.key);
          return true;
        }
        case "quick_action": {
          const row = this.db.prepare("SELECT id, updated_at FROM quick_actions WHERE id = ?").get(entry.entityId) as
            | { id: string; updated_at: number }
            | undefined;
          if (!row || Number(row.updated_at) > deletedAt) return false;
          return this.workspace.deleteQuickAction(row.id).deleted;
        }
        case "tool": {
          const row = this.db.prepare("SELECT id, updated_at, source_kind FROM tool_registry WHERE id = ? OR slug = ?")
            .get(entry.entityId, entry.entityId) as { id: string; updated_at: number; source_kind: string } | undefined;
          if (!row || row.source_kind === "builtin" || Number(row.updated_at) > deletedAt) return false;
          return this.workspace.deleteTool(row.id).deleted;
        }
        case "schedule": {
          const row = this.db.prepare("SELECT id, updated_at FROM task_schedules WHERE id = ?").get(entry.entityId) as
            | { id: string; updated_at: number }
            | undefined;
          if (!row || Number(row.updated_at) > deletedAt) return false;
          this.deleteSchedule(row.id);
          return true;
        }
        case "watcher": {
          const row = this.db.prepare("SELECT id, updated_at FROM folder_watchers WHERE id = ?").get(entry.entityId) as
            | { id: string; updated_at: number }
            | undefined;
          if (!row || Number(row.updated_at) > deletedAt) return false;
          this.background.deleteWatcher(row.id);
          return true;
        }
        case "github_watcher": {
          const row = this.db.prepare("SELECT id, updated_at FROM github_watchers WHERE id = ?").get(entry.entityId) as
            | { id: string; updated_at: number }
            | undefined;
          if (!row || Number(row.updated_at) > deletedAt) return false;
          this.background.deleteGitHubWatcher(row.id);
          return true;
        }
        case "connector_endpoint": {
          const ep = this.connectors.getEndpoint(entry.entityId);
          if (!ep || ep.updatedAt > deletedAt) return false;
          this.connectors.deleteEndpoint(ep.id);
          return true;
        }
        case "mcp_server": {
          const row = this.db.prepare("SELECT id, updated_at FROM mcp_servers WHERE id = ?").get(entry.entityId) as
            | { id: string; updated_at: number }
            | undefined;
          if (!row || Number(row.updated_at) > deletedAt) return false;
          this.workspace.deleteMcpServer(row.id);
          return true;
        }
        case "task": {
          const row = this.db.prepare("SELECT id, status, updated_at FROM background_tasks WHERE id = ?").get(entry.entityId) as
            | { id: string; status: string; updated_at: number }
            | undefined;
          if (!row || row.status === "running" || Number(row.updated_at) > deletedAt) return false;
          const res = this.deleteBackgroundTask(row.id);
          return res.deleted;
        }
        case "document": {
          const row = this.db.prepare("SELECT id, updated_at FROM matter_documents WHERE id = ?").get(entry.entityId) as
            | { id: string; updated_at: number }
            | undefined;
          if (!row || Number(row.updated_at) > deletedAt) return false;
          return this.workspace.deleteDocument(row.id).deleted;
        }
        default:
          return false;
      }
    } catch {
      return false;
    }
  }

  /**
   * Incrementally prunes historical `cli_log` events and truncates oversized old
   * `tool_executions` payloads while preserving all messages, run timelines,
   * usage records, and recent debugging history. Never touches running runs.
   */
  pruneHistoricalTraces(options: {
    now?: number;
    cliLogRetentionDays?: number;
    keepRecentCliLogRuns?: number;
    maxCliLogsPerCompletedRun?: number;
    toolOutputRetentionDays?: number;
    keepRecentToolOutputRuns?: number;
    maxTrimmedToolChars?: number;
    maxRunsPerPass?: number;
  } = {}): {
    prunedCliLogEvents: number;
    trimmedToolExecutions: number;
    prunedRuns: number;
    checkpointed: boolean;
  } {
    const now = options.now ?? Date.now();
    const cliLogRetentionMs = Math.max(0, options.cliLogRetentionDays ?? 7) * 86_400_000;
    const keepRecentCliLogRuns = Math.max(0, Math.floor(options.keepRecentCliLogRuns ?? 200));
    const maxCliLogsPerCompletedRun = Math.max(50, Math.floor(options.maxCliLogsPerCompletedRun ?? 1_200));
    const toolOutputRetentionMs = Math.max(0, options.toolOutputRetentionDays ?? 14) * 86_400_000;
    const keepRecentToolOutputRuns = Math.max(0, Math.floor(options.keepRecentToolOutputRuns ?? 300));
    const maxTrimmedToolChars = Math.max(512, Math.floor(options.maxTrimmedToolChars ?? 4_096));
    const maxRunsPerPass = Math.max(1, Math.floor(options.maxRunsPerPass ?? 120));

    let prunedCliLogEvents = 0;
    let trimmedToolExecutions = 0;
    const touchedRunIds = new Set<string>();

    const cliCutoff = now - cliLogRetentionMs;
    const oldCliRuns = this.db.prepare(`
      WITH recent AS (
        SELECT id FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
      SELECT r.id FROM runs r
      WHERE r.status != 'running'
        AND r.created_at < ?
        AND r.id NOT IN (SELECT id FROM recent)
        AND EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id AND e.kind = 'cli_log')
      ORDER BY r.created_at ASC
      LIMIT ?
    `).all(keepRecentCliLogRuns, cliCutoff, maxRunsPerPass) as { id: string }[];

    if (oldCliRuns.length > 0) {
      const delStmt = this.db.prepare("DELETE FROM events WHERE run_id = ? AND kind = 'cli_log'");
      this.transaction(() => {
        for (const { id } of oldCliRuns) {
          const res = delStmt.run(id);
          const changes = Number(res.changes ?? 0);
          if (changes > 0) {
            prunedCliLogEvents += changes;
            touchedRunIds.add(id);
          }
        }
      });
    }

    // Cap per-run cli_log count on recent completed runs so a single noisy run cannot bloat SQLite.
    const recentNoisyRuns = this.db.prepare(`
      SELECT r.id FROM (
        SELECT id, status FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?
      ) r
      WHERE r.status != 'running'
        AND (SELECT COUNT(*) FROM events e WHERE e.run_id = r.id AND e.kind = 'cli_log') > ?
      LIMIT ?
    `).all(Math.max(keepRecentCliLogRuns, 50), maxCliLogsPerCompletedRun, Math.min(maxRunsPerPass, 40)) as { id: string }[];

    if (recentNoisyRuns.length > 0) {
      const cutoffSeqStmt = this.db.prepare(`
        SELECT seq FROM events
        WHERE run_id = ? AND kind = 'cli_log'
        ORDER BY seq DESC
        LIMIT 1 OFFSET ?
      `);
      const trimSeqStmt = this.db.prepare(`
        DELETE FROM events
        WHERE run_id = ? AND kind = 'cli_log' AND seq < ?
      `);
      this.transaction(() => {
        for (const { id } of recentNoisyRuns) {
          const boundary = cutoffSeqStmt.get(id, maxCliLogsPerCompletedRun - 1) as { seq?: number } | undefined;
          if (typeof boundary?.seq === "number") {
            const res = trimSeqStmt.run(id, boundary.seq);
            const changes = Number(res.changes ?? 0);
            if (changes > 0) {
              prunedCliLogEvents += changes;
              touchedRunIds.add(id);
            }
          }
        }
      });
    }

    const toolCutoff = now - toolOutputRetentionMs;
    const trimSuffix = "\n…[历史工具输出已自动精简]";
    const oldToolRuns = this.db.prepare(`
      WITH recent AS (
        SELECT id FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
      SELECT r.id FROM runs r
      WHERE r.status != 'running'
        AND r.created_at < ?
        AND r.id NOT IN (SELECT id FROM recent)
        AND EXISTS (
          SELECT 1 FROM tool_executions te
          WHERE te.run_id = r.id
            AND (length(COALESCE(te.output, '')) > ? OR length(COALESCE(te.input, '')) > ?)
        )
      ORDER BY r.created_at ASC
      LIMIT ?
    `).all(keepRecentToolOutputRuns, toolCutoff, maxTrimmedToolChars + trimSuffix.length, maxTrimmedToolChars + trimSuffix.length, maxRunsPerPass) as { id: string }[];

    if (oldToolRuns.length > 0) {
      const trimToolStmt = this.db.prepare(`
        UPDATE tool_executions
        SET
          output = CASE WHEN length(COALESCE(output, '')) > ? THEN substr(output, 1, ?) || ? ELSE output END,
          input  = CASE WHEN length(COALESCE(input, ''))  > ? THEN substr(input, 1, ?)  || ? ELSE input  END
        WHERE run_id = ?
          AND (length(COALESCE(output, '')) > ? OR length(COALESCE(input, '')) > ?)
      `);
      const threshold = maxTrimmedToolChars + trimSuffix.length;
      this.transaction(() => {
        for (const { id } of oldToolRuns) {
          const res = trimToolStmt.run(
            threshold, maxTrimmedToolChars, trimSuffix,
            threshold, maxTrimmedToolChars, trimSuffix,
            id, threshold, threshold,
          );
          const changes = Number(res.changes ?? 0);
          if (changes > 0) {
            trimmedToolExecutions += changes;
            touchedRunIds.add(id);
          }
        }
      });
    }

    let checkpointed = false;
    if (touchedRunIds.size > 0) {
      for (const rid of touchedRunIds) this.invalidateRunCache(rid);
      try {
        this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
        this.db.exec("PRAGMA optimize;");
        checkpointed = true;
      } catch {
        // Best-effort WAL checkpoint
      }
    }

    return {
      prunedCliLogEvents,
      trimmedToolExecutions,
      prunedRuns: touchedRunIds.size,
      checkpointed,
    };
  }

  /**
   * Reclaims database file size with `VACUUM` when idle and freelist exceeds threshold.
   */
  compactDatabaseIfNeeded(options: {
    minReclaimBytes?: number;
    minFreelistRatio?: number;
  } = {}): { compacted: boolean; freelistBytes: number } {
    const running = this.db.prepare("SELECT 1 FROM runs WHERE status = 'running' LIMIT 1").get();
    if (running) return { compacted: false, freelistBytes: 0 };
    const pageSize = Number((this.db.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined)?.page_size ?? 4096);
    const pageCount = Number((this.db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined)?.page_count ?? 0);
    const freelistCount = Number((this.db.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0);
    const freelistBytes = freelistCount * pageSize;
    const minReclaimBytes = options.minReclaimBytes ?? 50 * 1024 * 1024;
    const minFreelistRatio = options.minFreelistRatio ?? 0.25;
    if (pageCount === 0 || freelistBytes < minReclaimBytes || freelistCount / pageCount < minFreelistRatio) {
      return { compacted: false, freelistBytes };
    }
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      this.db.exec("VACUUM;");
      this.db.exec("PRAGMA optimize;");
      return { compacted: true, freelistBytes };
    } catch {
      return { compacted: false, freelistBytes };
    }
  }

  // Read the last eligible outcome only. Never revive a gap superseded by a later delivery.
  lastDeliveryGap(rootId: string, channelId: string, agentId: string, before: number): string | undefined {
    const row = this.db.prepare(`SELECT e.payload FROM runs r
      JOIN background_tasks t ON t.id = r.background_task_id
      LEFT JOIN events e ON e.run_id = r.id AND e.kind = 'delivery_check'
      WHERE (t.id = ? OR t.root_task_id = ?) AND t.task_kind IN ('matter','followup')
        AND r.channel_id = ? AND r.agent_id = ? AND r.created_at < ?
        AND r.status = 'completed' AND ${REINJECTABLE_RUN}
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`).get(rootId, rootId, channelId, agentId, before, Date.now());
    if (typeof row?.payload !== "string") return undefined;
    const previous = unpack<{ reason?: string }>(row.payload);
    switch (previous?.reason) {
      case "unverified_reference": return "上轮有交付引用未在本任务中核实";
      case "unfinished_plan": return "上轮计划仍有未完成步骤";
      case "blocked": return "上轮计划包含阻塞项";
      case "no_progress": return "上轮没有可核实的交付";
      default: return undefined;
    }
  }

  /** Respect rewinds and invalidated memories even when replaying another engine. */
  canReuseTurn(runId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM runs r WHERE r.id = ? AND ${REINJECTABLE_RUN}`).get(runId, Date.now()));
  }

  // Keep the observation and its idempotency marker in the same local transaction.
  observeDelivery(rootId: string, taskId: string, answer: string, documents: DeliveryInput["documents"]) {
    const task = this.background.findTask(taskId);
    const runId = task?.runId;
    if (!task || !runId || (task.rootTaskId ?? task.id) !== rootId) return;
    const observe = () => {
      if (!this.db.prepare(`SELECT 1 FROM runs WHERE id = ? AND background_task_id = ?
        AND status = 'completed' AND rewound_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = ? AND kind = 'delivery_check')`).get(runId, taskId, runId)) return;
      const plan = this.getMatterExecutionPlan(taskId);
      const counts = this.db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE status='failed') AS failed
        FROM tool_executions WHERE run_id = ?`).get(runId)!;
      const check = checkDelivery({
        answer, plan, documents,
        approvals: this.workspace.listApprovals({ rootTaskId: rootId, limit: 100 }).filter(a => a.runId === runId),
        toolCount: Number(counts.total), failedTools: Number(counts.failed),
        hasOutput: Boolean(task.result?.artifacts?.length || documents.some(d => d.sourceRunId === runId)),
      }, () => {
        const rows = this.db.prepare(`SELECT a.id FROM artifacts a JOIN runs r ON r.id = a.run_id
          JOIN background_tasks t ON t.id = r.background_task_id
          WHERE (t.id = ? OR t.root_task_id = ?) AND r.rewound_at IS NULL AND t.channel_id = ?`)
          .all(rootId, rootId, task.channelId ?? null);
        return new Set(rows.map(row => String(row.id)));
      });
      this.event(runId, "delivery_check", check);
      return check;
    };
    this.db.exec("SAVEPOINT delivery_observation");
    try {
      const result = observe();
      this.db.exec("RELEASE delivery_observation");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO delivery_observation; RELEASE delivery_observation");
      throw error;
    }
  }

  /**
   * Builds a compact plain-text summary of recent completed turns and/or working ledger state
   * for an external session that is about to undergo soft rotation.
   */
  buildSessionRotationSummary(
    runId: string,
    agentId: string,
    channelId: string,
    externalSessionId: string,
    rootTaskId?: string,
  ): string | undefined {
    const sections: string[] = [];
    if (rootTaskId) {
      try {
        const ledger = this.getEffectiveMatterWorkingLedger(rootTaskId);
        if (ledger) {
          const lines: string[] = [];
          if (ledger.goalSummary?.trim()) lines.push(`目标：${boundText(ledger.goalSummary.trim(), 220)}`);
          const doneItems = (ledger.items ?? []).filter((c) => c.status === "done").slice(-5).map((c) => c.title);
          if (doneItems.length > 0) lines.push(`已完成：${doneItems.join("；")}`);
          const openItems = (ledger.items ?? []).filter((c) => c.status !== "done" && c.status !== "deferred").slice(0, 5).map((c) => c.title);
          if (openItems.length > 0) lines.push(`待推进：${openItems.join("；")}`);
          const decisions = (ledger.decisions ?? []).slice(-4).map((d) => (d.detail ? `${d.title}: ${d.detail}` : d.title));
          if (decisions.length > 0) lines.push(`已拍板决策：${decisions.join("；")}`);
          if (lines.length > 0) sections.push(`【工作台账摘要】\n${lines.join("\n")}`);
        }
      } catch {
        // Non-fatal
      }
    }
    try {
      const rows = this.db.prepare(`
        SELECT substr(u.text, 1, 320) AS question, substr(a.text, 1, 600) AS answer
        FROM runs r
        JOIN messages u ON u.id = r.user_id
        JOIN messages a ON a.id = r.assistant_id
        WHERE r.external_session_id = ? AND r.agent_id = ? AND r.channel_id = ?
          AND r.rowid < (SELECT rowid FROM runs WHERE id = ?)
          AND r.status = 'completed' AND ${REINJECTABLE_RUN}
          AND history_safe(u.text) AND history_safe(a.text)
        ORDER BY r.rowid DESC LIMIT 16
      `).all(externalSessionId, agentId, channelId, runId, Date.now()) as Array<{ question: string; answer: string }>;
      const usable = rows.filter(r => progressText(r.answer)).slice(0, 4);
      if (usable.length > 0) {
        const turnLines = usable.reverse().map((r, idx) =>
          `${idx + 1}. 用户：${boundText(r.question.replace(/\s+/g, " ").trim(), 180)}\n   回复：${boundText(r.answer.replace(/\s+/g, " ").trim(), 320)}`,
        );
        sections.push(`【最近 ${turnLines.length} 轮对话要点】\n${turnLines.join("\n")}`);
      }
    } catch {
      // Non-fatal
    }
    return sections.length > 0 ? boundText(sections.join("\n\n"), 4_000) : undefined;
  }

  /** Finds the latest persisted learning receipt in `agent_mailbox` matching `(scope, key)` (and optional `receiptId`). */
  findLearningReceipt(
    scope: string,
    key: string,
    receiptId?: string,
  ): { mailId: string; channelId: string; receipt: Record<string, unknown> } | undefined {
    const rows = this.db.prepare(`
      SELECT id, channel_id AS channelId, metadata_json AS metadataJson
      FROM agent_mailbox
      WHERE metadata_json IS NOT NULL
        AND json_valid(metadata_json)
        AND json_extract(metadata_json, '$.learningReceipt.scope') = ?
        AND json_extract(metadata_json, '$.learningReceipt.key') = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 20
    `).all(scope, key) as Array<{ id: string; channelId: string; metadataJson: string }>;
    for (const row of rows) {
      try {
        const meta = JSON.parse(row.metadataJson) as Record<string, unknown>;
        const lr = meta?.learningReceipt;
        if (!lr || typeof lr !== "object" || Array.isArray(lr)) continue;
        const rec = lr as Record<string, unknown>;
        if (receiptId && rec.id && rec.id !== receiptId) continue;
        return { mailId: row.id, channelId: row.channelId, receipt: rec };
      } catch {
        continue;
      }
    }
    return undefined;
  }

  /** Marks matching learning receipt mailbox rows as `undone: true` durably in SQLite. */
  markLearningReceiptUndone(
    scope: string,
    key: string,
    receiptId?: string,
  ): Array<{ mailId: string; channelId: string; receipt: Record<string, unknown> }> {
    const rows = this.db.prepare(`
      SELECT id, channel_id AS channelId, metadata_json AS metadataJson
      FROM agent_mailbox
      WHERE metadata_json IS NOT NULL
        AND json_valid(metadata_json)
        AND json_extract(metadata_json, '$.learningReceipt.scope') = ?
        AND json_extract(metadata_json, '$.learningReceipt.key') = ?
      ORDER BY created_at DESC, rowid DESC
    `).all(scope, key) as Array<{ id: string; channelId: string; metadataJson: string }>;
    const updated: Array<{ mailId: string; channelId: string; receipt: Record<string, unknown> }> = [];
    const stmt = this.db.prepare("UPDATE agent_mailbox SET metadata_json = ? WHERE id = ?");
    for (const row of rows) {
      try {
        const meta = JSON.parse(row.metadataJson) as Record<string, unknown>;
        const lr = meta?.learningReceipt;
        if (!lr || typeof lr !== "object" || Array.isArray(lr)) continue;
        const rec = lr as Record<string, unknown>;
        if (receiptId && rec.id && rec.id !== receiptId) continue;
        const nextReceipt = { ...rec, undone: true };
        const nextMeta = { ...meta, learningReceipt: nextReceipt };
        stmt.run(JSON.stringify(nextMeta), row.id);
        updated.push({ mailId: row.id, channelId: row.channelId, receipt: nextReceipt });
      } catch {
        continue;
      }
    }
    return updated;
  }

  /**
   * Authoritative list of unarchived local non-external, non-task direct channels that
   * currently have at least one non-running standalone run (`background_task_id IS NULL`)
   * and no currently running standalone run.
   */
  listUnmigratedLegacyDirectChannelIds(orgId?: string): string[] {
    const params: string[] = [];
    const orgClause = orgId ? " AND c.org_id = ?" : "";
    if (orgId) params.push(orgId);
    const rows = this.db.prepare(`
      SELECT DISTINCT c.id
      FROM channels c
      WHERE c.kind = 'direct'
        AND c.archived = 0
        AND c.parent_task_id IS NULL
        AND c.id NOT LIKE 'ext:%'
        AND c.id NOT LIKE 'sidechat:%'
        AND c.id NOT LIKE 'channel:task:%'
        AND c.id NOT LIKE 'channel:matter:%'
        AND EXISTS (
          SELECT 1 FROM runs r
          WHERE r.channel_id = c.id
            AND r.background_task_id IS NULL
            AND r.status != 'running'
            AND r.rewound_at IS NULL
            AND r.background_only = 0
        )
        AND NOT EXISTS (
          SELECT 1 FROM runs r2
          WHERE r2.channel_id = c.id
            AND r2.background_task_id IS NULL
            AND r2.status = 'running'
            AND r2.rewound_at IS NULL
            AND r2.background_only = 0
        )${orgClause}
      ORDER BY c.last_activity_at DESC
    `).all(...params) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /**
   * Losslessly migrates non-empty legacy local direct partner chats and standalone
   * topic chats into closed historical Matters (`disposition = 'closed'`, `closed_at` set)
   * so active task lists stay clean while 100% of past messages, traces, and artifacts
   * remain searchable and viewable inside the unified `任务` workspace.
   *
   * Never touches `ext:*` external IM channels or `sidechat:*` task side chats,
   * never archives a partner's active canonical direct channel or any channel
   * referenced by active `background_tasks`, and skips channels with active running runs.
   * Idempotent via `request_id = 'migrated-chat:' || channel_id` and per-run keys.
   */
  migrateLegacyDirectChatsToArchivedMatters(at = Date.now(), orgId?: string): {
    migratedCount: number;
    archivedEmptyCount: number;
    matterIds: string[];
  } {
    const cleanOrgId = orgId?.trim() || undefined;
    const channelParams: string[] = [];
    const orgClause = cleanOrgId ? " AND org_id = ?" : "";
    if (cleanOrgId) channelParams.push(cleanOrgId);
    const channels = this.db.prepare(`SELECT id, org_id AS orgId, title, primary_agent_id AS primaryAgentId,
      last_activity_at AS lastActivityAt, created_at AS createdAt, updated_at AS updatedAt
      FROM channels
      WHERE kind = 'direct'
        AND archived = 0
        AND parent_task_id IS NULL
        AND id NOT LIKE 'ext:%'
        AND id NOT LIKE 'sidechat:%'
        AND id NOT LIKE 'channel:task:%'
        AND id NOT LIKE 'channel:matter:%'${orgClause}`).all(...channelParams) as Array<{
      id: string;
      orgId: string | null;
      title: string;
      primaryAgentId: string | null;
      lastActivityAt: number;
      createdAt: number;
      updatedAt: number;
    }>;

    // Never archive core direct channels, any active partner's canonical direct channel,
    // or any channel currently referenced by active (non-closed / queued / running) tasks.
    const protectedChannelIds = new Set<string>([DEFAULT_CHANNEL_ID, "channel:secretary"]);
    const activeAgents = this.db.prepare("SELECT id, org_id AS orgId FROM agents WHERE archived = 0").all() as Array<{
      id: string;
      orgId: string | null;
    }>;
    const findCanonicalWithOrg = this.db.prepare(`SELECT id FROM channels
      WHERE kind = 'direct' AND archived = 0 AND primary_agent_id = ? AND org_id = ?
        AND parent_task_id IS NULL
        AND id NOT LIKE 'ext:%' AND id NOT LIKE 'sidechat:%'
        AND substr(id, 1, 12) != 'channel:sec:' AND substr(id, 1, 14) != 'channel:topic:'
      ORDER BY last_activity_at DESC, created_at ASC LIMIT 1`);
    const findCanonicalNoOrg = this.db.prepare(`SELECT id FROM channels
      WHERE kind = 'direct' AND archived = 0 AND primary_agent_id = ?
        AND parent_task_id IS NULL
        AND id NOT LIKE 'ext:%' AND id NOT LIKE 'sidechat:%'
        AND substr(id, 1, 12) != 'channel:sec:' AND substr(id, 1, 14) != 'channel:topic:'
      ORDER BY last_activity_at DESC, created_at ASC LIMIT 1`);
    for (const ag of activeAgents) {
      const canonical = (ag.orgId
        ? findCanonicalWithOrg.get(ag.id, ag.orgId)
        : findCanonicalNoOrg.get(ag.id)) as { id: string } | undefined;
      if (canonical?.id) protectedChannelIds.add(canonical.id);
    }
    const activeTaskChannels = this.db.prepare(`
      SELECT DISTINCT channel_id AS channelId
      FROM background_tasks
      WHERE channel_id IS NOT NULL
        AND (status IN ('queued', 'running') OR COALESCE(disposition, '') != 'closed')
    `).all() as Array<{ channelId: string }>;
    for (const row of activeTaskChannels) {
      if (row.channelId) protectedChannelIds.add(row.channelId);
    }

    const matterIds: string[] = [];
    let migratedCount = 0;
    let archivedEmptyCount = 0;

    const hasRunningDirectRun = this.db.prepare(`SELECT 1 FROM runs
      WHERE channel_id = ? AND background_task_id IS NULL AND status = 'running'
        AND rewound_at IS NULL AND background_only = 0
      LIMIT 1`);
    const selectRuns = this.db.prepare(`SELECT id, user_id AS userId, agent_id AS agentId, status, error, created_at AS createdAt, updated_at AS updatedAt
      FROM runs
      WHERE channel_id = ? AND background_task_id IS NULL AND status != 'running'
        AND rewound_at IS NULL AND background_only = 0
      ORDER BY created_at ASC, rowid ASC`);
    const selectUserMsgById = this.db.prepare("SELECT text, attachments FROM messages WHERE id = ? LIMIT 1");
    const selectFirstUserMsg = this.db.prepare(`SELECT text, attachments FROM messages
      WHERE run_id = ? AND role = 'user'
      ORDER BY created_at ASC, rowid ASC LIMIT 1`);
    const parseAttachmentIds = (raw: string | null | undefined): string[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const ids: string[] = [];
        for (const entry of parsed) {
          if (typeof entry === "string" && entry.trim()) {
            ids.push(entry.trim());
          } else if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") {
            const id = (entry as { id: string }).id.trim();
            if (id) ids.push(id);
          }
        }
        return [...new Set(ids)];
      } catch {
        return [];
      }
    };
    const readRunUserInput = (run: { id: string; userId: string | null }): { text: string; attachmentIds: string[] } => {
      const row = (run.userId
        ? selectUserMsgById.get(run.userId)
        : undefined) as { text?: string; attachments?: string } | undefined
        ?? (selectFirstUserMsg.get(run.id) as { text?: string; attachments?: string } | undefined);
      return {
        text: (row?.text ?? "").trim(),
        attachmentIds: parseAttachmentIds(row?.attachments),
      };
    };

    const findMigrated = this.db.prepare("SELECT id FROM background_tasks WHERE request_id = ? LIMIT 1");
    const findMigratedBossMail = this.db.prepare(`SELECT 1 FROM agent_mailbox
      WHERE root_task_id = ? AND kind = 'boss_instruction'
        AND metadata_json IS NOT NULL AND json_valid(metadata_json)
        AND (json_extract(metadata_json, '$.migratedFromRunId') = ? OR json_extract(metadata_json, '$.followupTaskId') = ?)
      LIMIT 1`);
    const insertBossInstructionMail = this.db.prepare(`INSERT INTO agent_mailbox (
      id, channel_id, task_id, root_task_id, from_agent_id, to_agent_id,
      kind, subject, body, artifact_ids_json, metadata_json, hop_count, created_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'boss_instruction', ?, ?, ?, ?, 0, ?)`);
    const insertMatter = this.db.prepare(`INSERT INTO background_tasks (
      id, org_id, project_id, request_id, title, title_source, text, attachments, status, error, mode,
      channel_id, run_id, assignee_agent_id,
      task_kind, root_task_id, parent_task_id, matter_phase, disposition,
      last_delivered_at, last_viewed_at, closed_at, progress_done, progress_total,
      boss_summary, created_at, updated_at, finished_at
    ) VALUES (?, ?, NULL, ?, ?, 'explicit', ?, ?, ?, ?, NULL, ?, ?, ?, 'matter', ?, NULL, 'completed', 'closed', ?, ?, ?, 1, 1, ?, ?, ?, ?)`);
    const insertFollowup = this.db.prepare(`INSERT INTO background_tasks (
      id, org_id, project_id, request_id, title, title_source, text, attachments, status, error, mode,
      channel_id, run_id, assignee_agent_id,
      task_kind, root_task_id, parent_task_id, matter_phase, disposition,
      created_at, updated_at, finished_at
    ) VALUES (?, ?, NULL, ?, ?, 'explicit', ?, ?, ?, ?, NULL, ?, ?, ?, 'followup', ?, ?, NULL, NULL, ?, ?, ?)`);
    const updateMigratedRootMeta = this.db.prepare(`UPDATE background_tasks
      SET closed_at = MAX(COALESCE(closed_at, 0), ?),
          updated_at = MAX(updated_at, ?),
          last_delivered_at = MAX(COALESCE(last_delivered_at, 0), ?),
          finished_at = MAX(COALESCE(finished_at, 0), ?),
          boss_summary = ?
      WHERE id = ?`);
    const countMatterTurns = this.db.prepare(`SELECT COUNT(*) AS n FROM background_tasks
      WHERE id = ? OR (root_task_id = ? AND task_kind = 'followup')`);
    const linkRun = this.db.prepare("UPDATE runs SET background_task_id = ? WHERE id = ?");
    const archiveChannel = this.db.prepare("UPDATE channels SET archived = 1, updated_at = ? WHERE id = ?");
    const normalizeTaskStatus = (raw: string): "completed" | "failed" | "stopped" | "interrupted" => (
      raw === "failed" || raw === "stopped" || raw === "interrupted" ? raw : "completed"
    );

    const secretaryIdByOrg = new Map<string, string>();
    const resolveSecretaryId = (chOrgId: string | null): string => {
      const cacheKey = chOrgId ?? "";
      const cached = secretaryIdByOrg.get(cacheKey);
      if (cached) return cached;
      const resolved = (() => {
        try {
          return this.workspace.getSecretaryAgent(chOrgId ?? undefined).id;
        } catch {
          try {
            return this.workspace.getSecretaryAgent().id;
          } catch {
            return DEFAULT_AGENT_ID;
          }
        }
      })();
      secretaryIdByOrg.set(cacheKey, resolved);
      return resolved;
    };

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const ch of channels) {
        if (hasRunningDirectRun.get(ch.id)) {
          // Skip channels that currently have an active running direct turn.
          continue;
        }
        const runs = selectRuns.all(ch.id) as Array<{
          id: string;
          userId: string | null;
          agentId: string | null;
          status: string;
          error: string | null;
          createdAt: number;
          updatedAt: number;
        }>;
        const isTopic = ch.id.startsWith("channel:topic:") || ch.id.startsWith("channel:sec:");
        const isProtected = protectedChannelIds.has(ch.id);
        if (runs.length === 0) {
          // Keep core and canonical/referenced channels unarchived; archive redundant empty shells cleanly.
          if (!isProtected) {
            archiveChannel.run(at, ch.id);
            archivedEmptyCount += 1;
          }
          continue;
        }

        const reqId = `migrated-chat:${ch.id}`;
        const existing = findMigrated.get(reqId) as { id: string } | undefined;
        const firstRun = runs[0]!;
        const lastRun = runs[runs.length - 1]!;
        const fallbackSecretaryId = resolveSecretaryId(ch.orgId);
        const ownerId = ch.primaryAgentId || firstRun.agentId || fallbackSecretaryId;
        const ownerAgent = this.workspace.findAgent(ownerId);
        const baseTitle = ch.title?.trim() || ownerAgent?.name || "历史对话";
        const firstUserInput = readRunUserInput(firstRun);
        const firstUserText = firstUserInput.text;

        let matterId = existing?.id;
        let followupStartIdx = 0;
        if (!matterId) {
          matterId = randomUUID();
          const title = isTopic
            ? boundText(baseTitle, 80)
            : boundText(baseTitle.includes("历史") ? baseTitle : `${baseTitle} · 历史对话`, 80);
          const closedAt = Math.max(lastRun.updatedAt || ch.lastActivityAt || at, firstRun.createdAt || at);
          insertMatter.run(
            matterId,
            ch.orgId ?? null,
            reqId,
            title,
            firstUserText || title,
            JSON.stringify(firstUserInput.attachmentIds),
            normalizeTaskStatus(firstRun.status),
            firstRun.error ?? null,
            ch.id,
            firstRun.id,
            ownerId,
            matterId,
            closedAt,
            closedAt,
            closedAt,
            `已从「${baseTitle}」无损归档至此（共 ${runs.length} 轮记录），可查阅或基于此发起新任务`,
            firstRun.createdAt || ch.createdAt || at,
            closedAt,
            closedAt,
          );
          linkRun.run(matterId, firstRun.id);
          migratedCount += 1;
          matterIds.push(matterId);
          followupStartIdx = 1;
        }

        let attachedNewFollowups = 0;
        let latestAttachedAt = 0;
        for (let idx = followupStartIdx; idx < runs.length; idx += 1) {
          const run = runs[idx]!;
          const followReqId = `migrated-chat:${ch.id}:run:${run.id}`;
          if (findMigrated.get(followReqId)) continue;
          const runUserInput = readRunUserInput(run);
          const userText = runUserInput.text || "历史跟进";
          const followId = randomUUID();
          const followStatus = normalizeTaskStatus(run.status);
          const followCreatedAt = run.createdAt || at;
          const followFinishedAt = run.updatedAt || run.createdAt || at;
          const targetAgentId = run.agentId || ownerId;
          insertFollowup.run(
            followId,
            ch.orgId ?? null,
            followReqId,
            boundText(userText, 64),
            userText,
            JSON.stringify(runUserInput.attachmentIds),
            followStatus,
            run.error ?? null,
            ch.id,
            run.id,
            targetAgentId,
            matterId,
            matterId,
            followCreatedAt,
            followFinishedAt,
            followFinishedAt,
          );
          linkRun.run(followId, run.id);
          if (!findMigratedBossMail.get(matterId, run.id, followId)) {
            const safeToAgentId = this.workspace.findAgent(targetAgentId)
              ? targetAgentId
              : (ownerAgent ? ownerId : null);
            insertBossInstructionMail.run(
              randomUUID(),
              ch.id,
              matterId,
              matterId,
              safeToAgentId,
              boundText(userText, 64),
              userText,
              JSON.stringify(runUserInput.attachmentIds),
              JSON.stringify({ followupTaskId: followId, migratedFromRunId: run.id }),
              followCreatedAt,
            );
          }
          attachedNewFollowups += 1;
          if (followFinishedAt > latestAttachedAt) latestAttachedAt = followFinishedAt;
        }

        if (existing?.id && attachedNewFollowups > 0) {
          const totalTurns = Number((countMatterTurns.get(matterId, matterId) as { n?: number } | undefined)?.n ?? 1);
          const nextClosedAt = Math.max(latestAttachedAt, ch.lastActivityAt || 0, at);
          updateMigratedRootMeta.run(
            nextClosedAt,
            nextClosedAt,
            nextClosedAt,
            nextClosedAt,
            `已从「${baseTitle}」无损归档至此（共 ${totalTurns} 轮记录），可查阅或基于此发起新任务`,
            matterId,
          );
          migratedCount += 1;
          if (!matterIds.includes(matterId)) matterIds.push(matterId);
        }

        if (!isProtected) {
          archiveChannel.run(at, ch.id);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { migratedCount, archivedEmptyCount, matterIds };
  }

  close() {
    this.db.close();
  }
}

export interface SyncThreadTaskRow {
  id: string;
  request_id: string;
  title: string;
  text: string;
  attachments: string;
  status: string;
  run_id: string | null;
  source_run_id: string | null;
  schedule_id: string | null;
  scheduled_at: number | null;
  error: string | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
  mode: string | null;
  source_message_id: string | null;
  channel_id: string | null;
  assignee_agent_id: string | null;
  reviewer_runtime_provider_id?: string | null;
  reviewer_model?: string | null;
  /** Legacy sync compatibility fields from pre-v32 shards */
  creator_agent_id?: string | null;
  reviewer_agent_id?: string | null;
  parent_task_id: string | null;
  workspace_mode: string | null;
  review_round: number;
  max_review_rounds: number;
  priority: number;
  task_kind: string;
  matter_role?: string | null;
  source_matter_id?: string | null;
  root_task_id: string | null;
  owner_agent_id?: string | null;
  collaborator_ids_json?: string;
  matter_phase: string | null;
  progress_done: number;
  progress_total: number;
  boss_summary: string | null;
  org_id: string | null;
  project_id: string | null;
  execution_safety_mode: string | null;
  reasoning_effort?: string | null;
  disposition: string | null;
  last_delivered_at: number | null;
  last_viewed_at: number | null;
  closed_at: number | null;
  waiting_meta_json: string | null;
  handoff_brief_json: string | null;
  working_ledger_json: string | null;
  execution_plan_json?: string | null;
  title_source: string | null;
}

export interface SyncThreadRunRow {
  id: string;
  request_id: string;
  user_id: string;
  assistant_id: string;
  status: string;
  error: string | null;
  created_at: number;
  updated_at: number;
  reinject: number;
  background_task_id: string | null;
  background_only: number;
  foreground_task_id: string | null;
  topic_id: string | null;
  channel_id: string | null;
  agent_id: string | null;
  runtime_kind: string | null;
  parent_run_id: string | null;
}

export interface SyncThreadMessageRow {
  id: string;
  run_id: string;
  role: string;
  text: string;
  attachments: string;
  created_at: number;
  reply_to: string | null;
  channel_id: string | null;
  sender_type: string;
  sender_agent_id: string | null;
  mentions_json: string;
  external_origin_json: string | null;
}

export interface SyncThreadDocumentRow {
  id: string;
  scope_key: string;
  channel_id: string | null;
  root_task_id: string | null;
  doc_key: string;
  title: string;
  kind: string;
  format: string;
  content: string;
  status: string;
  author_type: string;
  author_agent_id: string | null;
  source_run_id: string | null;
  current_revision: number;
  created_at: number;
  updated_at: number;
}

export interface SyncThreadDocumentRevisionRow {
  id: string;
  document_id: string;
  revision: number;
  content: string;
  summary: string;
  author_type: string;
  author_agent_id: string | null;
  created_at: number;
}

export interface SyncThreadShardV3 {
  schemaVersion: number;
  minReaderVersion?: number;
  threadId: string;
  kind: "matter" | "direct";
  updatedAt: number;
  tasks: SyncThreadTaskRow[];
  runs: SyncThreadRunRow[];
  messages: SyncThreadMessageRow[];
  documents: SyncThreadDocumentRow[];
  documentRevisions: SyncThreadDocumentRevisionRow[];
}

export interface SyncThreadImportResult {
  importedTasks: number;
  updatedTasks: number;
  importedRuns: number;
  importedMessages: number;
  importedDocuments: number;
  updatedDocuments: number;
  conflictDocuments: number;
}

export type SyncTombstoneEntityType =
  | "agent"
  | "project"
  | "memory"
  | "quick_action"
  | "tool"
  | "schedule"
  | "watcher"
  | "github_watcher"
  | "connector_endpoint"
  | "mcp_server"
  | "task"
  | "document";

export interface SyncTombstoneEntry {
  entityType: SyncTombstoneEntityType;
  entityId: string;
  deletedAt: number;
  deletedByDeviceId: string;
}

export function decodeUpload(value: string, limit = MAX_UPLOAD_BYTES): Buffer {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(limit / 3) || value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error("附件的数据无效或过大。");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > limit) throw new Error("附件总大小不能超过 16 MB。");
  return bytes;
}
