import type { ConnectorPlatform, ConnectorSourceKind, ConnectorTrustScope } from "./connectors/types.ts";
import type { ArtifactMediaProvenance } from "./media-provenance.ts";
import type { PartnerArchitectDraft } from "./partner-architect.ts";
import type {
  PresenceActivityInput,
  PresenceAmbientScene,
  PresenceAmbientStatus,
  PresenceCue,
  PresenceInflectionKind,
  PresenceLevel,
  PresenceMood,
  PresenceQuickReply,
  PresenceRespondInput,
  PresenceSettings,
  PresenceStateSnapshot,
} from "./presence/types.ts";
import type { SubagentModelTier, SubagentTaskKind } from "./subagent-tiers.ts";

export type {
  ArtifactMediaProvenance,
  PresenceActivityInput,
  PresenceAmbientScene,
  PresenceAmbientStatus,
  PresenceCue,
  PresenceInflectionKind,
  PresenceLevel,
  PresenceMood,
  PresenceQuickReply,
  PresenceRespondInput,
  PresenceSettings,
  PresenceStateSnapshot,
};

export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
export const MAX_TEXT_BYTES = 32 * 1024;
export const MAX_ARTIFACT_READ_BYTES = 1024 * 1024;
export const MAX_COMMAND_IMAGE_BYTES = 12 * 1024 * 1024;
export const WEB_SEARCH_TOOL_NAME = "web_search";
export const CONTENT_FILTER_REASON = "provider finish_reason: content_filter";
export const UNBOUND_RUNTIME_PROVIDER_ID = "";
export const DEFAULT_AGENT_ID = "agent:general";
export const DEFAULT_SECRETARY_AGENT_ID = "agent:coordinator";
export const DEFAULT_CHANNEL_ID = "channel:general";
export const DEFAULT_SECRETARY_CHANNEL_ID = "channel:secretary";

export type RuntimeKind = "acp_local" | "cli_process";
export type ExecutionSafetyMode =
  | "readonly"
  | "workspace_write"
  | "approve_high_risk"
  | "auto_approve"
  | "full_auto";
export const DEFAULT_EXECUTION_SAFETY_MODE: ExecutionSafetyMode = "auto_approve";
export type ReasoningEffortLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent"
  | (string & {});
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;
const REASONING_EFFORT_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export function normalizeReasoningEffort(raw: unknown): ReasoningEffortLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (!v || v === "auto" || v === "default") return undefined;
  if (v === "none") return "off";
  if (!REASONING_EFFORT_TOKEN_RE.test(v)) return undefined;
  return v;
}
export type RuntimePreset =
  | "keyline"
  | "codex"
  | "claude"
  | "gemini"
  | "agy"
  | "dsh"
  | "grok"
  | "cursor"
  | "copilot"
  | "opencode"
  | "hermes"
  | "openclaw"
  | "kiro"
  | "goose"
  | "cline"
  | "auggie"
  | "droid"
  | "amp"
  | "pi"
  | "crush"
  | "aider"
  | "qwen"
  | "kimi"
  | "codebuddy"
  | "doubao"
  | "trae"
  | "qoder"
  | "iflow"
  | "acp"
  | "custom";
export type WorkspacePolicy = "shared" | "isolated_dir" | "git_worktree";
export type AgentMemoryMode = "shared_global" | "private_only" | "read_global_write_private";
export type ChannelKind = "direct" | "team";
export type ChannelRole = "leader" | "worker" | "reviewer";
export type ChannelSessionStatus = "active" | "reset" | "expired";
export type TaskKind = "matter" | "subtask" | "review" | "recovery" | "followup";
/** Product-level role of a top-level Matter: standard tracked work vs global default chat entry. */
export type MatterRole = "standard" | "global_lobby";
/**
 * Lifecycle phase of a top-level Matter.
 * Legacy `"triaged"` and `"planning"` values are retained only for reading old databases / older clients
 * and are normalized to `"running"` at runtime.
 */
export type MatterPhase =
  | "triaged"
  | "planning"
  | "running"
  | "recovering"
  | "needs_boss"
  | "finalizing"
  | "completed"
  | "stopped"
  | "interrupted"
  | "cancelled";
export type MatterDisposition = "in_progress" | "needs_action" | "waiting" | "closed";
/**
 * Mutually exclusive user-facing interaction state for a Matter:
 * - `awaiting_approval`: mid-run pause awaiting permission, secret input, browser takeover,
 *   or an explicit decision card (single action surface: ComposerApprovalDock; never a review/closing card).
 * - `needs_review`: turn finished with no pending approvals; ready for user review, follow-up,
 *   re-run, snooze, or closing (single action surface: Handoff closing card).
 * - `waiting`: explicitly snoozed / waiting on wake timer or dependency matter.
 * - `in_progress`: actively executing autonomously with no user intervention needed.
 * - `closed`: completed and closed, or cancelled.
 */
export type MatterInteractionState =
  | "awaiting_approval"
  | "needs_review"
  | "waiting"
  | "in_progress"
  | "closed";

export interface MatterWaitingMeta {
  reason?: string;
  /** Failed lead turn awaiting a user-selected retry or model change. */
  lockedRuntimeTaskId?: string;
  waitForMatterIds?: string[];
  waitMode?: "any" | "all";
  wakeAt?: number;
  onWakeAction?: "notify_user" | "auto_resume";
  autoResumePrompt?: string;
  setAt: number;
}

export const LOCKED_RUNTIME_PAUSE_PREFIX = "主模型已锁定，当前轮次已暂停。";

export function isLockedRuntimePauseError(error?: string | null): boolean {
  return Boolean(error?.startsWith(LOCKED_RUNTIME_PAUSE_PREFIX));
}

export type MatterLedgerItemStatus =
  | "todo"
  | "in_progress"
  | "partial"
  | "done"
  | "deferred"
  | "blocked";

export interface MatterLedgerItem {
  id: string;
  title: string;
  status: MatterLedgerItemStatus;
  summary?: string;
  scopes?: string[];
  deliverableIds?: string[];
  sourceTaskId?: string;
  updatedAt: number;
  source: "agent" | "user" | "auto";
}

export type MatterLedgerDeliverableKind =
  | "mr"
  | "pr"
  | "branch"
  | "commit"
  | "doc"
  | "artifact"
  | "link";

export type MatterLedgerDeliverableStatus =
  | "draft"
  | "open"
  | "merged"
  | "closed"
  | "ready"
  | "unknown";

export interface MatterLedgerDeliverable {
  id: string;
  kind: MatterLedgerDeliverableKind;
  label: string;
  scope?: string;
  status: MatterLedgerDeliverableStatus;
  href?: string;
  note?: string;
  itemIds?: string[];
  sourceTaskId?: string;
  verifiedAt?: number;
  updatedAt: number;
  source: "agent" | "user" | "auto";
}

export type MatterLedgerDecisionKind = "decided" | "deferred" | "constraint";

export interface MatterLedgerDecision {
  id: string;
  title: string;
  detail?: string;
  kind: MatterLedgerDecisionKind;
  itemId?: string;
  approvalId?: string;
  sourceTaskId?: string;
  recordedAt: number;
  source: "agent" | "user" | "auto";
}

export interface MatterLedgerTurnDelta {
  taskId: string;
  at: number;
  summary: string;
  touchedItemIds: string[];
  touchedDeliverableIds: string[];
  focusItemId?: string;
}

export interface MatterWorkingLedgerCuratorMeta {
  providerId?: string;
  providerName?: string;
  model?: string;
  curatedAt: number;
}

export interface MatterScopeDriftSuggestion {
  /** Stable fingerprint derived from the drifted topic so user dismissal persists across re-curations. */
  id: string;
  /** Concise suggested title for the spun-off task (<= 48 chars). */
  suggestedTitle: string;
  /** 1-sentence explanation of how this workstream diverges from the original Matter goal (<= 140 chars). */
  reason: string;
  /** Self-contained prefilled brief for the New Task modal (<= 1200 chars). */
  suggestedBrief: string;
  /** Optional ledger item IDs in the current Matter that belong to this off-track workstream. */
  itemIds?: string[];
  /** Optional recommended project ID from active workspace projects. */
  suggestedProjectId?: string;
  /** Optional recommended partner/agent ID. */
  suggestedAgentId?: string;
  /** Most recent turn taskId where this drift was observed (for jumping or carrying turn attachments). */
  sourceTaskId?: string;
  detectedAt: number;
}

export type WorkingRoutineRiskTier =
  | "reversible"
  | "external_collab"
  | "irreversible_prod";

export type WorkingRoutineStepAutonomy =
  | "auto"
  | "human_checkpoint"
  | "async_wait";

export type WorkingRoutineIntentKind =
  | "bugfix"
  | "feature_dev"
  | "delivery"
  | "ops"
  | "qa_only"
  | "other";

export type WorkingRoutineSource =
  | "observed"
  | "user_stated"
  | "hybrid";

export type WorkingRoutineStatus =
  | "learning"
  | "active"
  | "paused";

export type WorkingRoutineStepExecutionMode =
  | "owner_continue"
  | "fresh_verify"
  | "peer_handoff";

export interface WorkingRoutineStepExecutionHint {
  mode?: WorkingRoutineStepExecutionMode;
  requireIndependentVerify?: boolean;
  verifyCommandHint?: string;
  wakeupHint?: string;
}

export interface WorkingRoutineStep {
  id: string;
  label: string;
  goal: string;
  condition?: string;
  autonomy: WorkingRoutineStepAutonomy;
  riskTier: WorkingRoutineRiskTier;
  executionHint?: WorkingRoutineStepExecutionHint;
  autoConfirmedCount: number;
  userPinned?: boolean;
  lastInterruptedAt?: number;
}

export interface WorkingRoutine {
  id: string;
  orgId: string;
  projectId?: string;
  title: string;
  intentKinds: WorkingRoutineIntentKind[];
  triggerSummary: string;
  projectFacts?: Record<string, string>;
  steps: WorkingRoutineStep[];
  source: WorkingRoutineSource;
  evidenceMatterIds: string[];
  confidence: number;
  status: WorkingRoutineStatus;
  createdAt: number;
  updatedAt: number;
  lastMatchedAt?: number;
}

export type MatterExecutionTrackStepStatus =
  | "pending"
  | "active"
  | "waiting_external"
  | "waiting_human"
  | "done"
  | "skipped";

export interface MatterExecutionTrackStep {
  stepId: string;
  label: string;
  status: MatterExecutionTrackStepStatus;
  autonomy: WorkingRoutineStepAutonomy;
  attempts: number;
  evidence?: string;
  updatedAt: number;
}

export interface MatterExecutionTrack {
  version: number;
  routineId?: string;
  routineTitle?: string;
  intentKind: WorkingRoutineIntentKind;
  activeStepId?: string;
  steps: MatterExecutionTrackStep[];
  waveStartedAt: number;
  autoContinueCount: number;
  lastEvaluatedTaskId?: string;
  lastReplyFingerprint?: string;
  stagnantCount?: number;
  updatedAt: number;
}

export interface MatterWorkingLedger {
  version: number;
  activeFocusItemId?: string;
  goalSummary?: string;
  items: MatterLedgerItem[];
  deliverables: MatterLedgerDeliverable[];
  decisions: MatterLedgerDecision[];
  turnDeltas: MatterLedgerTurnDelta[];
  /** Optional gradual multi-turn scope drift suggestion detected by the background Overview Curator. */
  scopeDrift?: MatterScopeDriftSuggestion;
  /** Dismissed scope drift IDs so routine re-curations do not repeatedly re-surface the same alert. */
  dismissedDriftIds?: string[];
  /** Silent runtime execution track for routine continuity and anti-premature-stop orchestration. */
  executionTrack?: MatterExecutionTrack;
  /** True when ephemerally hydrated from historical turns before being explicitly persisted. */
  derived?: boolean;
  /** Metadata about the last System Assistant curation pass that converged this overview. */
  curatedBy?: MatterWorkingLedgerCuratorMeta;
  updatedAt: number;
}

export interface MatterLedgerPatchInput {
  activeFocusItemId?: string | null;
  goalSummary?: string | null;
  upsertItems?: Array<{
    id?: string;
    title: string;
    status?: MatterLedgerItemStatus;
    summary?: string;
    scopes?: string[];
    deliverableIds?: string[];
  }>;
  removeItemIds?: string[];
  upsertDeliverables?: Array<{
    id?: string;
    kind?: MatterLedgerDeliverableKind;
    label: string;
    scope?: string;
    status?: MatterLedgerDeliverableStatus;
    href?: string;
    note?: string;
    itemIds?: string[];
    verified?: boolean;
  }>;
  removeDeliverableIds?: string[];
  addDecisions?: Array<{
    id?: string;
    title: string;
    detail?: string;
    kind?: MatterLedgerDecisionKind;
    itemId?: string;
    approvalId?: string;
  }>;
  removeDecisionIds?: string[];
  /** Dismiss the active scope drift suggestion and suppress re-surfacing that same suggestion ID. */
  dismissScopeDrift?: boolean;
  /** Clear the active scope drift suggestion (e.g. after splitting it out) without suppressing future drifts. */
  clearScopeDrift?: boolean;
  deltaSummary?: string;
}
export type MailboxKind =
  | "delegate"
  | "question"
  | "answer"
  | "handoff"
  | "review_request"
  | "review_verdict"
  | "status"
  | "failure_report"
  | "recovery_action"
  | "escalation"
  | "boss_instruction";
export type ReviewVerdict = "pending" | "approved" | "changes_requested" | "escalated";
export type ApprovalActionKind =
  | "outside_cwd_write"
  | "system_change"
  | "destructive_command"
  | "extension_write"
  | "schedule_write"
  | "owner_escalation"
  | "tool_publish"
  | "plan_approval"
  | "budget_override"
  | "external_send"
  | "cross_channel_history"
  | "browser_takeover"
  | "secret_input"
  | "capability_grant";

/**
 * Approval kinds that intentionally remain pending after a turn exits so the user can
 * finish logging in, entering secrets, granting capabilities, or deciding and resume in a new turn.
 */
export const CROSS_TURN_RESUMABLE_APPROVAL_KINDS: ReadonlySet<ApprovalActionKind> = new Set([
  "owner_escalation",
  "browser_takeover",
  "secret_input",
  "capability_grant",
]);

export function isRepositoryMaintenanceApproval(approval: Pick<ApprovalRequestInput, "actionKind" | "detail">) {
  return approval.actionKind === "schedule_write" && approval.detail?.approvalScope === "repository_maintenance";
}
export type PartnerCapabilityKey =
  | "extensions"
  | "partner_admin"
  | "team"
  | "memory_write";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type ScheduleWorkflowMode = "single" | "team_pipeline";

export type BrowserTakeoverReason =
  | "login"
  | "captcha"
  | "payment"
  | "confirm_submit"
  | "manual_step";
export type BrowserControlState = "idle" | "agent" | "awaiting_human" | "human";
export type BrowserTabOwnerKind = "user" | "agent";

export interface BrowserTabOwner {
  kind: BrowserTabOwnerKind;
  scopeKey?: string;
  taskId?: string;
  rootTaskId?: string;
  taskTitle?: string;
  channelId?: string;
  agentId?: string;
  agentName?: string;
  runId?: string;
  groupColorIndex?: number;
}

export type BrowserActionKind =
  | "open"
  | "navigate"
  | "snapshot"
  | "click"
  | "type"
  | "upload"
  | "scroll"
  | "screenshot"
  | "takeover_requested"
  | "takeover_resumed"
  | "takeover_cancelled"
  | "manual_takeover"
  | "auto_paused"
  | "close";

export interface BrowserActionLogEntry {
  id: string;
  tabId: string;
  at: number;
  kind: BrowserActionKind;
  summary: string;
  url?: string;
  ok: boolean;
  error?: string;
  actor?: "agent" | "human";
  agentId?: string;
  agentName?: string;
}

export interface BrowserTabSnapshot {
  tabId: string;
  preview?: boolean;
  profileId?: string;
  url: string;
  title: string;
  isLoading: boolean;
  progress: number;
  canGoBack: boolean;
  canGoForward: boolean;
  owner: BrowserTabOwner;
  controlState: BrowserControlState;
  takeoverReason?: BrowserTakeoverReason;
  takeoverSummary?: string;
  pendingApprovalId?: string;
  actions: BrowserActionLogEntry[];
  createdAt: number;
  updatedAt: number;
  lastAgentActivityAt?: number;
}

export interface BrowserClosedTabSnapshot {
  tabId: string;
  url: string;
  title: string;
  profileId?: string;
  owner: BrowserTabOwner;
  updatedAt: number;
  closedAt: number;
}

export interface BrowserWorkspaceSnapshot {
  tabs: BrowserTabSnapshot[];
  closedTabs?: BrowserClosedTabSnapshot[];
  activeTabId: string | null;
  overallState: BrowserControlState;
  awaitingTakeoverCount: number;
  activeAgentTabCount: number;
  updatedAt: number;
}

export type DecisionQuestionKind = "judgment" | "choice" | "input";
export type DecisionReversibility = "two_way" | "one_way";

/** Reserved option ID when the user bypasses preset options and submits a freeform decision instruction. */
// Reserved for declining the proposed options while keeping the surrounding matter active.
export const DECLINE_PROPOSALS_OPTION_ID = "decline_proposals" as const;

export const CUSTOM_DECISION_OPTION_ID = "custom_input" as const;

export function isCustomDecisionOptionId(id?: string | null): boolean {
  return typeof id === "string" && id.trim() === CUSTOM_DECISION_OPTION_ID;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  tone?: "primary" | "default" | "destructive";
  /** Marks the agent's primary recommended option ("推荐") so the user can approve with minimal cognitive load. */
  recommended?: boolean;
  /** Optional durable preference rule persisted to unified memory if the user opts to remember this decision. */
  preferenceRule?: string;
}

export type ToolSourceKind = "builtin" | "agent_authored" | "community_package" | "community_mcp" | "plugin";
export type ToolScopeMode = "global" | "project" | "project_bound";
export type ToolDraftStatus = "drafting" | "tested" | "awaiting_approval" | "published" | "rejected";
export type McpServerTransport = "stdio" | "sse" | "streamable_http";

export type MicroToolTriggerIntent =
  | "json"
  | "url"
  | "qr_generate"
  | "qr_decode"
  | "diff"
  | "color"
  | "calc"
  | "image"
  | "files"
  | "clipboard";

export const MICRO_TOOL_TRIGGER_INTENTS: readonly MicroToolTriggerIntent[] = [
  "json",
  "url",
  "qr_generate",
  "qr_decode",
  "diff",
  "color",
  "calc",
  "image",
  "files",
  "clipboard",
] as const;

export interface MicroToolProjectContext {
  id: string;
  name: string;
  slug?: string;
  defaultCwd?: string;
  wikiDir?: string;
  referencePaths?: string[];
}

export interface ToolRegistryRecord {
  materialInput?: import("./material-input.ts").MaterialInput;
  recommendation?: import("./tool-recommendation.ts").ToolRecommendation;
  id: string;
  slug: string;
  title: string;
  description: string;
  sourceKind: ToolSourceKind;
  version: string;
  /** Legacy wire fields. Installed tools are independent of projects. */
  scopeMode?: ToolScopeMode;
  projectId?: string;
  authorAgentId?: string;
  sourceRef?: string;
  packageDir?: string;
  hasCustomView: boolean;
  uiKind?: "a2ui" | "schema" | "webview";
  pluginSlug?: string;
  pluginToolSlug?: string;
  keywords?: string[];
  triggers?: MicroToolTriggerIntent[];
  defaultWindowSize?: { width: number; height: number };
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  permissions: string[];
  contextRules?: AgentContextRules;
  showInLauncher: boolean;
  enabled: boolean;
  humanRunCount: number;
  agentRunCount: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ToolEmbedRecord {
  id: string;
  toolId: string;
  title?: string;
  subtitle?: string;
  projectId?: string;
  input: Record<string, unknown>;
  fallbackMarkdown?: string;
  createdAt: number;
}

export interface ToolRegistryInput {
  materialInput?: import("./material-input.ts").MaterialInput;
  recommendation?: import("./tool-recommendation.ts").ToolRecommendation;
  id?: string;
  slug: string;
  title: string;
  description?: string;
  sourceKind: ToolSourceKind;
  version?: string;
  /** Old clients may send scope fields. The registry ignores them. */
  scopeMode?: ToolScopeMode;
  projectId?: string | null;
  authorAgentId?: string;
  sourceRef?: string;
  packageDir?: string;
  hasCustomView?: boolean;
  uiKind?: "a2ui" | "schema" | "webview";
  pluginSlug?: string;
  pluginToolSlug?: string;
  keywords?: string[];
  triggers?: MicroToolTriggerIntent[];
  defaultWindowSize?: { width: number; height: number };
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  permissions?: string[];
  contextRules?: AgentContextRules;
  showInLauncher?: boolean;
  enabled?: boolean;
}

export interface BuiltinToolSyncItem {
  id: string;
  title: string;
  description?: string;
  hasCustomView?: boolean;
  keywords?: string[];
  triggers?: MicroToolTriggerIntent[];
  defaultWindowSize?: { width: number; height: number };
  inputSchema?: Record<string, unknown>;
  permissions?: string[];
  enabled?: boolean;
}

export interface ToolRunResult {
  toolId: string;
  slug: string;
  actor: "human" | "agent";
  output: unknown;
  artifacts: (Artifact & { previewLink?: string })[];
  a2ui?: import("./a2ui.ts").A2UIResponse;
  viewHtml?: string;
  durationMs: number;
}

export interface MicroToolExecPolicy {
  scripts?: string[];
  commands?: string[];
  timeoutMs?: number;
}

export interface ToolDataInfo {
  toolId: string;
  slug: string;
  dataDir: string;
  exists: boolean;
  bytes: number;
  fileCount: number;
  quotaBytes: number;
}

export interface ToolExportResult {
  toolId: string;
  slug: string;
  format: "keyline.ktool.v2";
  filename: string;
  archiveBase64: string;
  fileCount: number;
  sizeBytes: number;
}

export interface KtoolImportPreview {
  materialInput?: import("./material-input.ts").MaterialInput;
  recommendation?: import("./tool-recommendation.ts").ToolRecommendation;
  format: "ktool-zip-v2" | "ktool-json-v1" | "directory";
  id: string;
  slug: string;
  title: string;
  description: string;
  version: string;
  author?: string;
  ui?: "a2ui" | "schema";
  entry: string;
  permissions: string[];
  exec?: MicroToolExecPolicy;
  os?: ("macos" | "windows" | "linux")[];
  keywords?: string[];
  fileCount: number;
  totalBytes: number;
  hasChecksums: boolean;
  checksumVerified: boolean;
  iconDataUrl?: string;
  isUpgrade: boolean;
  existingVersion?: string;
  riskLevel: "standard" | "elevated";
}

export interface ExtensionCommandDescriptor {
  id: string;
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  sideEffect: "read" | "write";
  runtime: "sandbox" | "web";
  attachmentArguments?: string[];
}

export type MatterDocumentKind = "review" | "spec" | "doc";
export type MatterDocumentFormat = "markdown" | "text" | "json";
/**
 * Versioned document lifecycle status.
 * Active documents use `"draft"` or `"archived"`; legacy `"proposed" | "approved" | "changes_requested"`
 * values are retained for additive backwards compatibility only and normalize to `"draft"`.
 */
export type MatterDocumentStatus = "draft" | "proposed" | "approved" | "changes_requested" | "archived";

export type CloudSpaceRole = "owner" | "admin" | "member";

export interface Organization {
  id: string;
  slug: string;
  name: string;
  mission: string;
  icon?: string;
  color?: string;
  workspaceDir?: string;
  stateDir?: string;
  memberCount?: number;
  activeMatterCount?: number;
  cloudSpaceId?: string;
  cloudServerUrl?: string;
  cloudSpaceRole?: CloudSpaceRole;
  cloudMemberCount?: number;
  cloudSpaceDetached?: boolean;
  cloudSpaceSyncedAt?: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OrganizationInput {
  id?: string;
  slug?: string;
  name: string;
  mission?: string;
  icon?: string;
  color?: string;
  activate?: boolean;
}

export interface TaskProject {
  id: string;
  orgId: string;
  /** Cross-device stable logical identifier for this Space (synced across devices). */
  spaceKey?: string;
  /** Safe folder slug under `<orgWorkspaceDir>/projects/<slug>/`. */
  slug?: string;
  name: string;
  description: string;
  /** Live 1-line summary derived from the space's AGENTS.md (falls back to legacy description). */
  summary?: string;
  /** Legacy / synced standing space conventions (superseded by space `AGENTS.md`). */
  instructions?: string;
  /** Visual icon identifier for the Space (e.g. "folder", "code", "file-text", "store"). */
  icon: string;
  /** Optional explicit Wiki root directory. When omitted, defaults to managed `<orgWorkspaceDir>/projects/<slug>/`. */
  wikiDir?: string;
  /** Pinned local directory or file paths automatically referenced by tasks in this space. */
  referencePaths?: string[];
  /** Optional associated websites/URL prefixes (e.g. "github.com/org/superun") for desktop context auto-matching. */
  contextUrls?: string[];
  /** Space-scoped skill IDs injected only when working inside this Space. */
  skillIds?: string[];
  /** Legacy MatterDocument IDs promoted into this space's shared reference library. */
  pinnedDocIds?: string[];
  /** Cross-space reference mode: `'self'` (focused) or `'linked'` (read-only linked spaces & external channels). */
  contextScopeMode: "self" | "linked";
  /** Linked peer Space IDs allowed for read-only reference when `contextScopeMode === 'linked'`. */
  linkedProjectIds?: string[];
  /** Linked peer External Channel IDs allowed for read-only reference when `contextScopeMode === 'linked'`. */
  linkedChannelIds?: string[];
  /** Optional per-space default runtime provider override (inherits global partner engine when omitted). */
  runtimeProviderId?: string;
  /** Optional per-space runtime override (model, reasoningEffort, etc.). */
  runtimeOverride?: Record<string, unknown>;
  color: string;
  defaultCwd?: string;
  archived: boolean;
  sortOrder: number;
  activeMatterCount?: number;
  totalMatterCount?: number;
  /** Live runtime hint: true while the background Wiki Curator is updating this space's Wiki. */
  wikiCurating?: boolean;
  /** Live runtime monotonic revision (ms timestamp) bumped whenever this space's Wiki files mutate. */
  wikiRevision?: number;
  createdAt: number;
  updatedAt: number;
}

export interface TaskProjectInput {
  id?: string;
  orgId?: string;
  spaceKey?: string;
  slug?: string;
  name: string;
  description?: string;
  instructions?: string | null;
  icon?: string;
  wikiDir?: string | null;
  referencePaths?: string[];
  contextUrls?: string[];
  skillIds?: string[];
  pinnedDocIds?: string[];
  contextScopeMode?: "self" | "linked";
  linkedProjectIds?: string[];
  linkedChannelIds?: string[];
  runtimeProviderId?: string | null;
  runtimeOverride?: Record<string, unknown> | null;
  color?: string;
  defaultCwd?: string | null;
  archived?: boolean;
  sortOrder?: number;
}

export interface SpaceDeviceBinding {
  spaceKey: string;
  deviceId: string;
  projectId: string;
  localCwd?: string;
  localWikiDir?: string;
  localReferencePaths?: string[];
  allowRemoteExec: boolean;
  execPolicy?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  updatedAt: number;
}

export interface SpaceDeviceBindingInput {
  spaceKey: string;
  deviceId?: string;
  projectId?: string;
  localCwd?: string | null;
  localWikiDir?: string | null;
  localReferencePaths?: string[] | null;
  allowRemoteExec?: boolean;
  execPolicy?: Record<string, unknown> | null;
  capabilities?: Record<string, unknown> | null;
}

export interface SpacePeerNodeSummary {
  deviceId: string;
  deviceName: string;
  os?: string;
  arch?: string;
  online: boolean;
  isCurrentDevice?: boolean;
  allowRemoteExec: boolean;
  hasLocalCwd: boolean;
  publicKey?: string;
  publicKeyFingerprint?: string;
  activePeerCalls?: number;
  queuedPeerJobs?: number;
  engines?: string[];
  toolchains?: string[];
  lastSeenAt?: number;
}

export interface TaskTargetNodeSpec {
  nodeId?: string;
  os?: "darwin" | "win32" | "linux";
  arch?: string;
  toolchains?: string[];
  requireRemoteExec?: boolean;
  queueIfOffline?: boolean;
}

export interface ActiveSpacePeerCall {
  callId: string;
  callerDeviceId: string;
  callerDeviceName: string;
  spaceKey: string;
  spaceName: string;
  method: string;
  summary: string;
  startedAt: number;
}

export type SpacePeerAuditVerdict =
  | "allowed"
  | "approved"
  | "denied_auth"
  | "denied_signature"
  | "denied_policy"
  | "denied_path"
  | "denied_approval"
  | "aborted"
  | "error";

export interface SpacePeerAuditLogRecord {
  id: string;
  callerDeviceId: string;
  callerDeviceName: string;
  spaceKey: string;
  rootTaskId?: string;
  method: string;
  summary: string;
  verdict: SpacePeerAuditVerdict;
  exitCode?: number | null;
  durationMs?: number | null;
  errorMessage?: string;
  createdAt: number;
}

export type SpacePeerQueueStatus =
  | "queued"
  | "dispatching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

export interface SpacePeerQueuedJob {
  id: string;
  orgId?: string;
  projectId?: string;
  spaceKey: string;
  rootTaskId?: string;
  taskId?: string;
  channelId?: string;
  idempotencyKey?: string;
  targetDeviceId?: string;
  targetCondition?: TaskTargetNodeSpec;
  method: string;
  payload: Record<string, unknown>;
  status: SpacePeerQueueStatus;
  attempts: number;
  maxAttempts: number;
  expiresAt: number;
  dispatchedDeviceId?: string;
  result?: Record<string, unknown>;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface SpacePeerQueuedJobInput {
  orgId?: string;
  projectId?: string;
  spaceKey: string;
  rootTaskId?: string;
  taskId?: string;
  channelId?: string;
  idempotencyKey?: string;
  targetDeviceId?: string;
  targetCondition?: TaskTargetNodeSpec;
  method: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  ttlMs?: number;
}

export interface SpacePeerExecResult {
  ok: boolean;
  nodeId: string;
  nodeName: string;
  os: string;
  spaceKey: string;
  relCwd: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated?: boolean;
  redactedCount: number;
  status: "completed" | "failed" | "running" | "timed_out" | "aborted" | "queued";
  jobId?: string;
  queueJobId?: string;
}

export interface SpacePeerReadResult {
  ok: boolean;
  nodeId: string;
  spaceKey: string;
  relPath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  truncated?: boolean;
  redactedCount: number;
}

export interface SpacePeerCaptureResult {
  ok: boolean;
  nodeId: string;
  spaceKey: string;
  kind: "file" | "browser_screenshot";
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  dataBase64?: string;
  artifactId?: string;
  relPath?: string;
  redactedCount?: number;
}

export type ProjectWikiEntrySource = "wiki" | "repo_agents" | "reference";
export type ProjectWikiFileKind = "markdown" | "text" | "asset";

export interface ProjectWikiNode {
  name: string;
  relativePath: string;
  kind: "file" | "dir";
  source: ProjectWikiEntrySource;
  rootKey: string;
  fileKind?: ProjectWikiFileKind;
  mimeType?: string;
  title?: string;
  size?: number;
  updatedAt?: number;
  readonly?: boolean;
  children?: ProjectWikiNode[];
}

export interface ProjectWikiSavedFile {
  projectId: string;
  rootKey: string;
  source: ProjectWikiEntrySource;
  relativePath: string;
  absolutePath: string;
  name: string;
  fileKind: ProjectWikiFileKind;
  mimeType: string;
  size: number;
  updatedAt: number;
  wikiLink: string;
  currentRevision?: number;
}

export interface ProjectWikiReferenceGroup {
  rootKey: string;
  label: string;
  displayPath: string;
  exists: boolean;
  isFile: boolean;
  nodes: ProjectWikiNode[];
}

export interface ProjectWikiLegacyPinnedDoc {
  id: string;
  title: string;
  docKey: string;
  kind: MatterDocumentKind;
  updatedAt: number;
  rootTaskId?: string;
}

export interface ProjectWikiTreeResult {
  projectId: string;
  wikiRootPath: string;
  isCustomWikiDir: boolean;
  defaultCreatePrefix: string;
  agentsFileExists: boolean;
  agentsUpdatedAt?: number;
  repoAgentsFile: {
    rootKey: string;
    relativePath: string;
    displayPath: string;
    updatedAt?: number;
    size?: number;
  } | null;
  wikiNodes: ProjectWikiNode[];
  referenceGroups: ProjectWikiReferenceGroup[];
  legacyPinnedDocs: ProjectWikiLegacyPinnedDoc[];
}

export type WikiActorType =
  | "user"
  | "agent"
  | "curator"
  | "signal_flow"
  | "external"
  | "sync"
  | "rollback"
  | "gardening";

export type WikiTrustLevel = 1 | 2 | 3;

export type WikiFileChangeOp = "create" | "update" | "rename" | "delete";

export type WikiWriteMode = "replace" | "upsert_section" | "append_bullets";

export interface WikiMutationProvenance {
  actorType: WikiActorType;
  actorId?: string;
  trustLevel?: WikiTrustLevel;
  matterId?: string;
  taskId?: string;
  runId?: string;
  approvalId?: string;
  rollbackOfSeq?: number;
  reason?: string;
}

export interface WikiFileChangeRecord {
  id: string;
  revisionId: string;
  projectId: string;
  seq: number;
  relativePath: string;
  oldPath?: string;
  op: WikiFileChangeOp;
  fileKind: ProjectWikiFileKind;
  prevBlobHash?: string;
  nextBlobHash?: string;
  affectedHeadings: string[];
  linesAdded: number;
  linesRemoved: number;
  byteSize: number;
  createdAt: number;
}

export interface WikiRevisionRecord {
  id: string;
  projectId: string;
  seq: number;
  actorType: WikiActorType;
  actorId?: string;
  trustLevel: WikiTrustLevel;
  matterId?: string;
  taskId?: string;
  runId?: string;
  approvalId?: string;
  rollbackOfSeq?: number;
  reason: string;
  createdAt: number;
  changes: WikiFileChangeRecord[];
}

export interface WikiFileHeadRecord {
  projectId: string;
  relativePath: string;
  latestSeq: number;
  latestBlobHash?: string;
  deleted: boolean;
  trustLevel: WikiTrustLevel;
  lockedHeadings: string[];
  updatedAt: number;
}

export interface WikiTraceHit {
  relativePath: string;
  seq: number;
  changeKind: "introduced" | "modified" | "removed";
  actorType: WikiActorType;
  actorId?: string;
  trustLevel: WikiTrustLevel;
  matterId?: string;
  taskId?: string;
  reason: string;
  createdAt: number;
  matchedHeading?: string;
  excerpt: string;
}

export interface WikiTrustConflict {
  relativePath: string;
  currentSeq: number;
  currentTrustLevel: WikiTrustLevel;
  attemptedTrustLevel: WikiTrustLevel;
  conflictedHeadings: string[];
  reason: string;
  unifiedDiff: string;
}

export interface WikiHealthAuditReport {
  projectId: string;
  latestSeq: number;
  totalTrackedDocs: number;
  revisionsSinceLastGardening: number;
  lockedL3Docs: number;
  lockedL3Headings: number;
  brokenLinks: Array<{ sourcePath: string; targetRef: string }>;
  duplicateHeadings: Array<{ heading: string; paths: string[] }>;
  staleDocs: Array<{ relativePath: string; lastSeq: number; updatedAt: number; ageDays: number }>;
  bloatedDocs?: Array<{
    relativePath: string;
    byteSize: number;
    sectionCount: number;
    bulletCount: number;
  }>;
  similarHeadingGroups?: Array<{
    relativePath: string;
    headings: string[];
  }>;
  needsGardening?: boolean;
  recommendations: string[];
}

export interface ProjectWikiDocument {
  projectId: string;
  rootKey: string;
  source: ProjectWikiEntrySource;
  relativePath: string;
  absolutePath: string;
  title: string;
  content: string;
  readonly: boolean;
  updatedAt: number;
  size: number;
  currentRevision?: number;
  trustLevel?: WikiTrustLevel;
  lockedHeadings?: string[];
  revisionMeta?: WikiRevisionRecord;
}

export interface FulltextWikiHit {
  projectId: string;
  projectName: string;
  projectColor: string;
  rootKey: string;
  relativePath: string;
  title: string;
  snippet: string;
  updatedAt: number;
}

export interface MatterDocument {
  id: string;
  orgId?: string;
  channelId?: string;
  rootTaskId?: string;
  docKey: string;
  title: string;
  kind: MatterDocumentKind;
  format: MatterDocumentFormat;
  content: string;
  contentDeferred?: boolean;
  status: MatterDocumentStatus;
  authorType: "user" | "agent" | "system";
  authorAgentId?: string;
  sourceRunId?: string;
  currentRevision: number;
  createdAt: number;
  updatedAt: number;
}

export interface MatterDocumentInput {
  id?: string;
  orgId?: string;
  channelId?: string;
  rootTaskId?: string;
  docKey: string;
  title: string;
  kind?: MatterDocumentKind;
  format?: MatterDocumentFormat;
  content: string;
  status?: MatterDocumentStatus;
  authorType?: "user" | "agent" | "system";
  authorAgentId?: string;
  sourceRunId?: string;
  summary?: string;
  baseRevision?: number;
}

export interface MatterDocumentRevision {
  id: string;
  documentId: string;
  revision: number;
  content: string;
  summary: string;
  authorType: "user" | "agent" | "system";
  authorAgentId?: string;
  createdAt: number;
}

export type InboxItemKind = "decision" | "matter_completed" | "staged_action";

export interface InboxItem {
  id: string;
  kind: InboxItemKind;
  title: string;
  summary: string;
  status: "pending" | "resolved";
  channelId?: string;
  rootTaskId?: string;
  agentId?: string;
  approval?: ApprovalRequest;
  document?: MatterDocument;
  matter?: MatterSummary;
  stagedAction?: StagedActionRecord;
  createdAt: number;
  updatedAt: number;
}

export interface ToolDraftRecord {
  id: string;
  targetToolId?: string;
  rootTaskId?: string;
  authorAgentId: string;
  title: string;
  description: string;
  stagingDir: string;
  manifest: Record<string, unknown>;
  testReport?: Record<string, unknown>;
  status: ToolDraftStatus;
  approvalId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface McpServerRecord {
  id: string;
  name: string;
  transport: McpServerTransport;
  command?: string;
  args: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  envKeys: string[];
  requireApprovalOnWrite: boolean;
  enabled: boolean;
  status: string;
  lastSyncedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface McpServerInput {
  id?: string;
  name: string;
  transport: McpServerTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  requireApprovalOnWrite?: boolean;
  enabled?: boolean;
}

export interface UsageLedgerRecord {
  id: string;
  runId?: string;
  rootTaskId?: string;
  agentId?: string;
  toolId?: string;
  providerId?: string;
  inputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
  createdAt: number;
}

export interface RuntimeProviderRecord {
  id: string;
  name: string;
  kind: RuntimeKind;
  preset?: RuntimePreset;
  command?: string;
  config: Record<string, unknown>;
  available: boolean;
  detectedVersion?: string;
  lastCheckedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface RuntimeProviderInput {
  id?: string;
  name: string;
  kind: RuntimeKind;
  preset?: RuntimePreset;
  command?: string;
  config?: Record<string, unknown>;
  available?: boolean;
  detectedVersion?: string;
  lastCheckedAt?: number;
}

export type RuntimeSlotAuthMode = "default" | "oauth_isolated" | "api_key" | "custom_env";

export type RuntimeSlotRole = "active" | "fallback_only" | "disabled";

export type RuntimeRotationStrategy = "smart_balance" | "fill_then_next" | "round_robin" | "off";

export interface RuntimeSlotMeta {
  slotLabel?: string;
  authMode: RuntimeSlotAuthMode;
  isolatedDir?: string;
  isolationEnvVar?: string;
  poolRole: RuntimeSlotRole;
  poolOrder?: number;
  env: Record<string, string>;
}

export interface RuntimePresetPoolPolicy {
  strategy: RuntimeRotationStrategy;
  /** Keep an active multi-turn conversation pinned to its current healthy slot to preserve CLI resume & prompt cache. */
  stickySession: boolean;
  /** Remaining quota threshold (%) below which a slot is deprioritized in smart_balance / fill_then_next. */
  lowQuotaThresholdPct: number;
  /** Default cooldown duration (minutes) when a rate-limit error does not report an explicit reset timestamp. */
  defaultCooldownMinutes: number;
}

export interface RuntimeFailoverTarget {
  /** Target engine key (`preset:<preset>` or `id:<providerId>`). May equal the main engine key for same-engine model fallback. */
  engineKey: string;
  /** Target model ID on that engine. Omitted means the engine's default model (cross-engine only). */
  model?: string;
}

export interface RuntimeEngineFailoverRule {
  /** Stable identifier for the rule. */
  id: string;
  /**
   * Source model IDs on this main engine that trigger this rule.
   * Empty array means catch-all (all models not matched by a more specific rule).
   */
  sourceModels: string[];
  /** Ordered backup `(engineKey, model)` targets (may include this engine itself or other engines). */
  backups: RuntimeFailoverTarget[];
  /** Prefer backups at or below this remaining percentage (0–99). Zero disables early switching. */
  reservePercent: number;
  /** Manually route matching new runs to this backup target until automatic routing is restored. */
  preferredBackup?: RuntimeFailoverTarget;
}

export interface RuntimeEngineFailoverPolicy {
  /** Model-scoped failover rules for this main engine (canonical format). */
  rules?: RuntimeEngineFailoverRule[];
  /** Legacy compatibility fields mirrored from rules when representable. */
  backupEngineKeys: string[];
  /** Model IDs keyed by backup engine. Missing entries use that engine's default. */
  backupModels?: Record<string, string>;
  /** Prefer backups at or below this remaining percentage. Zero disables early switching. */
  reservePercent: number;
  /** Manually route new runs to this backup until automatic routing is restored. */
  preferredEngineKey?: string;
}

export interface RuntimePoolSettings {
  byPreset: Record<string, RuntimePresetPoolPolicy>;
  failoverByEngine?: Record<string, RuntimeEngineFailoverPolicy>;
}

export interface RuntimePoolSlotRuntimeState {
  providerId: string;
  inFlight: number;
  cooldownUntil?: number;
  status: "ok" | "warning" | "rate_limited" | "unavailable";
  detail?: string;
  maxUsedPercent?: number;
  managedInstall?: boolean;
}

export interface RuntimePoolStateResponse {
  settings: RuntimePoolSettings;
  slotStates: Record<string, RuntimePoolSlotRuntimeState>;
  dismissedPresets?: string[];
}

export interface RuntimeSlotCreateInput {
  preset: RuntimePreset;
  slotLabel: string;
  authMode: Exclude<RuntimeSlotAuthMode, "default">;
  poolRole?: RuntimeSlotRole;
  command?: string;
  model?: string;
  env?: Record<string, string>;
}

export interface RuntimeSlotUpdateInput {
  providerId: string;
  slotLabel?: string;
  poolRole?: RuntimeSlotRole;
  poolOrder?: number;
  command?: string;
  model?: string | null;
  /** Patch env values: string sets/updates, null removes key. Omitted keys stay untouched. */
  envPatch?: Record<string, string | null>;
}

export type RuntimePackageManager = "npm" | "pypi" | "homebrew" | "script" | "app";

export interface RuntimePackageSpec {
  manager: RuntimePackageManager;
  packageName?: string;
  installFlags?: readonly string[];
  scriptUrl?: string;
}

export type RuntimeLoginMode = "browser_oauth" | "device_or_qr" | "tui_fallback";

export interface RuntimeAuthSpec {
  mode: RuntimeLoginMode;
  statusArgs?: readonly string[];
  loginArgs?: readonly string[];
  qrLoginArgs?: readonly string[];
  /** Non-interactive CLI logout command arguments (e.g. ["logout"], ["auth", "logout"]). */
  logoutArgs?: readonly string[];
  /** Fallback CLI logout arguments when `logoutArgs` exits non-zero across CLI versions. */
  fallbackLogoutArgs?: readonly string[];
  /** Interactive command opened in terminal when non-interactive logout is unavailable. */
  logoutTerminalCommand?: string;
  hint: string;
  terminalCommand: string;
}

export interface RuntimeLogoutResult {
  providerId: string;
  preset?: RuntimePreset;
  loggedOut: boolean;
  requiresTerminal?: boolean;
  terminalCommand?: string;
  clearedIsolatedDir?: boolean;
  detail?: string;
}

export type RuntimeAuthStatus = "authenticated" | "unauthenticated" | "unknown";

export interface RuntimeAuthStateInfo {
  providerId: string;
  preset?: RuntimePreset;
  status: RuntimeAuthStatus;
  detail?: string;
  checkedAt: number;
}

export type RuntimeQuotaCoverage = "live_quota" | "stream_quota" | "official_plan" | "local_only";

export type RuntimeBillingMode = "subscription" | "api_key" | "enterprise" | "free" | "mixed" | "unknown";

export interface RuntimeQuotaWindow {
  /** Native units for providers that publish exact counters. */
  limit?: number;
  remaining?: number;
  used?: number;
  id: string;
  group?: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowMinutes?: number;
  resetsAt?: number;
  status?: "ok" | "warning" | "limit_reached";
}

export interface RuntimeLocalUsageSummary {
  providerId: string;
  todayRuns: number;
  todayInputTokens: number;
  todayOutputTokens: number;
  todayEstimatedCostUsd: number;
  monthRuns: number;
  monthInputTokens: number;
  monthOutputTokens: number;
  monthEstimatedCostUsd: number;
  lastUsedAt?: number;
}

export interface RuntimeRateLimitAlert {
  untilRefresh?: boolean;
  message: string;
  detectedAt: number;
  resetsAt?: number;
}

export type CodexQuotaAccess = "credits" | "included_only" | "blocked";

export interface KeylinePrepaidSummary {
  balanceTokens: number;
  balanceCny: number;
  paidTokens: number;
  paidCny: number;
  bonusTokens: number;
  bonusCny: number;
  expiringBonusTokens: number;
  nextBonusExpiresAt: number | null;
}

export interface KeylineFreeAllowanceSummary {
  enabled: boolean;
  limitTokens: number;
  usedTokens: number;
  remainingTokens: number;
  remainingPercent: number;
  resetPeriodDays: number;
  resetsAt: number | null;
}

export interface RuntimeQuotaSnapshot {
  /** Account usage only. Never included in quota or backup thresholds. */
  todayModelRequests?: number;
  modelCatalog?: RuntimeModelCatalog;
  prepaid?: KeylinePrepaidSummary;
  freeAllowance?: KeylineFreeAllowanceSummary;
  providerId: string;
  preset?: RuntimePreset;
  coverage: RuntimeQuotaCoverage;
  source: string;
  billingMode: RuntimeBillingMode;
  planLabel?: string;
  accountLabel?: string;
  windows: RuntimeQuotaWindow[];
  creditsBalance?: string;
  codexQuotaAccess?: CodexQuotaAccess;
  limitReached?: boolean;
  rateLimitAlert?: RuntimeRateLimitAlert;
  usagePageUrl?: string;
  note?: string;
  localUsage: RuntimeLocalUsageSummary;
  checkedAt: number;
  error?: string;
}

export interface RuntimeUpdateInfo {
  providerId: string;
  preset: RuntimePreset;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  canAutoUpgrade: boolean;
  manager?: RuntimePackageManager;
  checkedAt: number;
  error?: string;
}

export interface ManagedNpmFailure {
  kind: "network" | "authentication" | "certificate" | "package" | "other";
  registryHost?: string;
}

export interface RuntimeInstallJob {
  jobId: string;
  preset: RuntimePreset;
  providerId: string;
  name: string;
  action: "install" | "upgrade";
  manager: RuntimePackageManager;
  installScope?: "global" | "managed";
  commandLine: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  logs: string[];
  startedAt: number;
  finishedAt?: number;
  installedPath?: string;
  detectedVersion?: string;
  error?: string;
  npmFailure?: ManagedNpmFailure;
}

export interface RuntimeLoginJob {
  jobId: string;
  preset: RuntimePreset;
  providerId: string;
  name: string;
  mode: RuntimeLoginMode;
  commandLine: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  authUrl?: string;
  /** This CLI launches the browser itself. The URL is for manual reopening only. */
  opensBrowser?: boolean;
  deviceCode?: string;
  qrDataUrl?: string;
  logs: string[];
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

export interface AgentMofliSurfaceStyle {
  gradient?: {
    kind: "linear" | "radial";
    angle?: number;
    center?: { x: number; y: number };
    radius?: number;
    stops: Array<{ offset: number; color: string }>;
  };
  params?: {
    detail?: number;
    fluff?: number;
    sheen?: number;
    shading?: number;
    outlineWidth?: number;
    outlineColor?: string;
  };
}

export interface AgentMofliConfig {
  version: 1;
  skin: {
    version: 1;
    id: string;
    name: string;
    rig: string;
    colors: Record<string, string>;
    variants?: Record<string, string>;
    surface?: AgentMofliSurfaceStyle;
    rigConfig?: Record<string, number>;
    markings?: Array<{
      id: string;
      slot: string;
      color: string;
      opacity: number;
      points: Array<{ x: number; y: number }>;
      mode?: "fill" | "stroke";
      width?: number;
    }>;
    design?: unknown;
  };
  rigConfig: Record<string, number>;
  pose: Record<string, number>;
  attachments: Array<{
    id: string;
    type: string;
    version: 1;
    parameters?: Record<string, number>;
    color?: string;
  }>;
  /** Optional inline pure-JSON DeclarativeAttachmentData entries imported from a Mofli CreatureBundle. */
  customAttachments?: Array<Record<string, unknown>>;
}

export interface AgentAvatar {
  icon: string;
  color?: string;
  /** Optional Mofli v1 interactive SVG pet configuration for this partner. */
  mofli?: AgentMofliConfig | null;
}

export interface AgentMcpServerConfig {
  id: string;
  name?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  enabled?: boolean;
}

export interface AgentMcpPolicy {
  team: boolean;
  artifacts: boolean;
  memoryRead: boolean;
  memoryWrite: boolean;
  extensions: boolean;
  /** Allows creating/updating partners, shared skills, and shared MCP servers. Auto-enabled on the workspace's first partner preset. */
  partnerAdmin?: boolean;
  /** Shared external MCP server IDs from Keyline's `mcp_servers` catalog bound to this partner. */
  serverIds?: string[];
  /** Optional inline server overrides (merged with shared `serverIds` at runtime). */
  servers?: AgentMcpServerConfig[];
}

export type SkillRequiresOs = "darwin" | "win32" | "linux";

export interface SkillRequires {
  os?: SkillRequiresOs[];
  bins?: string[];
  connectors?: string[];
  spaceBound?: boolean;
}

export type SkillAvailabilityStatus = "active" | "reference_only" | "hidden";

export interface SkillAvailabilityResult {
  status: SkillAvailabilityStatus;
  missingOs?: SkillRequiresOs[];
  missingBins?: string[];
  missingConnectors?: string[];
  missingSpaceBinding?: boolean;
  reason?: string;
}

export interface DeviceCapabilitySnapshot {
  os: string;
  arch: string;
  engines: string[];
  connectors: string[];
  binsCache: Record<string, boolean>;
  toolchains: string[];
  probedAt: number;
}

export interface SkillPackageFile {
  relativePath: string;
  size: number;
  kind: "skill_doc" | "script" | "reference" | "asset" | "other";
  executable?: boolean;
}

export interface SkillResourceSummary {
  scripts: number;
  references: number;
  assets: number;
  other: number;
}

export interface SkillPackageFileContent {
  id: string;
  relativePath: string;
  size: number;
  isBinary: boolean;
  content: string;
  offset: number;
  nextOffset: number | null;
}

export interface LocalDiscoveredSkill {
  id: string;
  name: string;
  description: string;
  sourceDir: string;
  packageDir: string;
  sourcePath: string;
  markdown: string;
  fileCount: number;
  resourceSummary: SkillResourceSummary;
}

export interface SkillUpstreamSource {
  kind: "github" | "git" | "skillhub";
  repoUrl: string;
  repoSlug?: string;
  ref: string;
  subpath: string;
  installedTreeSha: string;
  installedCommitSha: string;
  installedCommitMessage?: string;
  installedUpdatedAt?: string;
  installedContentHash: string;
  installedAt: number;
  upstreamTreeSha?: string;
  upstreamCommitSha?: string;
  upstreamCommitMessage?: string;
  upstreamUpdatedAt?: string;
  lastCheckedAt?: number;
  lastCheckError?: string;
  license?: string;
  /** Populated when `kind === "skillhub"`. */
  skillhubSlug?: string;
  /** Installed semver string when `kind === "skillhub"`. */
  installedVersion?: string;
  /** Latest upstream semver string when `kind === "skillhub"`. */
  upstreamVersion?: string;
  updateAvailable: boolean;
  localModified: boolean;
}

export interface RemoteSkillCatalogEntry {
  id: string;
  name: string;
  description: string;
  sourceKind?: "github" | "git" | "skillhub";
  slug?: string;
  version?: string;
  downloads?: number;
  publisher?: string;
  securityStatus?: string;
  repoSlug?: string;
  repoUrl: string;
  ref: string;
  subpath: string;
  treeSha: string;
  license?: string;
  installed: boolean;
  updateAvailable: boolean;
  localModified?: boolean;
}

export interface RemoteSkillBrowseResult {
  sourceKind?: "github" | "git" | "skillhub";
  query?: string;
  total?: number;
  repoSlug?: string;
  repoUrl: string;
  ref: string;
  skillsRoot: string;
  items: RemoteSkillCatalogEntry[];
}

export interface SkillUpdateCheckResult {
  checkedCount: number;
  skippedCount: number;
  outdatedIds: string[];
  errors: { repoUrl: string; error: string }[];
  checkedAt: number;
}

export interface SkillSyncLocalConflict {
  localConflict: {
    id: string;
    name: string;
    upstreamCommitMessage?: string;
    upstreamUpdatedAt?: string;
  };
}

export interface SkillBatchSyncResult {
  updatedIds: string[];
  skippedLocalModified: { id: string; name: string }[];
  errors: { id: string; error: string }[];
}

export type AgentContextResource = "text" | "code" | "image" | "file" | "folder" | "url";

export interface AgentContextRules {
  enabled: boolean;
  resources: AgentContextResource[];
  extensions?: string[];
  keywords?: string[];
  /** Optional app names or bundle IDs where this capability should surface (empty = all apps). */
  apps?: string[];
  /** Optional URL/domain substrings where this capability should surface (empty = all URLs). */
  urlPatterns?: string[];
  actionLabel?: string;
  promptTemplate?: string;
}

export interface ActivityFeedItem {
  id: string;
  kind: "task" | "approval" | "review" | "mail";
  title: string;
  detail?: string;
  status: string;
  agentId?: string;
  channelId?: string;
  taskId?: string;
  createdAt: number;
}

export interface RuntimeModelOption {
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  /** Optional semantic capability tier advertised by Keyline-Cloud or runtime metadata. */
  tier?: "light" | "balanced" | "heavy";
  /** Native reasoning effort levels reported or supported by this model (`[]` means unsupported). */
  supportedReasoningEfforts?: ReasoningEffortLevel[];
  /** Native default reasoning effort reported by the model (e.g. Codex `defaultReasoningEffort`). */
  defaultReasoningEffort?: ReasoningEffortLevel;
  /** Optional upstream descriptions keyed by reasoning effort ID. */
  reasoningEffortDescriptions?: Record<string, string>;
  id: string;
  displayName: string;
  description?: string;
  isDefault?: boolean;
  /** Selection evidence when a catalog mixes discovered entries and suggestions. */
  availableForAutoSelection?: boolean;
}

export interface RuntimeModelCatalog {
  cloudDefault?: string;
  preferredModel?: string;
  providerId: string;
  source: "live_cli" | "local_config" | "builtin_catalog" | "preset" | "none";
  configuredDefault?: string;
  models: RuntimeModelOption[];
  note?: string;
}

export interface AgentProfile {
  id: string;
  orgId?: string;
  /** Stable cross-device canonical identity for the account's primary partner. */
  canonicalId?: string;
  /** Monotonic identity revision bumped whenever name/description/avatar/systemPrompt changes. */
  identityRevision?: number;
  /** True when created offline from a built-in default template before syncing with another device. */
  isUnboundDefault?: boolean;
  slug: string;
  name: string;
  description: string;
  avatar: AgentAvatar;
  runtimeProviderId: string;
  /** @deprecated Read for legacy protocol compatibility. Configure failover on the engine. */
  fallbackRuntimeProviderIds?: string[];
  runtimeOverride?: Record<string, unknown>;
  systemPrompt: string;
  defaultCwd?: string;
  workspacePolicy: WorkspacePolicy;
  skillIds: string[];
  extensionIds: string[];
  mcpPolicy: AgentMcpPolicy;
  memoryMode: AgentMemoryMode;
  executionSafetyMode?: ExecutionSafetyMode;
  reasoningEffort?: ReasoningEffortLevel;
  maxConcurrency: number;
  isBuiltin: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PartnerIdentitySnapshot {
  canonicalId: string;
  identityRevision: number;
  name: string;
  description: string;
  avatar: AgentAvatar;
  systemPrompt: string;
  updatedAt: number;
}

export interface PartnerIdentitySummary extends PartnerIdentitySnapshot {
  agentId: string;
  orgId?: string;
  isUnboundDefault: boolean;
  isCustomized: boolean;
  matterCount: number;
  directMessageCount: number;
}

export interface AgentProfileInput {
  id?: string;
  orgId?: string;
  canonicalId?: string;
  identityRevision?: number;
  isUnboundDefault?: boolean;
  slug?: string;
  name: string;
  description?: string;
  avatar?: AgentAvatar;
  runtimeProviderId?: string;
  /** @deprecated Read for legacy protocol compatibility. Configure failover on the engine. */
  fallbackRuntimeProviderIds?: string[];
  runtimeOverride?: Record<string, unknown>;
  systemPrompt?: string;
  defaultCwd?: string;
  workspacePolicy?: WorkspacePolicy;
  skillIds?: string[];
  extensionIds?: string[];
  mcpPolicy?: Partial<AgentMcpPolicy>;
  memoryMode?: AgentMemoryMode;
  executionSafetyMode?: ExecutionSafetyMode;
  reasoningEffort?: ReasoningEffortLevel;
  maxConcurrency?: number;
}

export interface ChannelGuardrails {
  maxReviewRounds: number;
  maxHops: number;
  taskTimeoutMs: number;
  /** Max continuous inactivity (no stdout/tool/stream updates) before declaring a stall. */
  taskIdleTimeoutMs?: number;
  maxParallelTasks: number;
}

export interface ChannelMember {
  channelId: string;
  agentId: string;
  role: ChannelRole;
  autoParticipate: boolean;
  addedAt: number;
}

export interface ChannelMemberInput {
  agentId: string;
  role: ChannelRole;
  autoParticipate?: boolean;
}

export interface Channel {
  id: string;
  orgId?: string;
  /** When set, this channel is a task-attached Side Chat (isolated from global Partner lists). */
  parentTaskId?: string;
  kind: ChannelKind;
  title: string;
  description: string;
  primaryAgentId?: string;
  defaultCwd?: string;
  guardrails: ChannelGuardrails;
  pinned: boolean;
  archived: boolean;
  members?: ChannelMember[];
  lastActivityAt: number;
  lastReplyAt?: number;
  lastViewedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChannelInput {
  id?: string;
  orgId?: string;
  parentTaskId?: string;
  kind: ChannelKind;
  title: string;
  description?: string;
  primaryAgentId?: string;
  defaultCwd?: string;
  guardrails?: Partial<ChannelGuardrails>;
  pinned?: boolean;
  members?: ChannelMemberInput[];
}

export interface ChannelSession {
  id: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  runtimeProviderId: string;
  externalSessionId: string;
  cwd: string;
  status: ChannelSessionStatus;
  systemContextDigest?: string;
  contextInputTokens?: number;
  contextWindowTokens?: number;
  contextTurnCount?: number;
  updatedAt: number;
}

export interface MemoryLearningReceipt {
  id: string;
  scope: string;
  scopeLabel: string;
  key: string;
  summary: string;
  agentId?: string;
  projectId?: string;
  rootTaskId?: string;
  createdAt: number;
  previousValue?: string | null;
  undone?: boolean;
}

export interface MailboxMessage {
  id: string;
  channelId: string;
  taskId?: string;
  rootTaskId?: string;
  fromAgentId?: string;
  toAgentId?: string;
  kind: MailboxKind;
  subject: string;
  body: string;
  artifactIds: string[];
  metadata?: Record<string, unknown>;
  readAt?: number;
  hopCount: number;
  createdAt: number;
}

export interface MailboxMessageInput {
  channelId: string;
  taskId?: string;
  rootTaskId?: string;
  fromAgentId?: string;
  toAgentId?: string;
  kind: MailboxKind;
  subject: string;
  body: string;
  artifactIds?: string[];
  metadata?: Record<string, unknown>;
  hopCount?: number;
}

export interface TaskReview {
  id: string;
  taskId: string;
  round: number;
  reviewerRuntimeProviderId?: string;
  reviewerModel?: string;
  reviewerLabel: string;
  reviewRunId?: string;
  verdict: ReviewVerdict;
  summary: string;
  issues: string[];
  createdAt: number;
  decidedAt?: number;
  acknowledgedAction?: "revise" | "accept" | null;
}

export interface ApprovalRequest {
  id: string;
  channelId: string;
  taskId?: string;
  rootTaskId?: string;
  runId?: string;
  agentId: string;
  actionKind: ApprovalActionKind;
  title: string;
  summary?: string;
  attempted?: string[];
  options?: DecisionOption[];
  chosenOptionId?: string;
  detail: Record<string, unknown>;
  status: ApprovalStatus;
  decisionNote?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface ApprovalRequestInput {
  channelId: string;
  taskId?: string;
  rootTaskId?: string;
  runId?: string;
  agentId: string;
  actionKind: ApprovalActionKind;
  title: string;
  summary?: string;
  attempted?: string[];
  options?: DecisionOption[];
  detail?: Record<string, unknown>;
}

export type SecretInputTargetKind =
  | "ephemeral_secret"
  | "tool_secret"
  | "keychain_generic"
  | "mcp_secret"
  | "connector_secret";

export interface SecretInputFieldSpec {
  id: string;
  label: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  targetKey?: string;
  mcpFieldKind?: "env" | "header";
}

export type SecretInputTarget =
  | {
      kind: "ephemeral_secret";
      purpose?: string;
      ttlSeconds: number;
    }
  | {
      kind: "tool_secret";
      toolId: string;
      toolSlug: string;
      toolTitle?: string;
      projectScope?: string;
    }
  | {
      kind: "keychain_generic";
      service: string;
      account: string;
    }
  | {
      kind: "mcp_secret";
      serverId: string;
      serverName?: string;
    }
  | {
      kind: "connector_secret";
      endpointId: string;
      credentialKey: string;
      platform: ConnectorPlatform;
      endpointLabel?: string;
    };

export interface SecretFulfilledMeta {
  targetKind: SecretInputTargetKind;
  savedFieldIds: string[];
  mcpEnvKeys?: string[];
  mcpHeaderKeys?: string[];
  connectorUpdatedKeys?: string[];
  ephemeralHandleId?: string;
  expiresInSeconds?: number;
  secretFiles?: Record<string, string>;
}

export interface ApprovalDecisionResult {
  status: "approved" | "rejected";
  chosenOptionId?: string;
  note?: string;
  /** True when the originating run had already ended before the user resolved this approval. */
  detached?: boolean;
  /** True when the originating run detached cleanly for a broker-backed planned restart (keep pending RPC open). */
  detachedForRestart?: boolean;
  rememberedPreference?: {
    scope: string;
    key: string;
    value: string;
  };
  secretFulfilled?: SecretFulfilledMeta;
}

export type QuickActionKind = "agent_prompt" | "extension" | "transform_copy";
export type QuickActionTransform = "strip_formatting" | "json_format" | "json_minify" | "url_decode" | "url_encode";
export type QuickActionAcceptsInput = "any" | "text" | "image" | "file" | "folder" | "none";
export type QuickActionRunMode = "chat" | "task";

export interface QuickAction {
  id: string;
  projectId?: string;
  title: string;
  description: string;
  kind: QuickActionKind;
  slashSlug?: string;
  defaultMode?: QuickActionRunMode;
  channelId?: string;
  promptTemplate?: string;
  autoSend: boolean;
  extensionId?: string;
  openInWindow: boolean;
  transform?: QuickActionTransform;
  showInLauncher: boolean;
  showInContext: boolean;
  acceptsInput: QuickActionAcceptsInput;
  /** Optional dot-prefixed file extensions (e.g. [".pdf", ".docx"]) when acceptsInput === "file". Empty/omitted matches all files. */
  acceptExtensions?: string[];
  /** Optional app names/aliases or bundle IDs limiting when this shortcut auto-surfaces in Flash/Launcher. */
  matchApps?: string[];
  /** Optional URL/domain substrings limiting when this shortcut auto-surfaces in Flash/Launcher. */
  matchUrlPatterns?: string[];
  pinned: boolean;
  sortOrder: number;
  isBuiltin: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface QuickActionInput {
  id?: string;
  projectId?: string | null;
  title: string;
  description?: string;
  kind: QuickActionKind;
  slashSlug?: string;
  defaultMode?: QuickActionRunMode;
  channelId?: string;
  promptTemplate?: string;
  autoSend?: boolean;
  extensionId?: string;
  openInWindow?: boolean;
  transform?: QuickActionTransform;
  showInLauncher?: boolean;
  showInContext?: boolean;
  acceptsInput?: QuickActionAcceptsInput;
  acceptExtensions?: string[];
  matchApps?: string[];
  matchUrlPatterns?: string[];
  pinned?: boolean;
  sortOrder?: number;
}

export type RunStatus = "running" | "completed" | "stopped" | "failed" | "interrupted";
export function hasFilteredReply(status: RunStatus, error?: string | null) {
  return status === "failed" && error?.trim().toLowerCase() === CONTENT_FILTER_REASON;
}
export type RunPhase = "thinking" | "tool" | "answer";
export type ToolStatus = "running" | "completed" | "failed";
export type SideEffect = "read" | "write" | "external";

export interface Artifact {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
  mediaProvenance?: ArtifactMediaProvenance;
}

export interface ExtensionHandoff {
  extensionId: string;
  title: string;
  input: string;
  image?: Artifact;
}

export type MessageOriginPlatform = ConnectorPlatform | "quick_dispatch";
export type MessageOriginSourceKind = ConnectorSourceKind | "quick_dispatch";

export interface MessageExternalOrigin {
  platform: MessageOriginPlatform;
  platformLabel: string;
  sourceKind: MessageOriginSourceKind;
  chatTitle?: string;
  senderName?: string;
  senderId?: string;
  isOwner?: boolean;
  externalChatId?: string;
  externalMessageId?: string;
  externalThreadId?: string;
  rootMessageId?: string;
  parentMessageId?: string;
  relayFromAgentName?: string;
  relayHop?: number;
  relayMaxHops?: number;
  handoffSummary?: string;
  quickActionId?: string;
  quickActionLabel?: string;
  sourceAppName?: string;
}

export interface ConversationMessage {
  id: string;
  runId: string;
  role: "user" | "assistant";
  text: string;
  attachments: Artifact[];
  createdAt: number;
  replyTo?: MessageReference;
  channelId?: string;
  senderType?: "user" | "agent" | "system";
  senderAgentId?: string;
  mentions?: string[];
  externalOrigin?: MessageExternalOrigin;
}

export interface MessageReference {
  id: string;
  role: ConversationMessage["role"];
  excerpt: string;
}

export interface ToolExecution {
  id: string;
  name: string;
  label?: string;
  status: ToolStatus;
  error?: string;
  input?: string;
  output?: string;
  outputDeferred?: true;
  startedAt?: number;
  finishedAt?: number;
  order?: number;
}

export interface ThinkingStep {
  id: number;
  startedAt: number;
  finishedAt?: number;
  detail?: string;
  order: number;
}

export interface RunUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  model?: string;
}

export interface LiveRunSummary {
  id: string;
  channelId: string;
  agentId: string;
  runtimeProviderId?: string;
  runtimeModel?: string;
  phase: RunPhase;
  kind: "chat" | "task";
  backgroundTaskId?: string;
  rootTaskId?: string;
  startedAt: number;
}

export interface RunTraceSegmentWindow {
  /** Exclusive lower timestamp bound (items must have timestamp > afterAt when set). */
  afterAt?: number;
  /** Inclusive upper timestamp bound (items must have timestamp <= untilAt when set). */
  untilAt?: number;
  /** True for the final/tail segment of a split run (captures running steps & steps without timestamps). */
  isTail?: boolean;
}

export interface Run {
  id: string;
  filteredReplyId?: string;
  status: RunStatus;
  error?: string;
  phase?: RunPhase;
  draftText?: string;
  createdAt: number;
  updatedAt: number;
  restartAfter?: number;
  backgroundTaskId?: string;
  taskId?: string;
  topicId?: string;
  channelId?: string;
  agentId?: string;
  runtimeKind?: RuntimeKind | "builtin_api" | "quick_dispatch" | "local_ocr";
  runtimeProviderId?: string;
  runtimeModel?: string;
  reasoningEffort?: ReasoningEffortLevel;
  externalSessionId?: string;
  workspacePath?: string;
  parentRunId?: string;
  cliLogCount?: number;
  traceCount?: number;
  /** Lightweight summary of deferred trace steps (commands, counts, active/failed labels, latest plan). */
  traceDigest?: RunTraceDigest;
  usage?: RunUsage;
  thinking?: ThinkingStep[];
  tools: ToolExecution[];
  /** Compact media-only tool rows hydrated for paged first-paint inline media beats. */
  mediaTools?: ToolExecution[];
  /** Optional chronological slice bounds when this Run represents a split mid-turn segment. */
  segmentWindow?: RunTraceSegmentWindow;
  artifacts: Artifact[];
  extensions?: ExtensionHandoff[];
}

export interface Memory {
  scope: string;
  key: string;
  value: string;
  source: string;
  updatedAt: number;
  kind?: MemoryKind;
  validUntil?: number | null;
  quote?: string | null;
}

export const MEMORY_KINDS = ["preference", "rule", "constraint", "fact", "goal", "situation"] as const;
export type MemoryKind = typeof MEMORY_KINDS[number];
export const MEMORY_TEMPORALITIES = ["ongoing", "recent", "unspecified"] as const;
export type MemoryTemporality = typeof MEMORY_TEMPORALITIES[number];

interface MemoryAttributes {
  kind: MemoryKind;
  temporality: MemoryTemporality;
  timeExpression: string | null;
  reportedAt: number;
  messageId: string | null;
  validUntil: number | null;
}

export interface MemoryGraphNode extends MemoryAttributes {
  id: string;
  scope: string;
  key: string;
  title: string;
  version: number;
  active: boolean;
}

export interface MemoryGraphLink {
  source: string;
  target: string;
  sourceVersion: number;
  targetVersion: number;
  kind: "caused_by" | "depends_on";
}

export interface MemoryGraph {
  nodes: MemoryGraphNode[];
  links: MemoryGraphLink[];
}

export interface MemoryGraphVersion extends Omit<Memory, "kind" | "validUntil" | "quote">, MemoryAttributes {
  version: number;
  validFrom: number | null;
  corrected: number;
  quote: string | null;
}

export interface ActiveAsyncCommandSummary {
  jobId: string;
  label: string;
  command: string;
  cwd: string;
  agentId: string;
  channelId: string;
  taskId?: string;
  rootTaskId?: string;
  startedAt: number;
  timeoutSec: number;
  logPath: string;
  outputBytes: number;
  wakeOnComplete: boolean;
  wakeNote?: string;
}

export interface ActiveAsyncSubagentStep {
  id: string;
  kind: "thinking" | "tool";
  name: string;
  label: string;
  status: "running" | "completed" | "failed";
  startedAt: number;
  finishedAt?: number;
  detail?: string;
}

export interface ActiveAsyncSubagentSummary {
  jobId: string;
  engine: string;
  providerId: string;
  providerName: string;
  providerPreset?: string;
  model?: string;
  tier?: "light" | "balanced" | "heavy";
  title: string;
  readOnly: boolean;
  status: "running";
  agentId: string;
  channelId: string;
  runId: string;
  taskId?: string;
  rootTaskId?: string;
  startedAt: number;
  timeoutSec: number;
  stepCount: number;
  activeLabel?: string;
  steps?: ActiveAsyncSubagentStep[];
  detachedFromSync?: boolean;
  wakeOnComplete: boolean;
  wakeNote?: string;
}

export type WakeupWatchKind =
  | "command_poll"
  | "http_poll"
  | "tool_poll"
  | "connector_event"
  | "file_event"
  | "webhook_signal"
  | "timer"
  | "matter_event";

export type WakeupWatchStatus =
  | "active"
  | "triggered"
  | "expired"
  | "failed"
  | "cancelled";

export type WakeupTriggerRole =
  | "primary"
  | "fallback"
  | "progress"
  | "prerequisite";

export type WakeupConvergenceMode =
  | "any"
  | "all"
  | "recurring";

export type WakeupTriggerStatus =
  | "active"
  | "satisfied"
  | "triggered"
  | "paused"
  | "cancelled"
  | "expired"
  | "failed";

export interface ActiveWakeupTriggerSummary {
  triggerId: string;
  legacyWatchId?: string;
  role: WakeupTriggerRole;
  kind: WakeupWatchKind;
  status: WakeupTriggerStatus;
  label: string;
  branchHint?: string;
  intervalSec?: number;
  maxTriggers: number;
  triggerCount: number;
  checkCount: number;
  consecutiveErrors: number;
  maxConsecutiveErrors: number;
  lastCheckedAt?: number;
  nextCheckAt?: number;
  lastTriggeredAt?: number;
  lastSummary?: string;
  lastOutputPreview?: string;
  lastError?: string;
  configSummary: string;
  signalUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export type WakeupMatchMode =
  | "exit_zero"
  | "exit_nonzero"
  | "regex_match"
  | "regex_not_match"
  | "output_change"
  | "status_ok"
  | "json_equals"
  | "on_non_empty"
  | "on_change";

export type WakeupTimeoutAction = "wake" | "expire";

export interface WakeupWatchConfig {
  command?: string;
  cwd?: string;
  probeTimeoutSec?: number;
  url?: string;
  method?: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  selector?: string;
  extractMode?: "text" | "html" | "links" | "json";
  toolId?: string;
  toolInput?: Record<string, unknown>;
  matchMode?: WakeupMatchMode;
  matchPattern?: string;
  matchFlags?: string;
  platform?: string;
  endpointId?: string;
  externalChatId?: string;
  chatTitleContains?: string;
  senderMatch?: string;
  textPattern?: string;
  includeLocalBots?: boolean;
  targetPath?: string;
  fileEventMode?: "exists" | "modified" | "new_file";
  extensions?: string[];
  globPattern?: string;
  signalToken?: string;
  wakeAt?: number;
  delaySec?: number;
  waitForMatterIds?: string[];
  waitMode?: "any" | "all";
}

export interface ActiveWakeupWatchSummary {
  watchId: string;
  groupId?: string;
  kind: WakeupWatchKind;
  status: WakeupWatchStatus;
  label: string;
  reason?: string;
  agentId: string;
  targetAgentId: string;
  channelId: string;
  taskId?: string;
  rootTaskId?: string;
  intervalSec?: number;
  maxTriggers: number;
  triggerCount: number;
  checkCount: number;
  consecutiveErrors: number;
  maxConsecutiveErrors: number;
  lastCheckedAt?: number;
  nextCheckAt?: number;
  lastTriggeredAt?: number;
  lastSummary?: string;
  lastOutputPreview?: string;
  lastError?: string;
  expiresAt?: number;
  onTimeout: WakeupTimeoutAction;
  cancelGroupOnTrigger: boolean;
  convergenceMode?: WakeupConvergenceMode;
  maxProgressWakeups?: number;
  progressWakeupCount?: number;
  triggers?: ActiveWakeupTriggerSummary[];
  wakePrompt: string;
  configSummary: string;
  signalUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Snapshot {
  channelId?: string;
  messages: ConversationMessage[];
  runs: Run[];
  memory: Memory[];
  hasEarlier: boolean;
  /** The cloud cache may hold only part of the conversation while its computer is offline. */
  historyLimited?: boolean;
  tasks?: BackgroundTask[];
  schedules?: TaskSchedule[];
  hasEarlierTasks?: boolean;
  nextTaskCursor?: string;
  activeTopicRun?: Run;
  latestTopicReply?: { runId: string; taskId: string };
  anchorTopicId?: string;
  activeAsyncCommands?: ActiveAsyncCommandSummary[];
  activeAsyncSubagents?: ActiveAsyncSubagentSummary[];
  activeWakeupWatches?: ActiveWakeupWatchSummary[];
  activeSpacePeerCalls?: ActiveSpacePeerCall[];
  presence?: PresenceStateSnapshot;
}

export type MatterTitleSource = "auto_pending" | "auto" | "user" | "explicit";

/** Editable data for a partner_creation reply. Saving still requires explicit confirmation. */
export interface PartnerCreationState {
  /** Normal task run that emitted this card. Older host-created drafts have no run. */
  replyRunId?: string;
  phase: "analyzing" | "checking_engine" | "generating" | "checking_draft" | "blocked" | "failed" | "draft" | "saving" | "saved" | "cancelled";
  revision: number;
  startedAt: number;
  finishedAt?: number;
  runtimeProviderId?: string;
  model?: string;
  pinProviderSlot?: boolean;
  runtimeSource?: "explicit" | "manual" | "recommended";
  generatorName?: string;
  goal?: string;
  issue?: string;
  canUseLocal?: boolean;
  draft?: PartnerArchitectDraft;
  savedAgentId?: string;
  isFirstPartner: boolean;
  /** Accepted refinements in the original task thread, including engine-only changes. */
  instructions?: Array<{ id: string; text: string; at: number }>;
  instruction?: string;
}

export interface PartnerCreationAction {
  taskId: string;
  revision: number;
  action: "retry" | "cancel" | "use_local" | "update" | "confirm" | "refine";
  draft?: Partial<PartnerArchitectDraft>;
  runtimeProviderId?: string;
  model?: string;
  pinProviderSlot?: boolean;
  instruction?: string;
}

export interface RuntimeSelection {
  /** Logical engine family key, e.g. "codex" | "claude-code" | "antigravity" | "keyline-ai". */
  engineKey?: string;
  /** Optional specific local runtime provider / slot ID. */
  providerId?: string;
  /** Optional model ID override, e.g. "gpt-5.4" | "claude-opus-4-6". */
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  /** Defaults to false (use multi-slot pooling & failover). */
  pinProviderSlot?: boolean;
}

export type RuntimeRoutingSource =
  | "manual"
  | "automation"
  | "space"
  | "handoff"
  | "preference"
  | "default";

export interface RuntimeRoutingMeta {
  source: RuntimeRoutingSource;
  /** A user-selected recovery engine stays fixed even if it uses its default model. */
  lockModel?: boolean;
  ruleId?: string;
  ruleCondition?: string;
  reason?: string;
  fromProviderId?: string;
  fromModel?: string;
  decidedAt?: number;
}

export interface BackgroundTask {
  /** Metadata-only entry outside the current conversation page. */
  detailsDeferred?: true;
  /** Cloud queue receipt only. A local queued task already belongs to the execution engine. */
  cloudQueued?: boolean;
  id: string;
  orgId?: string;
  projectId?: string;
  title: string;
  titleSource?: MatterTitleSource;
  text: string;
  status: RunStatus | "queued";
  createdAt: number;
  updatedAt: number;
  runId?: string;
  sourceRunId?: string;
  sourceMessageId?: string;
  channelId?: string;
  assigneeAgentId?: string;
  reviewerRuntimeProviderId?: string;
  reviewerModel?: string;
  parentTaskId?: string;
  taskKind?: TaskKind;
  matterRole?: MatterRole;
  sourceMatterId?: string;
  rootTaskId?: string;
  matterPhase?: MatterPhase;
  disposition?: MatterDisposition;
  lastDeliveredAt?: number;
  lastViewedAt?: number;
  closedAt?: number;
  waitingMeta?: MatterWaitingMeta;
  workingLedger?: MatterWorkingLedger;
  executionPlan?: MatterExecutionPlan;
  progressDone?: number;
  progressTotal?: number;
  recoveryAttempts?: number;
  maxRecoveryAttempts?: number;
  bossSummary?: string;
  workspaceMode?: WorkspacePolicy;
  workspacePath?: string;
  /** Task-level execution approval mode; newly created tasks default to `auto_approve`. */
  executionSafetyMode?: ExecutionSafetyMode;
  /** Optional task-level reasoning effort override (passed to Codex, Claude, AGY, and Keyline AI). */
  reasoningEffort?: ReasoningEffortLevel;
  /** Optional per-task runtime provider override (e.g. "换引擎重做" or composer switcher). */
  runtimeProviderId?: string;
  /** Optional per-task model ID override (paired with runtimeProviderId or Space/Partner default engine). */
  runtimeModel?: string;
  /** Optional Phase 3 target node routing requirement for multi-device space orchestration. */
  targetNode?: TaskTargetNodeSpec;
  /** Structured metadata explaining why this task/turn selected its runtime engine & model. */
  runtimeRoutingMeta?: RuntimeRoutingMeta;
  reviewRound?: number;
  maxReviewRounds?: number;
  priority?: number;
  dependsOn?: string[];
  mode?: "foreground";
  discussionOnly?: true;
  topicId?: string;
  topicReplyCount?: number;
  scheduleId?: string;
  scheduledAt?: number;
  /** Task list projection for ordinary timer results. Historic records retain their own disposition. */
  scheduleListMode?: "routine" | "quiet";
  automationSource?: AutomationTaskSource;
  finishedAt?: number;
  error?: string;
  attachmentIds?: string[];
  result?: { text: string; artifacts: Artifact[]; extensions?: ExtensionHandoff[] };
  previousAttempts?: {
    runId: string;
    finishedAt: number;
    status: Exclude<RunStatus, "running">;
    error?: string;
    result?: BackgroundTask["result"];
  }[];
}

export interface BackgroundTaskDetail {
  task: BackgroundTask;
  run?: Run;
  messages: ConversationMessage[];
  relatedMessages?: ConversationMessage[];
  discussion?: {
    anchor?: ConversationMessage;
    runs: Run[];
    messages: ConversationMessage[];
    tasks?: BackgroundTask[];
  };
}

export interface MatterSubtaskPreview {
  id: string;
  title: string;
  status: BackgroundTask["status"];
  taskKind?: TaskKind;
  assigneeAgentId?: string;
}

/** Channel acceptance is not a read receipt. Uncertain delivery requires explicit reconciliation. */
export interface AutomationDelivery {
  taskId: string;
  status: "sending" | "accepted" | "failed" | "unknown" | "unchanged";
  attempts: number;
  updatedAt: number;
  reason?: string;
  destination?: string;
  externalMessageId?: string;
  canRetry: boolean;
  manuallyConfirmed?: boolean;
  action?: "reconnect" | "check_target" | "verify";
}

export interface MatterSummary {
  automationDelivery?: AutomationDelivery;
  task: BackgroundTask;
  matterRole?: MatterRole;
  sourceMatterId?: string;
  ownerAgentId: string;
  collaboratorIds: string[];
  matterPhase: MatterPhase;
  disposition: MatterDisposition;
  interactionState?: MatterInteractionState;
  lastDeliveredAt?: number;
  lastViewedAt?: number;
  closedAt?: number;
  waitingMeta?: MatterWaitingMeta;
  workingLedger?: MatterWorkingLedger;
  executionPlan?: MatterExecutionPlan;
  overviewCurating?: boolean;
  progressDone: number;
  progressTotal: number;
  bossSummary: string;
  pendingDecisionCount: number;
  subtaskCount: number;
  artifactCount: number;
  /** Latest output of the current delivery only. Never includes document content or input paths. */
  latestDeliverable?:
    | { kind: "artifact"; id: string; name: string }
    | { kind: "document"; id: string; title: string; revision: number };
  subtasksPreview?: MatterSubtaskPreview[];
  /** True when a task in the Matter tree is running or ready to run. */
  hasActiveTaskWork?: boolean;
  /** Live runtime hint: currently running host background commands associated with this Matter. */
  activeAsyncCommands?: ActiveAsyncCommandSummary[];
  /** Live runtime hint: currently running async or detached cross-engine subagents associated with this Matter. */
  activeAsyncSubagents?: ActiveAsyncSubagentSummary[];
  /** Live runtime hint: currently active durable async wakeup watches associated with this Matter. */
  activeWakeupWatches?: ActiveWakeupWatchSummary[];
  /** Number of pending staged write-back/delivery actions attached to this Matter. */
  pendingStagedActionCount?: number;
  /** External signal origin metadata when this Matter was created/linked from a SignalFlowRule. */
  signalOrigin?: MatterSignalOrigin;
  /** Resolved automation origin metadata for scheduled, folder/repo watcher, and signal flow runs. */
  automationOrigin?: MatterAutomationOrigin;
  /** True when the user sent an explicit follow-up instruction on this Matter, promoting automated runs to the primary task list. */
  userIntervened?: boolean;
}

export interface MatterEdge {
  fromTaskId: string;
  toTaskId: string;
}

export interface MatterTimelineItem {
  id: string;
  kind: "mail" | "review" | "decision" | "subtask_event" | "followup";
  at: number;
  taskId?: string;
  fromAgentId?: string;
  toAgentId?: string;
  subKind: string;
  title: string;
  body: string;
  artifactIds?: string[];
  metadata?: Record<string, unknown>;
}

export interface MatterTokenBreakdown {
  id?: string;
  name?: string;
  tokens: number;
}

/** All execution attempts in one task tree, independent of conversation pagination. */
export interface MatterUsage {
  durationMs: number;
  humanWaitMs: number;
  running: boolean;
  waitingForHuman: boolean;
  totalTokens: number;
  unreportedRuns: number;
  byProvider: MatterTokenBreakdown[];
  byAgent: MatterTokenBreakdown[];
}

export type MatterRunSessionMode = "clean" | "resumed" | "fresh";

export interface MatterEngineSessionSummary {
  runtimeProviderId: string;
  turnCount: number;
  contextInputTokens?: number;
  contextWindowTokens?: number;
  updatedAt: number;
}

export interface MatterRunSummary {
  runId: string;
  taskId: string;
  agentId?: string;
  status: RunStatus;
  runtimeKind?: RuntimeKind;
  runtimeProviderId?: string;
  runtimeModel?: string;
  reasoningEffort?: ReasoningEffortLevel;
  sessionMode?: MatterRunSessionMode;
  usage?: RunUsage;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  durationMs: number;
  error?: string;
  thinking?: ThinkingStep[];
  tools: ToolExecution[];
  /** Compact media-only tool rows hydrated for paged first-paint inline media beats. */
  mediaTools?: ToolExecution[];
  cliLogCount: number;
  traceCount?: number;
  /** Lightweight sorted timestamps of visible trace steps for paged mid-turn segmentation. */
  traceStepTimes?: number[];
  /** Lightweight summary of deferred trace steps for collapsed headers & thread timelines. */
  traceDigest?: RunTraceDigest;
}

export type ExecutionPlanStepStatus =
  | "completed"
  | "in_progress"
  | "pending"
  | "blocked"
  | "skipped";

export type ExecutionPlanStepExecution = "main" | "subagent";

export interface ExecutionPlanStep {
  id: string;
  title: string;
  status: ExecutionPlanStepStatus;
  note?: string;
  startedAt?: number;
  finishedAt?: number;
  /** Task/round ID that last updated or completed this step. */
  taskId?: string;
  /** Optional planned execution locus: keep on main thread (default) or delegate to a subagent. */
  execution?: ExecutionPlanStepExecution;
  /** Optional semantic task category (reuses SubagentTaskKind single vocabulary). */
  taskKind?: SubagentTaskKind;
  /** Optional capability tier override when execution === "subagent". */
  tier?: SubagentModelTier;
}

export interface MatterExecutionPlan {
  revision: number;
  /** Optional concise human-readable checklist title (e.g. "FDE 服务端正式发布"). */
  title?: string;
  explanation?: string;
  steps: ExecutionPlanStep[];
  updatedByTaskId?: string;
  updatedByAgentId?: string;
  /** Root/head task ID of the turn chain this execution plan belongs to. */
  chainStartTaskId?: string;
  /** Distinct task IDs that have contributed updates to this execution plan. */
  taskIds?: string[];
  updatedAt: number;
}

export interface RunTraceDigestPlanItem {
  text: string;
  status: ExecutionPlanStepStatus;
}

export interface RunTraceDigest {
  commandCount: number;
  fileChangeCount: number;
  fileReadCount: number;
  webSearchCount: number;
  otherToolCount: number;
  /** Up to 3 representative concise labels (command intent / async label / watch label / file). */
  highlights: string[];
  /** Currently running tool or command label while run is active. */
  activeLabel?: string;
  /** First failed command/tool label and optional exit code. */
  failedLabel?: string;
  failedExitCode?: number;
  /** Latest plan checklist emitted inside this run, if any. */
  latestPlan?: RunTraceDigestPlanItem[];
}

export interface RunTrace {
  tools: ToolExecution[];
  thinking?: ThinkingStep[];
  cliLogCount?: number;
}

export type MatterInstructionDeliveryMode = "auto" | "steer" | "interrupt" | "queue";

/** Bounded previews for navigation, separate from hydrated conversation pages. */
export interface MatterNavigation {
  task: BackgroundTask;
  /** Every follow-up in ascending (created_at, rowid) cursor order, including automated and cancelled turns. */
  timeline: MatterTimelineItem[];
  /** Only active runs and queue/cancellation evidence are needed to determine visible user turns. */
  runsByTask: Record<string, MatterRunSummary>;
  inputArtifacts: Artifact[];
  artifacts: Artifact[];
  pageSize: number;
}

export interface MatterXray {
  matter: MatterSummary;
  subtasks: BackgroundTask[];
  edges: MatterEdge[];
  timeline: MatterTimelineItem[];
  decisions: ApprovalRequest[];
  artifacts: Artifact[];
  inputArtifacts?: Artifact[];
  documents?: MatterDocument[];
  runsByTask?: Record<string, MatterRunSummary>;
  reviewsByTask?: Record<string, TaskReview[]>;
  /** Per-turn-chain persisted execution plans keyed by `chainStartTaskId`. */
  executionPlansByChain?: Record<string, MatterExecutionPlan>;
  /** Active preserved per-engine sessions for this Matter (isolated by runtimeProviderId). */
  engineSessions?: MatterEngineSessionSummary[];
  threadPage?: { nextCursor?: string; rootTurnIncluded: boolean };
  /** The cloud cache may hold only part of the conversation while its computer is offline. */
  historyLimited?: boolean;
  /** Live runtime hint: true when the active lead turn supports in-turn steering (e.g. Codex turn/steer). */
  canSteerActiveTurn?: boolean;
  /** Live runtime hint: true when a lead turn (root matter / followup / recovery) is currently executing. */
  hasActiveLeadTurn?: boolean;
  /** Live runtime hint: while the software-level Overview Curator is curating this Matter's Overview. */
  overviewCurating?: boolean;
  /** Live runtime hint: currently running host background commands associated with this Matter. */
  activeAsyncCommands?: ActiveAsyncCommandSummary[];
  /** Live runtime hint: currently running async or detached cross-engine subagents associated with this Matter. */
  activeAsyncSubagents?: ActiveAsyncSubagentSummary[];
  /** Live runtime hint: currently active durable async wakeup watches associated with this Matter. */
  activeWakeupWatches?: ActiveWakeupWatchSummary[];
  /** Number of pending staged write-back/delivery actions attached to this Matter. */
  pendingStagedActionCount?: number;
  /** External signal origin metadata when this Matter was created/linked from a SignalFlowRule. */
  signalOrigin?: MatterSignalOrigin;
}

export interface SystemAssistantSettings {
  /** Explicit runtime provider ID for system auxiliary tasks (title generation, overview curation, routing, drafting). Omit for automatic selection. */
  providerId?: string;
  /** Explicit model ID override on the chosen provider. Omit to inherit the provider's default model. */
  model?: string;
  /** Automatically generate concise titles for newly created Matters in the background. */
  autoGenerateTitle: boolean;
  /** Automatically curate and converge Matter Overviews in the background after each turn. */
  autoCurateOverview: boolean;
  /** Automatically distill durable project knowledge into the Project Wiki in the background. */
  autoCurateProjectWiki: boolean;
}

export type SystemAssistantResolutionSource =
  | "configured"
  // Legacy clients can still send this value.
  | "economy_policy"
  | "active_agent"
  | "first_available"
  | "none";

export interface SystemAssistantResolvedRuntime {
  providerId?: string;
  providerName?: string;
  preset?: RuntimePreset;
  model?: string;
  source: SystemAssistantResolutionSource;
}

export interface SystemAssistantState {
  settings: SystemAssistantSettings;
  resolved: SystemAssistantResolvedRuntime;
}

export type WorkspaceFileScope = "agent" | "matter" | "org" | "project" | "local";

export type WorkspaceRootKind =
  | "agent"
  | "agent_personal"
  | "matter_shared"
  | "task_cwd"
  | "run"
  | "owner_agent"
  | "org_shared"
  | "project_wiki"
  | "project_repo"
  | "project_ref"
  | "local_dir";

export type WorkspaceFileSortBy = "name" | "updated" | "size";
export type WorkspaceFileSortDir = "asc" | "desc";

export interface WorkspaceRootInfo {
  rootKey: string;
  label: string;
  path: string;
  kind: WorkspaceRootKind;
  exists: boolean;
  entryCount: number;
}

export interface WorkspaceQuickPlace {
  id: string;
  label: string;
  path: string;
  kind: "home" | "desktop" | "documents" | "downloads" | "root" | "drive";
  exists: boolean;
}

export interface WorkspacePlacesResult {
  scope: WorkspaceFileScope;
  roots: WorkspaceRootInfo[];
  defaultRootKey: string;
  places: WorkspaceQuickPlace[];
  homeDir: string;
  platform: string;
}

export interface WorkspaceFileEntry {
  name: string;
  relativePath: string;
  kind: "dir" | "file";
  size: number;
  updatedAt: number;
  mimeType: string;
  childCount?: number;
}

export interface WorkspaceFilesListing {
  scope: WorkspaceFileScope;
  rootKey: string;
  rootLabel: string;
  rootPath: string;
  subpath: string;
  exists: boolean;
  hiddenCount: number;
  truncated: boolean;
  roots: WorkspaceRootInfo[];
  entries: WorkspaceFileEntry[];
  parentPath?: string | null;
  homeDir?: string;
  writable?: boolean;
}

export interface WorkspaceFileSearchResult {
  scope: WorkspaceFileScope;
  rootKey: string;
  rootLabel: string;
  rootPath: string;
  query: string;
  exists: boolean;
  truncated: boolean;
  entries: WorkspaceFileEntry[];
}

export interface WorkspaceFileChunk {
  name: string;
  relativePath: string;
  size: number;
  mimeType: string;
  offset: number;
  nextOffset: number | null;
  base64: string;
  mtimeMs?: number;
}

export type WorkspaceFileWriteResult =
  | {
      ok: true;
      conflict?: false;
      name: string;
      relativePath: string;
      size: number;
      updatedAt: number;
      mtimeMs: number;
    }
  | {
      ok: false;
      conflict: true;
      currentMtimeMs: number;
      size: number;
    };

export interface WorkspaceFsCreateResult {
  entry: WorkspaceFileEntry;
  path: string;
}

export interface WorkspaceFsRenameResult {
  entry: WorkspaceFileEntry;
  oldRelativePath: string;
  newRelativePath: string;
  path: string;
}

export interface WorkspaceResolvedTarget {
  path: string;
  rootPath: string;
  rootKey: string;
  relativePath: string;
  name: string;
  isDir: boolean;
  size: number;
  mimeType: string;
}

export type TaskScheduleCadence = "once" | "hourly" | "daily" | "weekdays" | "weekly";

export type AutomationRuleKind = "schedule" | "watcher" | "github_watcher" | "signal_flow";

export interface AutomationTaskCursor {
  runAt: number;
  taskId: string;
}

export interface AutomationTasksPage {
  items: MatterSummary[];
  nextCursor?: AutomationTaskCursor;
}

export interface MatterSignalOrigin {
  flowId?: string;
  flowTitle?: string;
  sourceId: string;
  sourceKind?: SignalSourceKind;
  entityKey: string;
  sourceUrl?: string;
  title?: string;
  originRef?: Record<string, unknown>;
}

export interface MatterAutomationOrigin {
  kind: AutomationRuleKind;
  ruleId: string;
  ruleTitle?: string;
  /** Target detail when applicable (e.g. watched folder path or repository slug). */
  ruleTarget?: string;
  /** Schedule cadence metadata when kind === "schedule" and the rule exists. */
  scheduleCadence?: TaskScheduleCadence;
  scheduleStartsAt?: number;
  scheduleEnabled?: boolean;
  triggeredAt?: number;
  ruleDeleted?: boolean;
}

export type SignalSourceKind =
  | "feishu_bitable"
  | "connector_event"
  | "micro_tool"
  | "github_repo"
  | "web_url"
  | "folder"
  | "webhook";

export type SignalTriggerRole = "primary" | "fallback";

export interface SignalTriggerBindingInput {
  id?: string;
  role?: SignalTriggerRole;
  label?: string;
  source: SignalSourceConfig;
}

export interface SignalTriggerBinding {
  id: string;
  role: SignalTriggerRole;
  label?: string;
  source: SignalSourceConfig;
}

export interface SignalTriggerRuntimeState {
  triggerId: string;
  cursor?: string;
  seeded: boolean;
  triggerCount: number;
  consecutiveErrors: number;
  lastPolledAt?: number;
  lastTriggeredAt?: number;
  lastError?: string;
}

export function getSignalFlowTriggers(
  flow: Pick<SignalFlowRule, "source" | "triggers">,
): SignalTriggerBinding[] {
  if (Array.isArray(flow.triggers) && flow.triggers.length > 0) {
    return flow.triggers;
  }
  return [{ id: "primary", role: "primary", source: flow.source }];
}

export interface ExternalSignal {
  id: string;
  sourceKind: SignalSourceKind;
  sourceId: string;
  triggerId?: string;
  triggerRole?: SignalTriggerRole;
  entityKey: string;
  fingerprint: string;
  eventType: "created" | "updated" | "triggered";
  title?: string;
  summary?: string;
  url?: string;
  payload: Record<string, unknown>;
  originRef?: Record<string, unknown>;
  occurredAt: number;
}

export type SignalFieldOp =
  | "eq"
  | "neq"
  | "contains"
  | "not_contains"
  | "in"
  | "not_in"
  | "empty"
  | "not_empty"
  | "regex"
  | "gt"
  | "lt";

export interface SignalFieldPredicate {
  field: string;
  op: SignalFieldOp;
  value?: unknown;
}

export type SignalSourceConfig =
  | {
      kind: "feishu_bitable";
      endpointId?: string;
      urlOrToken: string;
      tableId?: string;
      viewId?: string;
      pollIntervalSec?: number;
      fieldNames?: string[];
      filter?: Record<string, unknown>;
      sort?: Array<{ field_name: string; desc?: boolean }>;
      maxRecords?: number;
      seedExisting?: boolean;
      titleField?: string;
      summaryField?: string;
    }
  | {
      kind: "connector_event";
      platform?: string;
      endpointId?: string;
      externalChatId?: string;
      sourceKinds?: Array<"owner_dm" | "peer_dm" | "group" | "forum_thread" | "feed">;
      includeNonMention?: boolean;
      ignoreLocalBots?: boolean;
    }
  | {
      kind: "micro_tool";
      toolId: string;
      toolInput?: Record<string, unknown>;
      pollIntervalSec?: number;
      seedExisting?: boolean;
    }
  | {
      kind: "github_repo";
      endpointId: string;
      repo: string;
      events?: GitHubWatchEventType[];
      labelFilter?: string[];
      ignoreSelf?: boolean;
      pollIntervalSec?: number;
      seedExisting?: boolean;
    }
  | {
      kind: "web_url";
      url: string;
      seedExisting?: boolean;
      selector?: string;
      extractMode?: "text" | "html" | "links" | "json";
      pollIntervalSec?: number;
    }
  | {
      kind: "folder";
      folderPath: string;
      seedExisting?: boolean;
      extensions?: string[];
      globPattern?: string;
      recursive?: boolean;
    }
  | {
      kind: "webhook";
      pathSlug?: string;
      secretToken?: string;
    };

export type SignalDedupMode =
  | "once_per_entity"
  | "on_change_update_linked"
  | "on_change_new"
  | "always";

export interface SignalFilterConfig {
  /** Local-only state for a paused event template. Never serialized into a shared pack. */
  packBinding?: {
    lineage: string;
    pending: boolean;
    needsProject?: boolean;
    needsAgent?: boolean;
    needsInput?: boolean;
  };
  fieldPredicates?: SignalFieldPredicate[];
  textPattern?: string;
  excludePattern?: string;
  filterToolId?: string;
  aiTriageEnabled?: boolean;
  aiTriageInstruction?: string;
}

export interface SignalGovernorConfig {
  dedupMode?: SignalDedupMode;
  maxConcurrentActive?: number;
  maxDispatchPerRun?: number;
  dailyDispatchLimit?: number;
  cooldownSec?: number;
  batchWindowSec?: number;
}

export interface SignalProjectRouteRule {
  field: string;
  equals?: string;
  contains?: string;
  projectId?: string;
  agentId?: string;
}

export type SignalAutonomyLevel = "L1_readonly" | "L2_isolated_work" | "L3_draft_delivery";

/** Static authority selected by a local user. Only paramsTemplate is interpolated. */
export interface SignalPluginBinding {
  /** Absent keeps the existing read/receipt-only behavior. */
  delivery?: "summary" | "matter";
  sourceId?: string;
  filters?: Record<string, string>;
  slug: string;
  endpointId: string;
  actionId: string;
  agentId: string;
  channelId: string;
}

export type SignalTargetConfig =
  | {
      kind: "run_micro_tool";
      toolId: string;
      inputTemplate?: Record<string, unknown>;
    }
  | {
      kind: "create_matter";
      projectId?: string;
      projectRouteRules?: SignalProjectRouteRule[];
      ownerAgentId?: string;
      playbookId?: string;
      skillIds?: string[];
      titleTemplate?: string;
      promptTemplate?: string;
      autonomyLevel?: SignalAutonomyLevel;
      safetyMode?: ExecutionSafetyMode;
    }
  | {
      kind: "wake_or_create_matter";
      projectId?: string;
      projectRouteRules?: SignalProjectRouteRule[];
      ownerAgentId?: string;
      playbookId?: string;
      skillIds?: string[];
      titleTemplate?: string;
      promptTemplate?: string;
      wakeInstructionTemplate?: string;
      autonomyLevel?: SignalAutonomyLevel;
      safetyMode?: ExecutionSafetyMode;
    }
  | {
      kind: "write_knowledge";
      destination: "memory" | "project_wiki";
      projectId?: string;
      wikiPath?: string;
      agentId?: string;
      promptTemplate?: string;
      stageForReview?: boolean;
    }
  | {
      kind: "execute_action";
      actionType: "plugin_action";
      plugin: SignalPluginBinding;
      paramsTemplate: Record<string, unknown>;
      stageForReview: true;
    }
  | {
      kind: "execute_action";
      actionType: StagedActionType;
      titleTemplate?: string;
      summaryTemplate?: string;
      paramsTemplate: Record<string, unknown>;
      stageForReview?: boolean;
    };

export type SignalEffectWriteMode = "stage_for_review" | "block_for_approval" | "auto";

export interface StagedActionTemplate {
  actionType: StagedActionType;
  title: string;
  summary?: string;
  paramsTemplate: Record<string, unknown>;
  defaultSelected?: boolean;
}

export interface SignalEffectPolicy {
  defaultWriteMode: SignalEffectWriteMode;
  autoApproveActions?: StagedActionType[];
  stagedActionTemplates?: StagedActionTemplate[];
  autoNotifyOnStage?: boolean;
}

export interface SignalFlowRuleInput {
  id?: string;
  orgId?: string;
  projectId?: string | null;
  title: string;
  description?: string;
  enabled?: boolean;
  source: SignalSourceConfig;
  /** Optional multi-trigger bindings (primary + fallback/supplementary sources). When present, triggers[0].source mirrors `source`. */
  triggers?: SignalTriggerBindingInput[];
  filter?: SignalFilterConfig;
  governor?: SignalGovernorConfig;
  target: SignalTargetConfig;
  effectPolicy?: SignalEffectPolicy;
  runtimeProviderId?: string | null;
  runtimeOverride?: Record<string, unknown> | null;
}

export interface SignalFlowRule {
  id: string;
  orgId?: string;
  projectId?: string;
  title: string;
  description?: string;
  enabled: boolean;
  source: SignalSourceConfig;
  /** Populated when the rule binds multiple trigger sources (length > 1). Legacy single-source rules omit this and fall back to `source`. */
  triggers?: SignalTriggerBinding[];
  /** Per-trigger runtime state hydrated from `signal_trigger_states` for multi-trigger rules. */
  triggerStates?: Record<string, SignalTriggerRuntimeState>;
  filter: SignalFilterConfig;
  governor: Required<Pick<SignalGovernorConfig, "dedupMode" | "maxConcurrentActive" | "maxDispatchPerRun" | "dailyDispatchLimit" | "cooldownSec" | "batchWindowSec">>;
  target: SignalTargetConfig;
  effectPolicy: SignalEffectPolicy;
  runtimeProviderId?: string;
  runtimeOverride?: Record<string, unknown>;
  cursor?: string;
  seeded: boolean;
  triggerCount: number;
  consecutiveErrors: number;
  lastPolledAt?: number;
  lastTriggeredAt?: number;
  lastEventTitle?: string;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export type SignalEntityStatus = "active" | "queued" | "completed" | "ignored" | "suppressed";

export interface SignalEntityState {
  sourceId: string;
  entityKey: string;
  flowId?: string;
  sourceKind?: SignalSourceKind;
  title?: string;
  sourceUrl?: string;
  lastFingerprint: string;
  lastSelfWriteFingerprint?: string;
  lastSelfWriteAt?: number;
  status: SignalEntityStatus;
  linkedTargetKind?: "matter" | "wiki" | "memory" | "tool" | "action" | "none";
  linkedTargetId?: string;
  triggerCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  lastTriggeredAt?: number;
  originRef?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface SignalFlowRunRecord {
  id: string;
  flowId: string;
  signalEntityKey?: string;
  signalTitle?: string;
  outcome: "dispatched" | "updated_linked" | "skipped" | "queued" | "batched" | "error";
  targetKind?: SignalTargetConfig["kind"];
  targetId?: string;
  summary: string;
  createdAt: number;
}

export interface SignalFlowDryRunSample {
  signal: ExternalSignal;
  matched: boolean;
  dedupAction: "new" | "update_linked" | "skip_unchanged" | "skip_ignored" | "skip_duplicate" | "skip_self_echo";
  skipReason?: string;
  resolvedTargetPreview?: string;
  resolvedProjectId?: string;
  resolvedAgentId?: string;
  plannedStagedActions?: Array<{ actionType: StagedActionType; title: string; params: Record<string, unknown> }>;
}

export interface SignalFlowDryRunResult {
  ok: boolean;
  error?: string;
  totalFetched: number;
  matchedCount: number;
  wouldDispatchCount: number;
  skippedCount: number;
  samples: SignalFlowDryRunSample[];
  schemaHints?: {
    fields?: string[];
    title?: string;
    tableId?: string;
  };
}

export type StagedActionType =
  | "workspace_apply"
  | "git_create_pr"
  | "feishu_bitable_update"
  | "feishu_bitable_create"
  | "feishu_doc_comment"
  | "connector_reply"
  | "github_issue_comment"
  | "project_wiki_write"
  | "micro_tool_run";

export type StagedActionStatus = "staged" | "executing" | "executed" | "failed" | "cancelled";

export interface StagedActionInput {
  orgId?: string;
  matterId?: string;
  flowId?: string;
  signalSourceId?: string;
  signalEntityKey?: string;
  agentId?: string;
  actionType: StagedActionType;
  title: string;
  summary?: string;
  params: Record<string, unknown>;
  originUrl?: string;
  selected?: boolean;
  orderIndex?: number;
}

export interface StagedActionRecord {
  id: string;
  orgId?: string;
  matterId?: string;
  flowId?: string;
  signalSourceId?: string;
  signalEntityKey?: string;
  agentId?: string;
  actionType: StagedActionType;
  title: string;
  summary?: string;
  params: Record<string, unknown>;
  originUrl?: string;
  status: StagedActionStatus;
  selected: boolean;
  orderIndex: number;
  result?: Record<string, unknown>;
  error?: string;
  createdAt: number;
  updatedAt: number;
  executedAt?: number;
}

export interface StagedActionExecutionResult {
  action: StagedActionRecord;
  ok: boolean;
  output?: Record<string, unknown>;
  error?: string;
}

export interface StagedActionBatchResult {
  executedCount: number;
  failedCount: number;
  skippedCount: number;
  results: StagedActionExecutionResult[];
  matterClosed?: boolean;
}

export interface AutomationTaskSource {
  kind: AutomationRuleKind;
  ruleId: string;
}

export interface ScheduleRunHistoryItem {
  id: string;
  title: string;
  status: RunStatus;
  matterPhase?: MatterPhase;
  scheduledAt?: number;
  createdAt: number;
  finishedAt?: number;
  error?: string;
}

export type AutomationToolGateMode = "always" | "on_change" | "on_non_empty";

export const SCHEDULE_SETUP_FIELDS = ["agent", "project", "tool", "input", "shortcut", "notification", "time"] as const;
export type ScheduleSetupField = (typeof SCHEDULE_SETUP_FIELDS)[number];

export interface TaskScheduleInput {
  /** Imported schedules stay paused until the missing settings have been reviewed locally. */
  setupRequired?: ScheduleSetupField[];
  /** A saved prompt is a complete template. Do not prepend the live shortcut again. */
  useSavedPrompt?: boolean;
  variableValues?: Record<string, string>;
  orgId?: string;
  projectId?: string | null;
  title: string;
  text: string;
  startsAt: number;
  timeZone: string;
  cadence: TaskScheduleCadence;
  channelId?: string;
  workflowMode?: ScheduleWorkflowMode;
  requireApprovalOnWrite?: boolean;
  playbookId?: string;
  toolId?: string;
  toolInputJson?: string;
  toolGateMode?: AutomationToolGateMode;
  notifyConnectorBindingId?: string;
  notifyExternalChatId?: string;
  onlyNotifyOnChange?: boolean;
  /** Optional runtime engine override for tasks spawned by this schedule (blank inherits Space / Partner default). */
  runtimeProviderId?: string | null;
  /** Optional runtime model override for tasks spawned by this schedule. */
  runtimeModel?: string | null;
  /** Optional reasoning effort override for tasks spawned by this schedule. */
  reasoningEffort?: ReasoningEffortLevel | null;
}

export interface TaskSchedule extends Omit<TaskScheduleInput, "projectId"> {
  /** Host-generated lineage for matching installed copies. Never exported in packs. */
  packRuleId?: string;
  id: string;
  projectId?: string;
  enabled: boolean;
  nextAt?: number;
  lastResultHash?: string;
  lastToolOutputHash?: string;
  lastSkippedUnchangedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface FolderWatcherInput {
  orgId?: string;
  projectId?: string | null;
  title: string;
  folderPath: string;
  extensions?: string[];
  recursive?: boolean;
  globPattern?: string;
  promptTemplate: string;
  playbookId?: string;
  toolId?: string;
  toolGateMode?: AutomationToolGateMode;
  channelId?: string;
  notifyConnectorBindingId?: string;
  notifyExternalChatId?: string;
  runtimeProviderId?: string | null;
  runtimeOverride?: Record<string, unknown> | null;
}

export interface FolderWatcher extends Omit<FolderWatcherInput, "projectId" | "runtimeProviderId" | "runtimeOverride"> {
  id: string;
  projectId?: string;
  runtimeProviderId?: string;
  runtimeOverride?: Record<string, unknown>;
  enabled: boolean;
  extensions: string[];
  triggerCount: number;
  lastTriggeredAt?: number;
  lastFileName?: string;
  createdAt: number;
  updatedAt: number;
}

export type GitHubWatchEventType = "issues_opened" | "issue_comments" | "pr_opened" | "pr_comments";
export type GitHubWatchReplyMode = "require_approval" | "auto_reply" | "notify_only";

export interface GitHubWatcherInput {
  orgId?: string;
  projectId?: string | null;
  title: string;
  endpointId: string;
  repo: string;
  events?: GitHubWatchEventType[];
  labelFilter?: string[];
  ignoreSelf?: boolean;
  pollIntervalSec?: number;
  replyMode?: GitHubWatchReplyMode;
  promptTemplate?: string;
  channelId?: string;
  notifyConnectorBindingId?: string;
  notifyExternalChatId?: string;
  runtimeProviderId?: string | null;
  runtimeOverride?: Record<string, unknown> | null;
}

export interface GitHubWatcher extends Omit<GitHubWatcherInput, "projectId" | "events" | "labelFilter" | "ignoreSelf" | "pollIntervalSec" | "replyMode" | "promptTemplate" | "runtimeProviderId" | "runtimeOverride"> {
  id: string;
  projectId?: string;
  runtimeProviderId?: string;
  runtimeOverride?: Record<string, unknown>;
  events: GitHubWatchEventType[];
  labelFilter: string[];
  ignoreSelf: boolean;
  pollIntervalSec: number;
  replyMode: GitHubWatchReplyMode;
  promptTemplate: string;
  enabled: boolean;
  triggerCount: number;
  lastTriggeredAt?: number;
  lastEventTitle?: string;
  lastPolledAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface VibeMicroToolDraft {
  slug: string;
  title: string;
  description: string;
  ui?: "schema" | "a2ui";
  permissions: string[];
  inputSchema: Record<string, unknown>;
  code: string;
  usedAi: boolean;
  repairedRounds?: number;
}

export interface ToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  sideEffect: SideEffect;
  attachmentArguments?: string[];
}

export interface Connection {
  provider: "openai" | "anthropic" | "google" | "deepseek" | "compatible";
  model: string;
  apiKey: string | null;
  baseUrl?: string;
  primaryLanguage?: string;
}

export type SendAttachmentInput =
  | string
  | { artifactId: string }
  | { name: string; mimeType: string; base64: string }
  | { name: string; mimeType: string; stagedPath: string };

export interface Send {
  requestId: string;
  text: string;
  attachments?: SendAttachmentInput[];
  connection: Connection;
  replyTo?: string;
  taskId?: string;
  topicAnchorId?: string;
  channelId?: string;
  agentId?: string;
  mentions?: string[];
  executionSafetyMode?: ExecutionSafetyMode;
  reasoningEffort?: ReasoningEffortLevel;
  runtimeProviderId?: string;
  runtimeModel?: string;
  externalOrigin?: MessageExternalOrigin;
  /** Internal engine-triggered turns (e.g. async command completion or wakeup watch) use `"system"`. */
  senderType?: "user" | "system";
}

export type AbnormalExitReason = "app_crash" | "worker_crash";

export type AbnormalExitRecoveryItemKind = "matter" | "direct_chat";

export interface AbnormalExitRecoveryItem {
  id: string;
  kind: AbnormalExitRecoveryItemKind;
  title: string;
  detail?: string;
  orgId?: string;
  orgName?: string;
  projectId?: string;
  projectName?: string;
  channelId: string;
  agentId?: string;
  agentName?: string;
  rootTaskId?: string;
  interruptedTaskIds?: string[];
  runIds: string[];
  originalUserText?: string;
  topicId?: string;
  interruptedAt: number;
}

export interface AbnormalExitRecoveryRecord {
  recoveryId: string;
  reason: AbnormalExitReason;
  detectedAt: number;
  launchSessionId?: string;
  previousSessionId?: string;
  previousSessionStartedAt?: number;
  items: AbnormalExitRecoveryItem[];
}

export interface AbnormalExitRecoveryResumeResult {
  recoveryId: string;
  resumedIds: string[];
  skippedIds: string[];
  failed: { id: string; title: string; error: string }[];
  remainingRecovery: AbnormalExitRecoveryRecord | null;
}

export function buildDirectChatInterruptedResumePrompt(originalUserText?: string | null): string {
  const cleanOriginal = (originalUserText ?? "").trim();
  return cleanOriginal
    ? `上次回复在执行过程中意外中断了，请承接刚才的上下文与进展继续完成我的问题：${cleanOriginal}`
    : "上次回复在执行过程中意外中断了，请承接刚才的上下文与进展继续完成。";
}

export function buildDirectChatPlannedRestartResumePrompt(originalUserText?: string | null): string {
  const cleanOriginal = (originalUserText ?? "").trim();
  return cleanOriginal
    ? `Keyline 刚刚完成平滑更新重启，请承接刚才已保存的上下文与进展继续完成我的问题（不要重复已完成的步骤）：${cleanOriginal}`
    : "Keyline 刚刚完成平滑更新重启，请承接刚才已保存的上下文与进展继续完成（不要重复已完成的步骤）。";
}

export interface InterruptedRunResumeBrief {
  runId: string;
  interruptedAt: number;
  reason: "planned_restart" | "abnormal_exit";
  completedTools: { name: string; label?: string; status: string }[];
  interruptedTools: { name: string; label?: string }[];
  expiredApprovals: { title: string; actionKind: string; command?: string }[];
  lastThinking?: string;
  lastPartialText?: string;
  workspacePath?: string;
  externalSessionId?: string;
}

export function buildInterruptedResumeTurnContext(
  brief: InterruptedRunResumeBrief,
  opts: {
    sessionResumed?: boolean;
    workspaceStatusSummary?: string;
  } = {},
): string {
  const header = brief.reason === "planned_restart"
    ? (opts.sessionResumed
      ? "【Keyline 平滑更新重启 · 断点续跑指引】"
      : "【Keyline 平滑更新重启 · 新会话断点恢复摘要】")
    : (opts.sessionResumed
      ? "【任务异常中断恢复 · 断点续跑指引】"
      : "【任务异常中断恢复 · 新会话断点恢复摘要】");

  const lines: string[] = [header];
  if (opts.sessionResumed) {
    lines.push(
      brief.reason === "planned_restart"
        ? "上一轮执行因 Keyline 更新重启而被中断，当前已续接原引擎会话。请先快速核对工作区现状，直接从断点继续收尾，**切勿重复执行已经完成的步骤或测试**。"
        : "上一轮执行因进程意外中断而停止，当前已续接原引擎会话。请先核对工作区现状，从断点继续推进，不要重复已完成的工作。",
    );
  } else {
    lines.push(
      "上一轮执行在完成前被中断，且底层引擎未能续接原会话，已为你自动开启全新会话并附带中断前进度摘要。请先核对工作区现状与已有改动，直接从断点继续推进，**不要从零重做已经落盘的工作**。",
    );
  }

  if (brief.workspacePath) {
    lines.push(`- 复用工作区路径：\`${brief.workspacePath}\``);
  }
  const expiredApprovals = brief.expiredApprovals.filter(ap => ap.actionKind !== "budget_override");
  if (expiredApprovals.length > 0) {
    lines.push("- 中断时挂起（已失效）的待审批操作（如需执行请重新发起或核实状态）：");
    for (const ap of expiredApprovals.slice(-4)) {
      const cmdHint = ap.command ? `（命令：\`${boundText(ap.command.replace(/\s+/g, " "), 160)}\`）` : "";
      lines.push(`  - [${ap.actionKind}] ${boundText(ap.title, 180)}${cmdHint}`);
    }
  }
  if (brief.interruptedTools.length > 0) {
    lines.push("- 中断瞬间正在执行（结果未知）的步骤：");
    for (const tool of brief.interruptedTools.slice(-4)) {
      lines.push(`  - ${tool.label ? `${tool.name}：${boundText(tool.label, 140)}` : tool.name}`);
    }
  }
  if (brief.completedTools.length > 0) {
    const toolLimit = opts.sessionResumed ? 6 : 12;
    lines.push(`- 中断前已完成的近期工具步骤（共 ${brief.completedTools.length} 步，供核对避免重做）：`);
    for (const tool of brief.completedTools.slice(-toolLimit)) {
      lines.push(`  - [${tool.status}] ${tool.label ? `${tool.name}：${boundText(tool.label, 140)}` : tool.name}`);
    }
  }
  if (!opts.sessionResumed) {
    if (brief.lastThinking?.trim()) {
      lines.push(`- 中断前最后思考要点：${boundText(brief.lastThinking.trim().replace(/\s+/g, " "), 500)}`);
    }
    if (brief.lastPartialText?.trim()) {
      lines.push(`- 中断前已输出草稿片段：${boundText(brief.lastPartialText.trim(), 700)}`);
    }
  }
  if (opts.workspaceStatusSummary?.trim()) {
    lines.push(`- 当前工作区 Git 变更快照（\`git status --short\`）：\n\`\`\`\n${boundText(opts.workspaceStatusSummary.trim(), 1_400)}\n\`\`\``);
  }
  return lines.join("\n");
}

export interface BrokerPendingPermissionBinding {
  rpcId: string | number;
  approvalId: string;
  approvalTitle: string;
  actionKind: ApprovalActionKind;
  toolCallId?: string;
  permGroupKey?: string;
  hasRmCommand?: boolean;
  canSession?: boolean;
  method?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  options?: Array<{ optionId?: string; kind?: string; name?: string }>;
}

export type BrokerAdapterProtocol = "acp" | "codex_app_server" | "claude_stream" | "cli_process";

export interface BrokerAdapterAttachState {
  protocol: BrokerAdapterProtocol;
  brokerProcId: string;
  lastSeq: number;
  externalSessionId?: string;
  model?: string;
  promptRpcId?: number;
  nextRpcId?: number;
  activeThreadId?: string;
  activeTurnId?: string;
  activeAgentMessageId?: string;
  activeAgentMessagePhase?: string;
  supportsSessionResume?: boolean;
  supportsHttpMcp?: boolean;
  upstreamAutoReviewed?: boolean;
  approvalsReviewer?: "user" | "auto_review";
  collectedText: string;
  fallbackLastText: string;
  finalJsonResult?: string;
  thoughtBuffer: string;
  stderrTail?: string;
  outputMode?: "text" | "jsonl" | "json";
  sessionIdPattern?: string;
  openToolCallIds?: string[];
  seenToolCallIds?: string[];
  toolNamesById?: Record<string, string>;
  rejectedToolCallIds?: string[];
  sessionAllowedKeys?: string[];
  sessionAllowedTools?: string[];
  pendingPermissions?: BrokerPendingPermissionBinding[];
  turnUsageState?: {
    resumedExistingThread?: boolean;
    baselineLocked?: boolean;
    baseline?: Record<string, number | undefined>;
    lastCumulative?: Record<string, number | undefined>;
    fallbackTurnDelta?: Record<string, number | undefined>;
  };
}

export interface BrokerMcpGrantSnapshot {
  token: string;
  runId: string;
  channelId: string;
  agentId: string;
  runtimeProviderId?: string;
  runtimeModel?: string;
  executionSafetyMode?: ExecutionSafetyMode;
  taskId?: string;
  rootTaskId?: string;
  role: ChannelRole | "reviewer";
  taskDir: string;
  inputsDir: string;
  outputsDir: string;
  cwd: string;
  sharedDir?: string;
  externalTrustScope?: ConnectorTrustScope;
  /** The originating user's overrides for a task started from a conversational turn. */
  privateChatTaskRouting?: { executionSafetyMode?: ExecutionSafetyMode; runtimeProviderId?: string };
  workspaceInspection?: boolean;
  workspaceTemporaryFiles?: boolean;
  unlockedToolsets?: string[];
  explicitSkillIds?: string[];
}

export interface DetachedBrokerRunState {
  runId: string;
  groupContext?: import("./group-context.ts").GroupContextAttempt;
  privateChatTaskRouting?: boolean;
  assistantId: string;
  channelId: string;
  agentId: string;
  providerId: string;
  runtimeKind: RuntimeKind;
  backgroundTaskId?: string;
  rootTaskId?: string;
  topicId?: string;
  startedAt: number;
  phase: RunPhase;
  thinkingOrdinal: number;
  openThinkingOrdinal?: number;
  partial: string;
  answer: string;
  toolNamesById: Record<string, string>;
  externalUsage?: RunUsage;
  cwd: string;
  baseCwd?: string;
  taskDir: string;
  inputsDir: string;
  outputsDir: string;
  sharedDir?: string;
  usedWorktree: boolean;
  persistentWorkspace?: boolean;
  projectId?: string;
  executionSafetyMode?: ExecutionSafetyMode;
  reasoningEffort?: ReasoningEffortLevel;
  aiAutoReviewEnabled?: boolean;
  isFreshContextTask?: boolean;
  sessionTaskScope?: string;
  timeoutMs: number;
  idleTimeoutMs?: number;
  mcpGrant?: BrokerMcpGrantSnapshot;
  /** A files-only provider may have an owner skill mount without an MCP token. */
  externalTrustScope?: ConnectorTrustScope;
  pluginToolDigest?: string;
  adapterState: BrokerAdapterAttachState;
}

export interface RuntimeBrokerManifest {
  pid: number;
  socketPath: string;
  token: string;
  mcpProxyPort: number;
  protocolVersion: number;
  brokerVersion: string;
  startedAt: number;
}

export type PlannedRestartReason = "update_restart" | "manual_restart" | "drain_swap";

export interface PlannedRestartCheckpoint {
  checkpointId: string;
  createdAt: number;
  reason: PlannedRestartReason;
  autoResume: boolean;
  targetVersion?: string;
  targetRevision?: string;
  items: AbnormalExitRecoveryItem[];
  preservedAsyncCommandIds?: string[];
  detachedBrokerRuns?: DetachedBrokerRunState[];
  resumeBriefByTaskId?: Record<string, InterruptedRunResumeBrief>;
  resumeBriefByRunId?: Record<string, InterruptedRunResumeBrief>;
}

export interface PlannedRestartResumeSummary {
  checkpointId: string;
  reason: PlannedRestartReason;
  resumedCount: number;
  reattachedAsyncCommandCount: number;
  reattachedLiveRunsCount?: number;
  failedCount: number;
  completedAt: number;
}

export interface StagedUpdateManifest {
  updateId: string;
  stagedBundlePath: string;
  targetBundlePath: string;
  bundleId: string;
  version: string;
  revision?: string;
  agentRuntimeHash: string;
  uiOnly: boolean;
  stagedAt: number;
  source: "dev_build" | "release_updater";
  logPath?: string;
}

export type RuntimeWorkOccupancyKind = "browser" | "browser_takeover" | "async_command" | "async_subagent";

export interface RuntimeWorkActiveItem {
  kind: "foreground_chat" | "matter" | "async_command" | "async_subagent" | "browser";
  id: string;
  title: string;
  startedAt?: number;
  phase?: RunPhase;
  waitingApprovalTitle?: string;
  brokerProtected?: boolean;
  occupancies?: RuntimeWorkOccupancyKind[];
  unprotectedCommandCount?: number;
}

export interface RuntimeWorkStatus {
  busy: boolean;
  uiCoupledBusy: boolean;
  activeForegroundRuns: number;
  activeBackgroundRuns: number;
  activeZeroTokenTasks: number;
  runningAsyncCommands: number;
  runningAsyncSubagents?: number;
  activeBrowserTabs: number;
  awaitingBrowserTakeovers: number;
  activeItems: RuntimeWorkActiveItem[];
  drainMode: boolean;
  drainRequestedAt?: number;
  runtimeHash?: string;
  daemonPid?: number;
  brokerActive?: boolean;
  brokerProtectedRuns?: number;
  stagedUpdate: StagedUpdateManifest | null;
}

export interface UpdateStateSnapshot {
  stagedUpdate: StagedUpdateManifest | null;
  workStatus: RuntimeWorkStatus;
  canApplyNow: boolean;
  readyForDrainSwap: boolean;
}

export interface DaemonManifest {
  pid: number;
  socketPath: string;
  port?: number;
  token: string;
  runtimeHash: string;
  version: string;
  startedAt: number;
  protocolVersion: number;
}

export interface HostRuntimeInfo {
  hostVersion: string;
  hostApiVersion: number;
  hostCapabilities: string[];
  embeddedVersion: string;
  activeUiVersion: string;
  activeUiSource: "embedded" | "ota";
  activeUiTrial: boolean;
  pendingUiVersion?: string | null;
  activeRuntimeVersion: string;
  activeRuntimeSource: "embedded" | "ota";
  activeRuntimeTrial: boolean;
  pendingRuntimeVersion?: string | null;
  channel: "stable" | "canary";
  otaEnabled: boolean;
  platform: string;
  arch: string;
  bundleId: string;
  lastAppliedSequence: number;
}

export interface SendReceipt {
  runId: string;
  topicId?: string;
}

export interface HostToolResult {
  output: unknown;
  artifacts?: ({ name: string; mimeType: string } & ({ text: string } | { base64: string }))[];
}

export interface Checkpoint {
  range: { start: string; end: string };
  constraints: string[];
  exactValues: string[];
  completed: string[];
  unresolved: string[];
  refs: string[];
}

export function boundText(text: string, bytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.byteLength <= bytes) return text;
  return encoded.subarray(0, Math.max(0, bytes - 3)).toString("utf8").replace(/\uFFFD$/, "") + "…";
}

export function errorMessage(error: unknown, secret?: string): string {
  let message = error instanceof Error ? error.message : typeof error === "string" ? error : "操作失败。";
  if (secret) message = message.replaceAll(secret, "[已隐藏]");
  return boundText(message.replace(/\b(Bearer\s+)[^\s"'，。]+/gi, "$1[已隐藏]"), 1_200);
}

export type {
  A2UIActionSpec,
  A2UIComponent,
  A2UIEffect,
  A2UIKeyValueItem,
  A2UIKeyValueLayout,
  A2UIKeyValueListDensity,
  A2UIKeyValueListPresentation,
  A2UIKeyValueListValueStyle,
  A2UIListItem,
  A2UIMessage,
  A2UIOption,
  A2UIResponse,
  A2UISurfaceState,
  A2UITone,
  A2UIUserAction,
  A2UIValue,
} from "./a2ui.ts";

export type {
  BuiltinConnectorPlatform,
  ConnectorAttachmentKind,
  ConnectorCapabilities,
  ConnectorDefaultPolicies,
  ConnectorEndpointStatus,
  ConnectorFieldOption,
  ConnectorFieldSpec,
  ConnectorFieldType,
  ConnectorGroupPolicy,
  ConnectorGroupReplyMode,
  ConnectorIdentityKind,
  ConnectorMode,
  ConnectorOutboundPolicy,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorPlatformRole,
  ConnectorPluginQrBeginInput,
  ConnectorPluginQrBeginResult,
  ConnectorPluginQrPollResult,
  ConnectorRelayPolicy,
  ConnectorReplyMode,
  ConnectorScopePolicy,
  ConnectorSecretFieldSpec,
  ConnectorSecretPayload,
  ConnectorSidecarInstallManager,
  ConnectorSidecarSource,
  ConnectorSidecarStatus,
  ConnectorSourceKind,
  ConnectorTriagePolicy,
  ConnectorTrustScope,
  ConnectorVerifyResult,
  DownloadedAttachment,
  ExternalActorAlias,
  ExternalChannelLink,
  ExternalConnectorPlatform,
  ExternalEventRecord,
  GroupRelayChain,
  InboundAttachment,
  OutboundAttachment,
  PartnerBinding,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
  PlatformEndpoint,
  PlatformEndpointBindingRef,
  PlatformEndpointConfig,
  PlatformEndpointSummary,
  PlatformEndpointUpsertInput,
  PluginConnectorContribution,
  PluginSidecarInstallJob,
  RelayRuntimeContext,
  TriageLevel,
} from "./connectors/types.ts";

export type {
  KeylinePluginImportPreview,
  KeylinePluginManifest,
  KeylinePluginPermission,
  KeylinePluginRecord,
  KeylinePluginSidecarStatus,
} from "./plugins/types.ts";
