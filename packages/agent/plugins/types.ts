import type {
  ConnectorFieldSpec,
  ConnectorPlatform,
  ConnectorSecretFieldSpec,
  ConnectorSidecarInstallManager,
  ConnectorSidecarSource,
  ExternalConnectorPlatform,
  PluginConnectorContribution,
  PluginSidecarInstallJob,
} from "../connectors/types.ts";
import type { ApplyWorkspaceChangesResult, WorkspaceDiffSummary } from "../workspace-diff.ts";
import type { A2UISurfaceState } from "../a2ui.ts";
import type { CapabilityDeclarations } from "./capability-types.ts";
import type { MicroToolTriggerIntent, ToolRegistryRecord } from "../protocol.ts";

export const KEYLINE_PLUGIN_SCHEMA_VERSION = 1 as const;
export const MAX_SUPPORTED_PLUGIN_SCHEMA = 4 as const;
export const KEYLINE_CAPABILITY_SCHEMA_VERSION = 2 as const;
export const KEYLINE_PLUGIN_MANIFEST_FILE = "manifest.json";
export const KEYLINE_PLUGIN_REGISTRY_FILE = "registry.json";
export const KEYLINE_PLUGIN_BINDINGS_FILE = "project-bindings.json";
export const KEYLINE_PLUGINS_DIR_NAME = "plugins";
export const KEYLINE_PLUGINS_DATA_DIR_NAME = "plugins-data";

export type KeylinePluginOs = "macos" | "windows" | "linux";
export type PluginLocale = "zh-CN" | "en-US";

export interface PluginFieldLocaleOverlay {
  label?: string;
  placeholder?: string;
  help?: string;
  options?: Record<string, string>;
}

export interface PluginManifestLocaleOverlay {
  name?: string;
  shortName?: string;
  category?: string;
  tagline?: string;
  riskNotice?: string;
  sidecarInstallDescription?: string;
  workspacePanels?: Record<string, { title?: string }>;
  contextActions?: Record<string, { label?: string }>;
  workspaceHooks?: Record<string, { label?: string }>;
  workspaceDiff?: Record<string, { label?: string }>;
  statusBadges?: Record<string, { label?: string }>;
  projectSettings?: Record<string, {
    title?: string;
    description?: string;
    fields?: Record<string, PluginFieldLocaleOverlay>;
    secretFields?: Record<string, PluginFieldLocaleOverlay>;
  }>;
  connectors?: Record<string, {
    configFields?: Record<string, PluginFieldLocaleOverlay>;
    secretFields?: Record<string, PluginFieldLocaleOverlay>;
  }>;
  executionBackends?: Record<string, { label?: string; description?: string }>;
  agentTools?: Record<string, { description?: string }>;
  microTools?: Record<string, { title?: string; description?: string }>;
  islandWidgets?: Record<string, { title?: string; description?: string }>;
}

export type KeylinePluginPermission =
  | "net:localhost"
  | "net:all"
  | "fs:data"
  | "fs:project"
  | "process:sidecar"
  | "process:exec"
  | "pty:spawn"
  | "workspace:hooks"
  | "workspace:backend"
  | "ui:webview"
  | "storage"
  | "secrets";

export const KEYLINE_PLUGIN_ELEVATED_PERMISSIONS: readonly KeylinePluginPermission[] = [
  "fs:project",
  "process:sidecar",
  "process:exec",
  "pty:spawn",
  "workspace:hooks",
  "workspace:backend",
  "ui:webview",
];

export type KeylinePluginRuntimeMode = "daemon" | "sandbox-fn" | "declarative";

export interface KeylinePluginSidecarInstallSpec {
  manager: ConnectorSidecarInstallManager;
  packageName: string;
  description?: string;
}

export interface KeylinePluginSidecarSpec {
  /** Relative executable path inside package (e.g. `bin/keyline-pty-daemon`) or safe binary name on PATH. */
  command: string;
  args?: string[];
  env?: Record<string, string>;
  healthcheckUrl?: string;
  /** Optional relative or template Unix domain socket path probed to detect a detached live sidecar. */
  socketPath?: string;
  /** When true, the sidecar runs detached in its own session and survives Keyline daemon restarts (e.g. PTY daemon). */
  detached?: boolean;
  startupTimeoutMs?: number;
  autoStart?: boolean;
  toggleConfigKey?: string;
  restartPolicy?: "never" | "on-failure";
  install?: KeylinePluginSidecarInstallSpec;
}

export interface KeylinePluginRuntimeSpec {
  mode: KeylinePluginRuntimeMode;
  transport: "stdio";
  /** Relative path to entry script (e.g. `plugin.mjs` / `bridge.mjs`). */
  entry: string;
  permissions: KeylinePluginPermission[];
  /** Start the managed runtime when the plugin is loaded or enabled. */
  startOnEnable?: boolean;
  sidecar?: KeylinePluginSidecarSpec;
}

export type PluginWorkspacePanelSlot = "conversation.sidebar" | "conversation.bottom_drawer";

export interface PluginWorkspacePanelContribution {
  id: string;
  title: string;
  icon?: string;
  slot: PluginWorkspacePanelSlot;
  ui: "webview" | "a2ui";
  /** Relative HTML entry path inside plugin package when `ui === "webview"`. */
  entry?: string;
  /** Safe deterministic `when` clause controlling organic visibility (e.g. `project.hasWorkspace || matter.hasWorktree`). */
  when?: string;
  /** Optional keyboard shortcut hint (e.g. `Mod+J`). */
  shortcut?: string;
  /** Preferred default height in pixels when rendered in `conversation.bottom_drawer`. */
  defaultHeight?: number;
  /** Display priority (higher appears earlier). */
  priority?: number;
}

export type PluginContextActionSlot =
  | "async_command.actions"
  | "workspace_diff.actions"
  | "run_step.actions"
  | "desk.header";

export interface PluginContextActionContribution {
  id: string;
  label: string;
  icon?: string;
  slot: PluginContextActionSlot;
  when?: string;
  /** Optional panel ID in the same plugin to open automatically when this action is clicked. */
  targetPanelId?: string;
  /** RPC method invoked on the plugin when triggered (defaults to `action.invoke`). */
  rpcMethod?: string;
  tone?: "default" | "accent" | "warn";
}

export type PluginWorkspaceHookEvent = "onResolve" | "onContext" | "onPrepare" | "onTeardown";

export interface PluginWorkspaceHookContribution {
  events: readonly PluginWorkspaceHookEvent[];
  label?: string;
  priority?: number;
}

export interface PluginWorkspaceDiffContribution {
  id: string;
  label?: string;
  priority?: number;
}

export interface PluginProjectSettingsContribution {
  id: string;
  title: string;
  description?: string;
  fields: readonly ConnectorFieldSpec[];
  secretFields?: readonly ConnectorSecretFieldSpec[];
}

export interface PluginStatusBadgeContribution {
  id: string;
  slot: "desk.header" | "matter.header";
  label?: string;
  when?: string;
  /** Optional panel ID in the same plugin opened when clicking this static header badge. */
  targetPanelId?: string;
  tone?: "neutral" | "ok" | "warn" | "accent";
}

export type ExecutionIsolationStrength = "process" | "container" | "remote_vm";

export interface PluginExecutionBackendContribution {
  /** Backend sub-id inside this plugin (full backendId becomes `ext:<slug>:<id>`). */
  id: string;
  label: string;
  description?: string;
  isolationStrength: ExecutionIsolationStrength;
  supportsPty?: boolean;
  supportsPortForward?: boolean;
  supportsHostTunnel?: boolean;
  supportsMigration?: boolean;
  configFields?: readonly ConnectorFieldSpec[];
}

export interface PluginAgentToolContribution {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  riskLevel?: "read" | "write";
}

export interface PluginMicroToolContribution {
  slug: string;
  title: string;
  description: string;
  entry: string;
  ui?: "a2ui" | "schema" | "webview";
  /** Retained when reading legacy manifests. Tool launch remains independent of projects. */
  scopeMode?: "global" | "project_bound";
  keywords?: string[];
  triggers?: MicroToolTriggerIntent[];
  permissions?: string[];
  inputSchema?: Record<string, unknown>;
  defaultWindowSize?: { width: number; height: number };
}

export interface ResolvedPluginMicroTool {
  pluginSlug: string;
  pluginName: string;
  toolSlug: string;
  packageDir: string;
  entry: string;
  ui: "a2ui" | "schema" | "webview";
  record: ToolRegistryRecord;
}

export type IslandCompactKind = "dot" | "ring" | "metric" | "progress" | "ticker";
export type IslandExpandedUiMode = "template" | "a2ui" | "webview";
export type IslandWidgetSpan = "half" | "full";
export type IslandWidgetHeight = "sm" | "md";
export type IslandTone = "neutral" | "accent" | "ok" | "warn" | "danger";

export type IslandActionDescriptor =
  | { kind: "rpc"; method: string; params?: Record<string, unknown> }
  | { kind: "open_workspace"; target?: Record<string, unknown> }
  | { kind: "open_panel"; pluginSlug?: string; panelId: string; payload?: Record<string, unknown> }
  | { kind: "open_url"; url: string; title?: string }
  | { kind: "copy"; text: string }
  | { kind: "reveal_path"; path: string };

export interface IslandCompactState {
  kind?: IslandCompactKind;
  icon?: string;
  label?: string;
  value?: string;
  percent?: number;
  tone?: IslandTone;
  pulse?: boolean;
  tooltip?: string;
}

export interface IslandActionButton {
  id: string;
  label: string;
  icon?: string;
  tone?: IslandTone;
  action: IslandActionDescriptor;
}

export type IslandExpandedTemplatePayload =
  | {
      template: "ring-grid";
      rings: Array<{
        id: string;
        label: string;
        valueText: string;
        percent?: number;
        tone?: IslandTone;
        icon?: string;
        detail?: string;
        action?: IslandActionDescriptor;
      }>;
    }
  | {
      template: "metric-tiles";
      tiles: Array<{
        id: string;
        label: string;
        value: string;
        sublabel?: string;
        tone?: IslandTone;
        action?: IslandActionDescriptor;
      }>;
    }
  | {
      template: "status-list";
      items: Array<{
        id: string;
        title: string;
        subtitle?: string;
        badge?: string;
        tone?: IslandTone;
        actionLabel?: string;
        action?: IslandActionDescriptor;
      }>;
      emptyText?: string;
    }
  | {
      template: "media-bar";
      title: string;
      subtitle?: string;
      progress?: number;
      tone?: IslandTone;
      actions?: IslandActionButton[];
    };

export type IslandExpandedState =
  | {
      ui: "template";
      payload: IslandExpandedTemplatePayload;
      footerActions?: IslandActionButton[];
    }
  | {
      ui: "a2ui";
      surface: A2UISurfaceState;
    }
  | {
      ui: "webview";
      data?: Record<string, unknown>;
    };

export interface PluginIslandWidgetContribution {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  compact?: {
    preferredSide?: "left" | "right";
    kind: IslandCompactKind;
  };
  expanded?: {
    ui: IslandExpandedUiMode;
    entry?: string;
    defaultSpan?: IslandWidgetSpan;
    supportedSpans?: readonly IslandWidgetSpan[];
    height?: IslandWidgetHeight;
  };
  supportsAlerts?: boolean;
  when?: "always" | "when_active";
  priority?: number;
}

export interface IslandWidgetRuntimeState {
  pluginSlug: string;
  widgetId: string;
  active: boolean;
  updatedAt: number;
  expiresAt?: number;
  priority?: number;
  compact?: IslandCompactState;
  expanded?: IslandExpandedState;
}

export interface IslandPluginAlert {
  id: string;
  pluginSlug: string;
  widgetId: string;
  title: string;
  subtitle?: string;
  body?: string;
  icon?: string;
  tone: IslandTone;
  priority?: number;
  durationMs?: number;
  actions?: IslandActionButton[];
  createdAt: number;
}

export interface ResolvedIslandWidgetDescriptor {
  key: string;
  pluginSlug: string;
  pluginName: string;
  pluginIconDataUrl?: string;
  widgetId: string;
  title: string;
  description?: string;
  icon?: string;
  compact?: {
    preferredSide: "left" | "right";
    kind: IslandCompactKind;
  };
  expanded?: {
    ui: IslandExpandedUiMode;
    entry?: string;
    defaultSpan: IslandWidgetSpan;
    supportedSpans: IslandWidgetSpan[];
    height: IslandWidgetHeight;
  };
  supportsAlerts: boolean;
  when: "always" | "when_active";
  priority: number;
  running: boolean;
  state?: IslandWidgetRuntimeState;
}

export interface PluginIslandSnapshotResponse {
  widgets: ResolvedIslandWidgetDescriptor[];
  alerts: IslandPluginAlert[];
  updatedAt: number;
}

export interface PluginLegacyGuidanceContribution {
  skillIds: readonly string[];
  ownedMcpServers?: readonly { id?: string; argContains?: string }[];
  hasDynamicPrompt?: boolean;
  hasWritableDirs?: boolean;
}

export interface PluginWorkspaceRpcContribution {
  methods: readonly string[];
  setupMethods?: readonly string[];
}

export interface PluginMicroToolHostApiContribution {
  method: string;
  permission: string;
  description: string;
  riskLevel: "read" | "write";
  auditCategory?: import("../audit-store.ts").AuditCategory;
  requiredArgs?: readonly string[];
}

export interface PluginLegacyToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  riskLevel?: "read" | "write";
  externalTrustAllowed?: boolean;
  requiresOwner?: boolean;
  /** Optional MCP policy flag (e.g. `partnerAdmin` or `schedule`) required to expose this tool. */
  requiresPolicyFlag?: string;
}

export interface PluginLegacyToolNormalizeRule {
  tool: string;
  /** Mode for normalizing legacy tool calls cleanly without in-process code. */
  kind: "action_dispatch" | "query_dispatch";
  actionArg?: string;
  sessionArg?: string;
  defaultAction?: string;
  sessionDefaultAction?: string;
  dispatchMap?: Record<string, string>;
  queryArg?: string;
  targetTool?: string;
}

export interface PluginLegacyActionMapping {
  legacyTool: string;
  actionIds: readonly string[];
  endpointArg?: string;
  /** Input key mapping from legacy arg name -> capability input key (or direct pass-through if omitted). */
  argMap?: Record<string, string>;
  /** Static defaults merged into mapped input. */
  defaults?: Record<string, unknown>;
}

export interface PluginLegacyToolsContribution {
  platform: string;
  slug?: string;
  toolset?: {
    id: string;
    summary: string;
    skillHint?: string;
    matchPattern: string;
    matchProjectUrls?: boolean;
  };
  aliases?: Record<string, string>;
  normalizeRules?: readonly PluginLegacyToolNormalizeRule[];
  wantsBrowserExcludePattern?: string;
  readOnlyTools?: readonly string[];
  hiddenInReadOnly?: readonly string[];
  stagedActions?: readonly string[];
  actionLabels?: Record<string, string>;
  tools: readonly PluginLegacyToolSchema[];
  legacyActionMappings?: readonly PluginLegacyActionMapping[];
}

export interface PluginAutomationSourceSpec {
  kind: string;
  defaultIntervalSec: number;
  seedExistingDefault?: boolean;
}

export interface PluginAutomationContribution {
  sources?: readonly PluginAutomationSourceSpec[];
  stagedActions?: readonly { type: string; label: string }[];
  supportsDraft?: boolean;
}

export interface PluginBackgroundRuntimeContribution {
  syncEntity?: string;
  watcherSummaryPrefix?: string;
  watcherSummaryHeaderTemplate?: string;
}

export interface PluginRepositoryMaintenancePolicy {
  id: string;
  repository: string;
  host?: string;
  apiBaseUrl?: string;
  baseBranch: string;
  branchPrefix: string;
  actions: readonly string[];
  approvalSummary: string;
  approvalSummaryEn?: string;
  repairSummary: string;
  legacyGrantPluginVersion?: string;
}

export interface PluginRepositoryDeliveryContribution {
  remoteProviders: readonly string[];
  supportsAutomation?: boolean;
  maintenancePolicies?: readonly PluginRepositoryMaintenancePolicy[];
}

export interface KeylinePluginContributes extends Partial<CapabilityDeclarations> {
  /** Static JSON path inside package describing Settings/Partner UI (`ui/index.json`). */
  connectorUi?: string;
  connectors?: readonly PluginConnectorContribution[];
  legacySkills?: readonly import("./capability-types.ts").CapabilitySkillDeclaration[];
  legacyGuidance?: PluginLegacyGuidanceContribution;
  workspaceRpc?: PluginWorkspaceRpcContribution;
  microToolHostApis?: readonly PluginMicroToolHostApiContribution[];
  legacyTools?: PluginLegacyToolsContribution;
  automation?: PluginAutomationContribution;
  backgroundRuntime?: PluginBackgroundRuntimeContribution;
  repositoryDelivery?: PluginRepositoryDeliveryContribution;
  workspaceHooks?: readonly PluginWorkspaceHookContribution[];
  workspaceDiff?: readonly PluginWorkspaceDiffContribution[];
  projectSettings?: readonly PluginProjectSettingsContribution[];
  statusBadges?: readonly PluginStatusBadgeContribution[];
  workspacePanels?: readonly PluginWorkspacePanelContribution[];
  contextActions?: readonly PluginContextActionContribution[];
  executionBackends?: readonly PluginExecutionBackendContribution[];
  agentTools?: readonly PluginAgentToolContribution[];
  microTools?: readonly PluginMicroToolContribution[];
  islandWidgets?: readonly PluginIslandWidgetContribution[];
}

export interface KeylinePluginManifest {
  schemaVersion: 1 | 2 | 3 | 4;
  kind: "plugin";
  slug: string;
  name: string;
  shortName?: string;
  version: string;
  author?: string;
  category: string;
  tagline: string;
  icon?: string;
  os?: readonly KeylinePluginOs[];
  minAppVersion?: string;
  engines?: { keyline?: string };
  riskLevel: "standard" | "elevated";
  riskNotice?: string;
  runtime: KeylinePluginRuntimeSpec;
  contributes: KeylinePluginContributes;
  i18n?: Record<string, PluginManifestLocaleOverlay>;
}

export interface KeylinePluginImportPreview {
  pluginSchema?: KeylinePluginManifest["schemaVersion"];
  startOnEnable?: boolean;
  upgradeImpact?: { grants:number; partners:number; pending:number };
  addedPermissions?: KeylinePluginPermission[];
  changeKey?: string;
  format: "kplugin-zip-v1" | "directory";
  slug: string;
  name: string;
  shortName: string;
  version: string;
  author?: string;
  category: string;
  tagline: string;
  runtimeMode: KeylinePluginRuntimeMode;
  permissions: KeylinePluginPermission[];
  elevatedPermissions: KeylinePluginPermission[];
  os?: readonly KeylinePluginOs[];
  minAppVersion?: string;
  enginesKeyline?: string;
  riskLevel: "standard" | "elevated";
  riskNotice?: string;
  contributionSummary: {
    accounts?: number;
    actions?: number;
    resources?: number;
    eventSources?: number;
    webApps?: number;
    skills?: number;
    connectors: number;
    workspaceHooks: number;
    workspaceDiff?: number;
    projectSettings: number;
    statusBadges: number;
    workspacePanels: number;
    contextActions: number;
    executionBackends: number;
    agentTools: number;
    microTools: number;
    islandWidgets?: number;
  };
  supportsSidecar: boolean;
  sidecarCommand?: string;
  sidecarDetached?: boolean;
  sidecarInstallManager?: ConnectorSidecarInstallManager;
  sidecarInstallPackage?: string;
  fileCount: number;
  totalBytes: number;
  hasChecksums: boolean;
  checksumVerified: boolean;
  publisherFingerprint?: string;
  iconDataUrl?: string;
  isUpgrade: boolean;
  existingVersion?: string;
}

export interface KeylinePluginSidecarStatus {
  slug: string;
  configured: boolean;
  command?: string;
  detached?: boolean;
  installed: boolean;
  running: boolean;
  source?: ConnectorSidecarSource;
  pid?: number;
  resolvedPath?: string;
  socketPath?: string;
  canAutoInstall: boolean;
  installManager?: ConnectorSidecarInstallManager;
  installPackage?: string;
  installDescription?: string;
  lastError?: string;
  job?: PluginSidecarInstallJob;
}

export interface KeylinePluginRecord {
  slug: string;
  enabled: boolean;
  /** Per package import, unchanged by toggles and restarts. Older installs have no ID. */
  packageInstallId?: string;
  installedAt: number;
  updatedAt: number;
  packageDir: string;
  dataDir: string;
  checksumVerified: boolean;
  publisherFingerprint?: string;
  fileCount: number;
  totalBytes: number;
  iconDataUrl?: string;
  manifest: KeylinePluginManifest;
  running: boolean;
  lastError?: string;
  sidecar?: KeylinePluginSidecarStatus;
  connectorPlatforms?: ConnectorPlatform[];
  connectorEndpointCount?: number;
}

export interface WorkspaceStatusBadge {
  id: string;
  pluginSlug: string;
  label: string;
  detail?: string;
  tone?: "neutral" | "ok" | "warn" | "accent";
  action?:
    | { kind: "open_browser"; url: string; title?: string }
    | { kind: "open_panel"; pluginSlug: string; panelId: string; payload?: Record<string, unknown> }
    | { kind: "copy"; text: string }
    | { kind: "rpc"; pluginSlug: string; method: string; params?: Record<string, unknown> };
}

export interface WorkspaceTaskActivity {
  /** Compact deterministic fingerprint for caching workspace context hooks. */
  signature: string;
  /** Workspace directories where this task/conversation executed runs (most recent first). */
  workspacePaths: string[];
  /** Distinct local filesystem paths touched or referenced in tool calls, messages, and docs. */
  touchedPaths: string[];
  /** Shell commands executed during this task's runs (bounded, chronological). */
  commands: string[];
  /** Backtick-quoted tokens or concise identifiers referenced in task title, docs, and replies. */
  referencedTokens: string[];
  /** Distinct http(s) URLs observed in tool outputs, messages, and documents for this task. */
  urls?: string[];
  /** Epoch ms when this task/conversation started. */
  startedAt?: number;
}

export interface WorkspaceContextSnapshot {
  matterId?: string;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  projectName?: string;
  channelId?: string;
  cwd?: string;
  baseCwd?: string;
  remoteCwd?: string;
  usedWorktree: boolean;
  /** Generic key-value context variables contributed by Workspace SPI (`onContext` / `onResolve`) plugins for `when` clauses & badge labels. */
  pluginContext?: Record<string, string | number | boolean>;
  /** Generic, domain-agnostic execution activity observed for the current Matter/conversation (paths, commands, workspace dirs). */
  activity?: WorkspaceTaskActivity;
  backendId: string;
  backendIsolation?: ExecutionIsolationStrength;
  backendHandleId?: string;
  env: Record<string, string>;
  metadata: Record<string, unknown>;
  statusBadges: WorkspaceStatusBadge[];
  activeAsyncCommands: Array<{
    jobId: string;
    label: string;
    command: string;
    cwd: string;
    logPath?: string;
  }>;
  hasDiffConflicts: boolean;
  appearance?: "light" | "dark";
  themeId?: string;
  themeCssVars?: Record<string, string>;
  locale?: PluginLocale;
}

export interface WorkspaceHookResolveInput {
  runId: string;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  projectName?: string;
  channelId?: string;
  baseCwd?: string;
  /** Optional explicit directory bound by the user/plugin on this Matter (separate from project default `baseCwd`). */
  boundWorkspacePath?: string;
  policy: "shared" | "isolated_dir" | "git_worktree";
  projectConfig?: Record<string, unknown>;
}

export interface WorkspaceHookResolveResult {
  handled?: boolean;
  cwd?: string;
  baseCwd?: string;
  usedWorktree?: boolean;
  /** When true, core treats the resolved workspace as persistent and never auto-deletes it or tears down its session on turn end. */
  persistent?: boolean;
  /** When true, core skips its fallback non-Git copy snapshot cleanly without emitting a warning. */
  skipSnapshot?: boolean;
  contextVars?: Record<string, string | number | boolean>;
  statusBadges?: Omit<WorkspaceStatusBadge, "pluginSlug">[];
  warnings?: string[];
}

export interface AggregatedWorkspaceResolveResult {
  handled: boolean;
  pluginSlug?: string;
  cwd?: string;
  baseCwd?: string;
  usedWorktree?: boolean;
  persistent?: boolean;
  skipSnapshot?: boolean;
  contextVars: Record<string, string | number | boolean>;
  statusBadges: WorkspaceStatusBadge[];
  warnings: string[];
}

export interface WorkspaceHookContextInput {
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  projectName?: string;
  channelId?: string;
  cwd?: string;
  baseCwd?: string;
  activity?: WorkspaceTaskActivity;
  projectConfig?: Record<string, unknown>;
}

export interface WorkspaceHookContextResult {
  usedWorktree?: boolean;
  contextVars?: Record<string, string | number | boolean>;
  statusBadges?: Omit<WorkspaceStatusBadge, "pluginSlug">[];
}

export interface AggregatedWorkspaceContextResult {
  usedWorktree?: boolean;
  contextVars: Record<string, string | number | boolean>;
  statusBadges: WorkspaceStatusBadge[];
}

export interface WorkspaceDiffProviderInput {
  workspaceDir: string;
  targetDir?: string;
  projectId?: string;
  projectConfig?: Record<string, unknown>;
}

export interface WorkspaceDiffApplyProviderInput extends WorkspaceDiffProviderInput {
  paths?: readonly string[];
  force?: boolean;
  branchName?: string;
  commitMessage?: string;
}

export interface WorkspaceDiffProviderResponse {
  handled?: boolean;
  summary?: WorkspaceDiffSummary;
  hasChanges?: boolean;
  result?: ApplyWorkspaceChangesResult | { discarded: boolean; removedWorktree: boolean };
}

export interface WorkspaceHookPrepareInput {
  runId: string;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  projectName?: string;
  channelId?: string;
  baseCwd?: string;
  cwd: string;
  policy: "shared" | "isolated_dir" | "git_worktree";
  usedWorktree: boolean;
  backendId: string;
  backendHandleId?: string;
  projectConfig?: Record<string, unknown>;
}

export interface WorkspaceHookPrepareResult {
  env?: Record<string, string>;
  extraWritableDirs?: string[];
  promptNotes?: string[];
  metadata?: Record<string, unknown>;
  statusBadges?: Omit<WorkspaceStatusBadge, "pluginSlug">[];
  warnings?: string[];
}

export interface AggregatedWorkspacePrepareResult {
  env: Record<string, string>;
  extraWritableDirs: string[];
  promptNotes: string[];
  metadata: Record<string, unknown>;
  statusBadges: WorkspaceStatusBadge[];
  warnings: string[];
}

export interface WorkspaceHookTeardownInput {
  runId: string;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  baseCwd?: string;
  cwd: string;
  usedWorktree: boolean;
  backendId: string;
  backendHandleId?: string;
  metadata?: Record<string, unknown>;
  projectConfig?: Record<string, unknown>;
}

export interface ResolvedWorkspacePanelContribution {
  pluginSlug: string;
  pluginName: string;
  panelId: string;
  title: string;
  icon?: string;
  slot: PluginWorkspacePanelSlot;
  ui: "webview" | "a2ui";
  entry?: string;
  shortcut?: string;
  defaultHeight?: number;
  priority: number;
}

export interface ResolvedContextActionContribution {
  pluginSlug: string;
  pluginName: string;
  actionId: string;
  label: string;
  icon?: string;
  slot: PluginContextActionSlot;
  targetPanelId?: string;
  rpcMethod: string;
  tone: "default" | "accent" | "warn";
}

export interface ResolvedProjectSettingsSection {
  pluginSlug: string;
  pluginName: string;
  sectionId: string;
  title: string;
  description?: string;
  fields: readonly ConnectorFieldSpec[];
  values: Record<string, unknown>;
}

export interface ExecutionBackendDescriptor {
  /** `"local"` or `"ext:<slug>:<backendId>"`. */
  id: string;
  pluginSlug?: string;
  pluginName?: string;
  backendSubId: string;
  label: string;
  description: string;
  isolationStrength: ExecutionIsolationStrength;
  supportsPty: boolean;
  supportsPortForward: boolean;
  supportsHostTunnel: boolean;
  supportsMigration: boolean;
  available: boolean;
  availabilityMessage?: string;
  configFields?: readonly ConnectorFieldSpec[];
  targets?: Array<{ id: string; label: string; detail?: string }>;
}

export interface ExecutionBackendPrepareRequest {
  runId: string;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  baseCwd?: string;
  localWorktreePath?: string;
  policy: "shared" | "isolated_dir" | "git_worktree";
  env?: Record<string, string>;
  config?: Record<string, unknown>;
}

export interface ExecutionBackendPrepareResult {
  handleId: string;
  backendId: string;
  cwd: string;
  remoteCwd?: string;
  usedWorktree: boolean;
  isolationStrength: ExecutionIsolationStrength;
  env?: Record<string, string>;
  metadata?: Record<string, unknown>;
  statusBadges?: Omit<WorkspaceStatusBadge, "pluginSlug">[];
  promptNotes?: string[];
  warnings?: string[];
}

export interface ExecutionBackendSpawnSpec {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export interface ExecutionBackendSpawnResult {
  exitCode: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  durationMs: number;
}

export interface ExecutionBackendFsEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mtimeMs?: number;
}

export interface ExecutionBackendHostTunnelResult {
  tunnelId: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  url: string;
}

export interface ExecutionBackendPortForwardResult {
  forwardId: string;
  remotePort: number;
  localHost: string;
  localPort: number;
  url: string;
}

export interface ExecutionBackendPtyAttachSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  label?: string;
}

export interface ExecutionBackendProvider {
  readonly id: string;
  readonly descriptor: ExecutionBackendDescriptor;
  probe(config?: Record<string, unknown>): Promise<{ available: boolean; message?: string; targets?: Array<{ id: string; label: string; detail?: string }> }>;
  prepareWorkspace(req: ExecutionBackendPrepareRequest): Promise<ExecutionBackendPrepareResult>;
  teardownWorkspace(handleId: string): Promise<void>;
  spawnProcess(handleId: string, spec: ExecutionBackendSpawnSpec): Promise<ExecutionBackendSpawnResult>;
  fsListDir(handleId: string, relPath?: string): Promise<ExecutionBackendFsEntry[]>;
  fsReadFile(handleId: string, relPath: string, opts?: { maxBytes?: number }): Promise<{ content: string; encoding: "utf8" | "base64"; size: number }>;
  fsWriteFile(handleId: string, relPath: string, content: string, encoding?: "utf8" | "base64"): Promise<{ bytes: number }>;
  gitDiff?(handleId: string): Promise<WorkspaceDiffSummary>;
  exposeHostEndpoint?(handleId: string, opts: { localPort: number; label?: string }): Promise<ExecutionBackendHostTunnelResult>;
  forwardRemotePort?(handleId: string, opts: { remotePort: number; label?: string }): Promise<ExecutionBackendPortForwardResult>;
  getPtyAttachCommand?(handleId: string, opts?: { cwd?: string }): Promise<ExecutionBackendPtyAttachSpec>;
}

export interface PluginRuntimeEvent {
  pluginSlug: string;
  event: string;
  payload: unknown;
  timestamp: number;
}

export interface ProjectExecutionBinding {
  projectId: string;
  backendId: string;
  backendConfig: Record<string, unknown>;
  updatedAt: number;
}

export interface PartnerExecutionBinding {
  agentId: string;
  backendId: string;
  backendConfig: Record<string, unknown>;
  updatedAt: number;
}

export interface WorkspacePluginContributionsResponse {
  context: WorkspaceContextSnapshot;
  panels: ResolvedWorkspacePanelContribution[];
  actions: Record<PluginContextActionSlot, ResolvedContextActionContribution[]>;
  badges: WorkspaceStatusBadge[];
}
