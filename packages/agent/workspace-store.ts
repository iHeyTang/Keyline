import { parseMaterialInput } from "./material-input.ts";
import { parseToolRecommendation } from "./tool-recommendation.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { createSideChatChannelId, isSideChatChannelRef } from "./task-side-chat.ts";
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { localRuntimePath } from "./windows-path.ts";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { deriveInternalAgentSlug, resolveMentionToken } from "./agent-mention.ts";
import { BUILTIN_TOOL_SYNC_ITEMS } from "./builtin-tools.ts";

const SEPARATE_CACHE_PRESETS_SQL = [...SEPARATE_CACHE_ACCOUNTING_PRESETS]
  .map((preset) => `'${preset.replace(/'/g, "''")}'`)
  .join(", ");

const LEDGER_EFFECTIVE_INPUT_SQL = `(CASE
  WHEN COALESCE(u.cached_input_tokens, 0) + COALESCE(u.cache_write_tokens, 0) > u.input_tokens
    OR LOWER(COALESCE(
      NULLIF(TRIM(rp.preset), ''),
      CASE
        WHEN u.provider_id LIKE 'rt:%' THEN
          CASE
            WHEN instr(substr(u.provider_id, 4), ':') > 0
              THEN substr(substr(u.provider_id, 4), 1, instr(substr(u.provider_id, 4), ':') - 1)
            ELSE substr(u.provider_id, 4)
          END
        ELSE ''
      END
    )) IN (${SEPARATE_CACHE_PRESETS_SQL})
  THEN u.input_tokens + COALESCE(u.cached_input_tokens, 0) + COALESCE(u.cache_write_tokens, 0)
  ELSE u.input_tokens
END)`;

const BUILTIN_TOOL_ORDER = new Map(BUILTIN_TOOL_SYNC_ITEMS.map((item, index) => [item.id, index]));
import { normalizeOrgNameMentionsToVariable } from "./org-prompt.ts";
import { normalizeQuickActionRouting, type QuickActionRoutingConfig } from "./quick-action-routing.ts";
import { SEPARATE_CACHE_ACCOUNTING_PRESETS } from "./execution-trace.ts";
import { evictDeliveredSystemContextDigest } from "./runtime-adapter.ts";
import { ALL_RUNTIME_PRESETS } from "./runtime-catalog.ts";
import { slugifyProjectName } from "./project-wiki.ts";
import {
  DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, DEFAULT_EXECUTION_SAFETY_MODE, UNBOUND_RUNTIME_PROVIDER_ID,
  DEFAULT_SECRETARY_AGENT_ID, DEFAULT_SECRETARY_CHANNEL_ID, MICRO_TOOL_TRIGGER_INTENTS, boundText,
  type ActivityFeedItem, type AgentAvatar, type AgentContextResource, type AgentContextRules,
  type PartnerIdentitySummary,
  type AgentMcpPolicy, type AgentMcpServerConfig, type AgentMemoryMode, type AgentMofliConfig, type AgentProfile, type AgentProfileInput,
  type ApprovalActionKind, type ApprovalRequest, type ApprovalRequestInput, type ApprovalStatus,
  type BuiltinToolSyncItem,
  type Channel, type ChannelGuardrails, type ChannelInput, type ChannelKind, type ChannelMember,
  type ChannelMemberInput, type ChannelRole, type ChannelSession, type ChannelSessionStatus,
  type CloudSpaceRole,
  type DecisionOption, type ExecutionSafetyMode,
  type MailboxKind, type MailboxMessage, type MailboxMessageInput,
  type MatterDocument, type MatterDocumentFormat, type MatterDocumentInput, type MatterDocumentKind,
  type MatterDocumentRevision, type MatterDocumentStatus, type MatterEdge,
  type McpServerInput, type McpServerRecord, type McpServerTransport,
  type MicroToolTriggerIntent,
  type Organization, type OrganizationInput,
  type SpaceDeviceBinding, type SpaceDeviceBindingInput,
  type SpacePeerAuditLogRecord, type SpacePeerAuditVerdict,
  type SpacePeerQueuedJob, type SpacePeerQueuedJobInput, type SpacePeerQueueStatus,
  type TaskProject, type TaskProjectInput, type TaskTargetNodeSpec,
  type QuickAction, type QuickActionAcceptsInput, type QuickActionInput, type QuickActionKind, type QuickActionRunMode, type QuickActionTransform,
  type ReviewVerdict, type RuntimeKind, type RuntimePreset, type RuntimeProviderInput, type RuntimeProviderRecord,
  type TaskReview, type ToolEmbedRecord, type ToolRegistryInput, type ToolRegistryRecord, type ToolSourceKind,
  type UsageLedgerRecord, type WorkingRoutine, type WorkingRoutineStatus, type WorkspacePolicy,
} from "./protocol.ts";
import { normalizeWorkingRoutineInput } from "./working-routines.ts";
import {
  RUNTIME_KINDS,
  SAFETY_MODES,
  RUNTIME_PRESETS,
  WORKSPACE_POLICIES,
  MEMORY_MODES,
  CHANNEL_KINDS,
  CHANNEL_ROLES,
  MAILBOX_KINDS,
  DECIDED_REVIEW_VERDICTS,
  RESOLVED_APPROVAL_STATUSES,
  APPROVAL_ACTIONS,
  APPROVAL_STATUSES,
  QUICK_ACTION_KINDS,
  QUICK_ACTION_TRANSFORMS,
  QUICK_ACTION_ACCEPTS,
  CONTEXT_RESOURCES,
  normalizeQuickActionExtensions,
  normalizeMatchRulesList,
  normalizeMofliConfig,
  normalizeContextRules,
  BUILTIN_PAPERCLIP_META,
  SAFE_ID,
  SAFE_SLUG,
  DEFAULT_MCP_POLICY,
  DEFAULT_CHANNEL_GUARDRAILS,
  DEFAULT_TASK_IDLE_TIMEOUT_MS,
  DEFAULT_TASK_TOTAL_TIMEOUT_MS,
  LEGACY_DEFAULT_TASK_TIMEOUT_MS,
  parseJson,
  assertId,
  assertText,
  assertOptionalPath,
  SAFE_MCP_SERVER_ID,
  normalizeStringRecord,
  normalizeAgentMcpServers,
  FIRST_AGENT_DEFAULT_SKILL_IDS,
  FIRST_AGENT_DEFAULT_EXTENSION_IDS,
  normalizeMcpPolicy,
  normalizeGuardrails,
  assertStringArray,
  normalizeJsonObject,
  providerFromRow,
  organizationFromRow,
  taskProjectFromRow,
  spaceDeviceBindingFromRow,
  normalizeSpaceKey,
  deriveSpaceKey,
  agentFromRow,
  memberFromRow,
  sessionFromRow,
  mailFromRow,
  reviewFromRow,
  normalizeDecisionOptions,
  approvalFromRow,
  type ProviderRow,
  type OrganizationRow,
  type TaskProjectRow,
  type SpaceDeviceBindingRow,
  type AgentRow,
  type ChannelRow,
  type MemberRow,
  type SessionRow,
  type MailboxRow,
  type ReviewRow,
  type ApprovalRow,
} from "./workspace-store-mappers.ts";

export {
  DEFAULT_CHANNEL_GUARDRAILS,
  DEFAULT_MCP_POLICY,
  DEFAULT_TASK_IDLE_TIMEOUT_MS,
  DEFAULT_TASK_TOTAL_TIMEOUT_MS,
  LEGACY_DEFAULT_TASK_TIMEOUT_MS,
  FIRST_AGENT_DEFAULT_EXTENSION_IDS,
  FIRST_AGENT_DEFAULT_SKILL_IDS,
  normalizeAgentMcpServers,
} from "./workspace-store-mappers.ts";

export class WorkspaceStore {
  private readonly db: DatabaseSync;
  private readonly dataDir?: string;

  constructor(db: DatabaseSync, dataDir?: string) {
    this.db = db;
    this.dataDir = dataDir;
  }

  private computeOrgFolderName(slug: string, orgId: string): string {
    const safeSlug = slug.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "org";
    const suffix = orgId.replace(/^org:/, "").replace(/[^a-z0-9_-]/gi, "").slice(0, 10) || "default";
    const shortSuffix = suffix.slice(0, 8);
    return orgId === "org:default"
      ? "default"
      : (safeSlug.includes(shortSuffix) ? safeSlug : `${safeSlug}-${shortSuffix}`);
  }

  private computeLegacyOrgDir(slug: string, orgId: string): string | undefined {
    if (!this.dataDir) return undefined;
    return join(this.dataDir, "orgs", this.computeOrgFolderName(slug, orgId));
  }

  private computeOrgStateDir(slug: string, orgId: string): string | undefined {
    if (!this.dataDir) return undefined;
    return join(this.dataDir, "runtime-state", "orgs", this.computeOrgFolderName(slug, orgId));
  }

  private computeOrgWorkspaceDir(slug: string, orgId: string): string | undefined {
    if (!this.dataDir) return undefined;
    return join(this.dataDir, "workspaces", this.computeOrgFolderName(slug, orgId));
  }

  isManagedOrgWorkspaceDir(dir?: string | null): boolean {
    if (!dir || !this.dataDir) return false;
    const target = resolve(dir);
    const managedWorkspaces = resolve(this.dataDir, "workspaces");
    const legacyOrgs = resolve(this.dataDir, "orgs");
    return target.startsWith(managedWorkspaces + sep) || target.startsWith(legacyOrgs + sep);
  }

  private isLegacyMixedOrgDir(dir?: string | null): boolean {
    if (!dir || !this.dataDir) return false;
    const target = resolve(dir);
    const legacyOrgs = resolve(this.dataDir, "orgs");
    return target.startsWith(legacyOrgs + sep);
  }

  private moveEntrySafe(srcPath: string, dstPath: string) {
    if (!existsSync(srcPath) || existsSync(dstPath)) return;
    mkdirSync(resolve(dstPath, ".."), { recursive: true, mode: 0o700 });
    try {
      renameSync(srcPath, dstPath);
    } catch {
      cpSync(srcPath, dstPath, { recursive: true });
      rmSync(srcPath, { recursive: true, force: true });
    }
  }

  private moveDirEntriesSafe(srcDir: string, dstDir: string) {
    if (!existsSync(srcDir)) return;
    mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(srcDir)) {
      this.moveEntrySafe(join(srcDir, entry), join(dstDir, entry));
    }
    try {
      if (readdirSync(srcDir).length === 0) {
        rmSync(srcDir, { recursive: true, force: true });
      }
    } catch { /* non-fatal */ }
  }

  private migrateLegacyMixedOrgDir(legacyDir: string, stateDir: string, workspaceDir: string) {
    if (!existsSync(legacyDir) || resolve(legacyDir) === resolve(workspaceDir) || resolve(legacyDir) === resolve(stateDir)) {
      return;
    }
    // Software internal files -> stateDir
    this.moveDirEntriesSafe(join(legacyDir, "artifacts"), join(stateDir, "artifacts"));
    this.moveDirEntriesSafe(join(legacyDir, "workspaces"), join(stateDir, "runs"));
    try { rmSync(join(legacyDir, "org.json"), { force: true }); } catch { /* non-fatal */ }

    // Operable workspace files -> workspaceDir
    this.moveDirEntriesSafe(join(legacyDir, "docs"), join(workspaceDir, "shared", "docs"));
    this.moveDirEntriesSafe(join(legacyDir, "matters"), join(workspaceDir, "matters"));
    this.moveDirEntriesSafe(join(legacyDir, "agents"), join(workspaceDir, "agents"));
    this.moveDirEntriesSafe(join(legacyDir, "shared"), join(workspaceDir, "shared"));

    // Preserve any user-created top-level files from legacy org folder inside workspaceDir/shared
    try {
      for (const entry of readdirSync(legacyDir)) {
        this.moveEntrySafe(join(legacyDir, entry), join(workspaceDir, "shared", entry));
      }
      if (readdirSync(legacyDir).length === 0) {
        rmSync(legacyDir, { recursive: true, force: true });
      }
    } catch { /* non-fatal */ }
  }

  /**
   * Ensures Keyline's internal software state directory for an organization
   * (`<dataDir>/runtime-state/orgs/<folder>`). Never used as an agent cwd.
   */
  ensureOrgStateDir(
    org: Pick<Organization, "id" | "slug" | "name" | "workspaceDir" | "stateDir">,
  ): string | undefined {
    const dir = org.stateDir || this.computeOrgStateDir(org.slug, org.id);
    if (!dir) return undefined;
    mkdirSync(join(dir, "artifacts"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "agents"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "runs"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "worktrees"), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(
        join(dir, "org.json"),
        JSON.stringify({
          id: org.id,
          slug: org.slug,
          name: org.name,
          ...(org.workspaceDir ? { workspaceDir: org.workspaceDir } : {}),
          updatedAt: Date.now(),
        }, null, 2),
        { encoding: "utf8", mode: 0o600 },
      );
    } catch { /* non-fatal metadata write */ }
    return dir;
  }

  /**
   * Ensures the clean, agent-operable organization workspace directory
   * (`<dataDir>/workspaces/<folder>` by default, or a user-bound external folder).
   * Contains strictly human/agent-facing folders (`shared/`, `agents/`, `matters/`)
   * with zero internal software metadata or secrets.
   */
  ensureOrgWorkspaceDir(
    org: Pick<Organization, "id" | "slug" | "name" | "workspaceDir" | "stateDir">,
  ): string | undefined {
    const rawDir = org.workspaceDir && !this.isLegacyMixedOrgDir(org.workspaceDir)
      ? org.workspaceDir
      : this.computeOrgWorkspaceDir(org.slug, org.id);
    if (!rawDir) return undefined;
    mkdirSync(join(rawDir, "shared", "docs"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rawDir, "agents"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rawDir, "matters"), { recursive: true, mode: 0o700 });
    return rawDir;
  }

  /**
   * Ensures both the agent's persistent operable workstation inside the org workspace
   * (`<workspaceDir>/agents/<slug>`) and its private software state folder inside
   * Keyline's internal runtime state (`<stateDir>/agents/<safeId>`).
   */
  ensureAgentDirectories(
    org: Pick<Organization, "id" | "slug" | "name" | "workspaceDir" | "stateDir">,
    agent: Pick<AgentProfile, "id" | "slug" | "name">,
  ): { stateDir?: string; workspaceDir?: string } {
    const orgStateDir = this.ensureOrgStateDir(org);
    const orgWorkspaceDir = this.ensureOrgWorkspaceDir(org);
    const safeAgentId = agent.id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "agent";
    const safeAgentSlug = agent.slug.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || safeAgentId;

    let agentStateDir: string | undefined;
    if (orgStateDir) {
      agentStateDir = join(orgStateDir, "agents", safeAgentId);
      mkdirSync(agentStateDir, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(
          join(agentStateDir, "profile.json"),
          JSON.stringify({
            id: agent.id,
            slug: agent.slug,
            name: agent.name,
            updatedAt: Date.now(),
          }, null, 2),
          { encoding: "utf8", mode: 0o600 },
        );
      } catch { /* non-fatal metadata write */ }
    }

    let agentWorkspaceDir: string | undefined;
    if (orgWorkspaceDir) {
      agentWorkspaceDir = join(orgWorkspaceDir, "agents", safeAgentSlug);
      mkdirSync(agentWorkspaceDir, { recursive: true, mode: 0o700 });
    }

    return { stateDir: agentStateDir, workspaceDir: agentWorkspaceDir };
  }

  legacyOrgArtifactPath(org: Pick<Organization, "id" | "slug">, artifactId: string): string | undefined {
    const legacyDir = this.computeLegacyOrgDir(org.slug, org.id);
    return legacyDir ? join(legacyDir, "artifacts", artifactId) : undefined;
  }

  backfillOrgWorkspaceDirs(at = Date.now()) {
    if (!this.dataDir) return;
    const rows = this.db.prepare("SELECT * FROM organizations WHERE archived = 0").all() as unknown as OrganizationRow[];
    const update = this.db.prepare("UPDATE organizations SET workspace_dir = ?, state_dir = ?, updated_at = ? WHERE id = ?");
    for (const row of rows) {
      const org = organizationFromRow(row);
      const legacyDir = this.isLegacyMixedOrgDir(row.workspace_dir)
        ? row.workspace_dir!
        : this.computeLegacyOrgDir(org.slug, org.id);
      const workspaceDir = this.ensureOrgWorkspaceDir(org);
      const stateDir = this.ensureOrgStateDir({ ...org, workspaceDir });
      if (legacyDir && stateDir && workspaceDir && existsSync(legacyDir)) {
        this.migrateLegacyMixedOrgDir(legacyDir, stateDir, workspaceDir);
      }
      if ((workspaceDir && row.workspace_dir !== workspaceDir) || (stateDir && row.state_dir !== stateDir)) {
        update.run(workspaceDir ?? row.workspace_dir ?? null, stateDir ?? row.state_dir ?? null, at, row.id);
      }
      const agents = this.listAgents(false, org.id);
      for (const agent of agents) {
        this.ensureAgentDirectories({ ...org, workspaceDir, stateDir }, agent);
      }
    }
  }

  initialize(options?: { deferPostV11Indexes?: boolean }) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        mission TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'sparkles',
        color TEXT NOT NULL DEFAULT '#18181b',
        workspace_dir TEXT,
        state_dir TEXT,
        cloud_space_id TEXT,
        cloud_server_url TEXT,
        cloud_space_role TEXT,
        cloud_member_count INTEGER,
        cloud_space_detached INTEGER NOT NULL DEFAULT 0,
        cloud_space_synced_at INTEGER,
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS runtime_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('acp_local', 'cli_process')),
        preset TEXT,
        command TEXT,
        config_json TEXT NOT NULL,
        available INTEGER NOT NULL DEFAULT 0 CHECK(available IN (0, 1)),
        detected_version TEXT,
        last_checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        canonical_id TEXT,
        identity_revision INTEGER NOT NULL DEFAULT 1,
        is_unbound_default INTEGER NOT NULL DEFAULT 0 CHECK(is_unbound_default IN (0, 1)),
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        avatar_json TEXT NOT NULL,
        runtime_provider_id TEXT NOT NULL DEFAULT '',
        runtime_override_json TEXT,
        fallback_runtime_provider_ids_json TEXT NOT NULL DEFAULT '[]',
        system_prompt TEXT NOT NULL DEFAULT '',
        default_cwd TEXT,
        workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir'
          CHECK(workspace_policy IN ('shared', 'isolated_dir', 'git_worktree')),
        skill_ids_json TEXT NOT NULL DEFAULT '[]',
        extension_ids_json TEXT NOT NULL DEFAULT '[]',
        mcp_policy_json TEXT NOT NULL,
        memory_mode TEXT NOT NULL DEFAULT 'shared_global'
          CHECK(memory_mode IN ('shared_global', 'private_only', 'read_global_write_private')),
        execution_safety_mode TEXT NOT NULL DEFAULT 'auto_approve'
          CHECK(execution_safety_mode IN ('readonly', 'workspace_write', 'approve_high_risk', 'auto_approve', 'full_auto')),
        max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
        is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        org_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('direct', 'team')),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        primary_agent_id TEXT REFERENCES agents(id),
        default_cwd TEXT,
        guardrails_json TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        org_id TEXT,
        parent_task_id TEXT,
        last_activity_at INTEGER NOT NULL,
        last_reply_at INTEGER,
        last_viewed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS channel_sessions (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        task_id TEXT REFERENCES background_tasks(id),
        runtime_provider_id TEXT NOT NULL REFERENCES runtime_providers(id),
        external_session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'reset', 'expired')),
        system_context_digest TEXT,
        context_input_tokens INTEGER,
        context_window_tokens INTEGER,
        context_turn_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_mailbox (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES background_tasks(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        from_agent_id TEXT REFERENCES agents(id),
        to_agent_id TEXT REFERENCES agents(id),
        kind TEXT NOT NULL CHECK(kind IN ('delegate', 'question', 'answer', 'handoff', 'review_request', 'review_verdict', 'status', 'failure_report', 'recovery_action', 'escalation', 'boss_instruction')),
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        read_at INTEGER,
        hop_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        depends_on_task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, depends_on_task_id),
        CHECK (task_id != depends_on_task_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_reviews (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL CHECK(round >= 1),
        reviewer_runtime_provider_id TEXT,
        reviewer_model TEXT,
        reviewer_label TEXT NOT NULL DEFAULT '',
        review_run_id TEXT REFERENCES runs(id),
        verdict TEXT NOT NULL CHECK(verdict IN ('pending', 'approved', 'changes_requested', 'escalated')),
        summary TEXT NOT NULL DEFAULT '',
        issues_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        acknowledged_action TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id),
        task_id TEXT REFERENCES background_tasks(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        run_id TEXT REFERENCES runs(id),
        agent_id TEXT NOT NULL REFERENCES agents(id),
        action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override', 'external_send', 'cross_channel_history', 'browser_takeover', 'secret_input', 'capability_grant')),
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        attempted_json TEXT NOT NULL DEFAULT '[]',
        options_json TEXT NOT NULL DEFAULT '[]',
        chosen_option_id TEXT,
        detail_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
        decision_note TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_workspace_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS quick_actions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK(kind IN ('agent_prompt', 'extension', 'transform_copy')),
        slash_slug TEXT,
        default_mode TEXT NOT NULL DEFAULT 'chat',
        channel_id TEXT,
        project_id TEXT,
        prompt_template TEXT,
        auto_send INTEGER NOT NULL DEFAULT 1,
        extension_id TEXT,
        open_in_window INTEGER NOT NULL DEFAULT 0,
        transform TEXT,
        show_in_launcher INTEGER NOT NULL DEFAULT 1,
        show_in_context INTEGER NOT NULL DEFAULT 1,
        accepts_input TEXT NOT NULL DEFAULT 'text' CHECK(accepts_input IN ('any', 'text', 'image', 'file', 'folder', 'none')),
        accept_extensions_json TEXT NOT NULL DEFAULT '[]',
        match_apps_json TEXT NOT NULL DEFAULT '[]',
        match_url_patterns_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 100,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS tool_registry (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL CHECK(source_kind IN ('builtin', 'agent_authored', 'community_package', 'community_mcp')),
        version TEXT NOT NULL DEFAULT '1.0.0',
        author_agent_id TEXT REFERENCES agents(id),
        source_ref TEXT,
        package_dir TEXT,
        has_custom_view INTEGER NOT NULL DEFAULT 0 CHECK(has_custom_view IN (0, 1)),
        input_schema_json TEXT NOT NULL DEFAULT '{}',
        output_schema_json TEXT NOT NULL DEFAULT '{}',
        permissions_json TEXT NOT NULL DEFAULT '[]',
        context_rules_json TEXT,
        project_id TEXT,
        scope_mode TEXT NOT NULL DEFAULT 'global',
        keywords_json TEXT,
        triggers_json TEXT,
        default_window_size_json TEXT,
        show_in_launcher INTEGER NOT NULL DEFAULT 1 CHECK(show_in_launcher IN (0, 1)),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        human_run_count INTEGER NOT NULL DEFAULT 0,
        agent_run_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS tool_drafts (
        id TEXT PRIMARY KEY,
        target_tool_id TEXT,
        root_task_id TEXT REFERENCES background_tasks(id),
        author_agent_id TEXT NOT NULL REFERENCES agents(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        staging_dir TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        test_report_json TEXT,
        status TEXT NOT NULL CHECK(status IN ('drafting', 'tested', 'awaiting_approval', 'published', 'rejected')),
        approval_id TEXT REFERENCES approval_requests(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS tool_embeds (
        id TEXT PRIMARY KEY,
        tool_id TEXT NOT NULL,
        title TEXT,
        subtitle TEXT,
        project_id TEXT,
        input_json TEXT NOT NULL DEFAULT '{}',
        fallback_markdown TEXT,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport IN ('stdio', 'sse', 'streamable_http')),
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        url TEXT,
        env_json TEXT NOT NULL DEFAULT '{}',
        headers_json TEXT NOT NULL DEFAULT '{}',
        env_keys_json TEXT NOT NULL DEFAULT '[]',
        require_approval_on_write INTEGER NOT NULL DEFAULT 1 CHECK(require_approval_on_write IN (0, 1)),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'disconnected',
        last_synced_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        agent_id TEXT REFERENCES agents(id),
        tool_id TEXT,
        provider_id TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        cached_input_tokens INTEGER,
        cache_write_tokens INTEGER
      ) STRICT;

      CREATE TABLE IF NOT EXISTS matter_documents (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        channel_id TEXT REFERENCES channels(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        org_id TEXT,
        doc_key TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'doc' CHECK(kind IN ('review', 'spec', 'doc')),
        format TEXT NOT NULL DEFAULT 'markdown' CHECK(format IN ('markdown', 'text', 'json')),
        content TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'proposed', 'approved', 'changes_requested', 'archived')),
        author_type TEXT NOT NULL DEFAULT 'agent' CHECK(author_type IN ('user', 'agent', 'system')),
        author_agent_id TEXT REFERENCES agents(id),
        source_run_id TEXT REFERENCES runs(id),
        current_revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(scope_key, doc_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS matter_document_revisions (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES matter_documents(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        content TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        author_type TEXT NOT NULL DEFAULT 'agent' CHECK(author_type IN ('user', 'agent', 'system')),
        author_agent_id TEXT REFERENCES agents(id),
        created_at INTEGER NOT NULL,
        UNIQUE(document_id, revision)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS inbox_dismissals (
        item_id TEXT PRIMARY KEY,
        dismissed_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_projects (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        space_key TEXT NOT NULL DEFAULT '',
        slug TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        instructions TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#2563eb',
        default_cwd TEXT,
        wiki_dir TEXT,
        reference_paths_json TEXT NOT NULL DEFAULT '[]',
        context_urls_json TEXT NOT NULL DEFAULT '[]',
        skill_ids_json TEXT NOT NULL DEFAULT '[]',
        pinned_doc_ids_json TEXT NOT NULL DEFAULT '[]',
        context_scope_mode TEXT NOT NULL DEFAULT 'self' CHECK(context_scope_mode IN ('self', 'linked')),
        linked_project_ids_json TEXT NOT NULL DEFAULT '[]',
        linked_channel_ids_json TEXT NOT NULL DEFAULT '[]',
        runtime_provider_id TEXT,
        runtime_override_json TEXT,
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS space_device_bindings (
        space_key TEXT NOT NULL,
        device_id TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        local_cwd TEXT NOT NULL DEFAULT '',
        local_wiki_dir TEXT NOT NULL DEFAULT '',
        local_reference_paths_json TEXT NOT NULL DEFAULT '[]',
        allow_remote_exec INTEGER NOT NULL DEFAULT 0 CHECK(allow_remote_exec IN (0, 1)),
        exec_policy_json TEXT NOT NULL DEFAULT '{}',
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_key, device_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_space_device_bindings_project
        ON space_device_bindings(project_id, device_id);
      CREATE INDEX IF NOT EXISTS idx_space_device_bindings_device
        ON space_device_bindings(device_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS space_peer_audit_logs (
        id TEXT PRIMARY KEY,
        caller_device_id TEXT NOT NULL,
        caller_device_name TEXT NOT NULL DEFAULT '',
        space_key TEXT NOT NULL,
        root_task_id TEXT NOT NULL DEFAULT '',
        method TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        verdict TEXT NOT NULL,
        exit_code INTEGER,
        duration_ms INTEGER,
        error_message TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_space_peer_audit_space_created
        ON space_peer_audit_logs(space_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS space_peer_job_queue (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        space_key TEXT NOT NULL,
        root_task_id TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '',
        channel_id TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT NOT NULL DEFAULT '',
        target_device_id TEXT NOT NULL DEFAULT '',
        target_condition_json TEXT NOT NULL DEFAULT '{}',
        method TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        expires_at INTEGER NOT NULL,
        dispatched_device_id TEXT NOT NULL DEFAULT '',
        result_json TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_space_peer_queue_status
        ON space_peer_job_queue(status, space_key, created_at ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_space_peer_queue_idempotency
        ON space_peer_job_queue(space_key, idempotency_key)
        WHERE idempotency_key != '';

      CREATE TABLE IF NOT EXISTS working_routines (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        project_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        confidence REAL NOT NULL DEFAULT 0.65,
        data_json TEXT NOT NULL,
        last_matched_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS working_routines_org_proj_idx
        ON working_routines(org_id, project_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS quick_actions_order_idx ON quick_actions(pinned DESC, sort_order ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS quick_actions_project_idx ON quick_actions(project_id, pinned DESC, sort_order ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS channels_activity_idx ON channels(archived, pinned DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS channels_org_idx ON channels(org_id, archived, pinned DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS channel_sessions_lookup_idx ON channel_sessions(channel_id, agent_id, task_id, status);
      CREATE INDEX IF NOT EXISTS channel_sessions_provider_lookup_idx ON channel_sessions(channel_id, agent_id, task_id, runtime_provider_id, status);
      CREATE INDEX IF NOT EXISTS idx_channel_sessions_provider_ext ON channel_sessions(runtime_provider_id, external_session_id);
      CREATE INDEX IF NOT EXISTS agent_mailbox_inbox_idx ON agent_mailbox(channel_id, to_agent_id, read_at, created_at);
      CREATE INDEX IF NOT EXISTS agent_mailbox_root_idx ON agent_mailbox(root_task_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS agent_mailbox_task_idx ON agent_mailbox(task_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS task_reviews_task_idx ON task_reviews(task_id, round);
      CREATE INDEX IF NOT EXISTS approval_requests_pending_idx ON approval_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS approval_requests_root_idx ON approval_requests(root_task_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS approval_requests_task_idx ON approval_requests(task_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tool_embeds_created_at ON tool_embeds(created_at);
      CREATE INDEX IF NOT EXISTS task_projects_org_idx ON task_projects(org_id, archived, sort_order ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS tool_registry_source_idx ON tool_registry(source_kind, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS tool_registry_project_idx ON tool_registry(project_id, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS tool_drafts_status_idx ON tool_drafts(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS usage_ledger_root_idx ON usage_ledger(root_task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_channel_idx ON matter_documents(channel_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_root_idx ON matter_documents(root_task_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_status_idx ON matter_documents(kind, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_org_idx ON matter_documents(org_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS matter_doc_revs_idx ON matter_document_revisions(document_id, revision DESC);
      CREATE INDEX IF NOT EXISTS organizations_order_idx ON organizations(archived, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS organizations_cloud_space_uniq
        ON organizations(COALESCE(cloud_server_url, ''), cloud_space_id)
        WHERE cloud_space_id IS NOT NULL AND archived = 0;
      CREATE INDEX IF NOT EXISTS agents_org_idx ON agents(org_id, archived, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS agents_org_slug_uniq ON agents(COALESCE(org_id, ''), slug);
    `);
    if (!options?.deferPostV11Indexes && !this.hasTableColumn("agents", "is_secretary")) {
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS agents_single_per_org_uniq ON agents(org_id) WHERE org_id IS NOT NULL AND archived = 0;
      `);
    }
    if (!options?.deferPostV11Indexes) {
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS channels_parent_task_idx ON channels(parent_task_id, archived, last_activity_at DESC);
        CREATE INDEX IF NOT EXISTS idx_task_projects_org_space_key ON task_projects(org_id, space_key);
      `);
    }
  }

  migrateLegacyDataToDefaultOrgIfNeeded(at = Date.now()) {
    const existingOrgCount = Number(
      (this.db.prepare("SELECT COUNT(*) AS n FROM organizations").get() as { n: number } | undefined)?.n ?? 0,
    );
    if (existingOrgCount > 0) return;

    const runCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number } | undefined)?.n ?? 0);
    const taskCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM background_tasks").get() as { n: number } | undefined)?.n ?? 0);
    const customAgentCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM agents WHERE is_builtin = 0").get() as { n: number } | undefined)?.n ?? 0);

    if (runCount === 0 && taskCount === 0 && customAgentCount === 0) {
      return;
    }

    const defaultOrgId = "org:default";
    this.db.prepare(`INSERT OR IGNORE INTO organizations
      (id, slug, name, mission, icon, color, archived, created_at, updated_at)
      VALUES (?, 'default', '默认工作区', '', 'sparkles', '#18181b', 0, ?, ?)`)
      .run(defaultOrgId, at, at);
    this.db.exec("DROP INDEX IF EXISTS agents_single_per_org_uniq;");
    this.db.prepare("UPDATE agents SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE channels SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE background_tasks SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE task_schedules SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE matter_documents SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.setActiveOrganizationId(defaultOrgId, at);
  }

  seedDefaults(at: number) {
    const builtinAgents: {
      id: string; slug: string; name: string; description: string; systemPrompt: string; avatar: AgentAvatar;
      workspacePolicy: WorkspacePolicy; skillIds: string[]; extensionIds: string[];
      memoryMode: AgentMemoryMode;
    }[] = [
      {
        id: DEFAULT_AGENT_ID, slug: "general", name: "通用助手",
        description: "你的初始伙伴，可随时自定义名称、人格与专长。",
        systemPrompt: "你是用户的专属 AI 伙伴（@general）。沟通直接自然，擅长思考梳理、方案执行与跨空间协作。",
        avatar: { icon: "sparkles", color: "#5E6AD2" },
        workspacePolicy: "isolated_dir", skillIds: [],
        extensionIds: ["*"], memoryMode: "shared_global",
      },
    ];

    const insertAgent = this.db.prepare(`INSERT OR IGNORE INTO agents
      (id, canonical_id, identity_revision, is_unbound_default, slug, name, description, avatar_json, runtime_provider_id, system_prompt,
       workspace_policy, skill_ids_json, extension_ids_json, mcp_policy_json, memory_mode,
       max_concurrency, is_builtin, archived, created_at, updated_at)
      VALUES (?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, 1, 0, ?, ?)`);
    const backfillPrompt = this.db.prepare(`UPDATE agents
      SET system_prompt = ?
      WHERE id = ? AND is_builtin = 1 AND trim(system_prompt) = ''`);
    for (const agent of builtinAgents) {
      insertAgent.run(
        agent.id, `canon:${randomUUID().slice(0, 12)}`, agent.slug, agent.name, agent.description, JSON.stringify(agent.avatar),
        UNBOUND_RUNTIME_PROVIDER_ID, agent.systemPrompt, agent.workspacePolicy, JSON.stringify(agent.skillIds),
        JSON.stringify(agent.extensionIds), JSON.stringify(DEFAULT_MCP_POLICY),
        agent.memoryMode, at, at,
      );
      backfillPrompt.run(agent.systemPrompt, agent.id);
    }
    this.db.prepare(`UPDATE agents
      SET workspace_policy = 'isolated_dir'
      WHERE id = 'agent:coder' AND is_builtin = 1 AND workspace_policy = 'git_worktree'`).run();

    this.db.prepare(`INSERT OR IGNORE INTO channels
      (id, kind, title, description, primary_agent_id, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, 'direct', '通用助手', '默认个人对话频道', ?, ?, 1, 0, ?, ?, ?)`)
      .run(DEFAULT_CHANNEL_ID, DEFAULT_AGENT_ID, JSON.stringify(DEFAULT_CHANNEL_GUARDRAILS), at, at, at);

    this.seedQuickActions(at);
    this.syncBuiltinTools(BUILTIN_TOOL_SYNC_ITEMS, at);
    this.backfillPaperclipFields();
    this.migrateLegacyChannelTimeouts();
  }

  migrateLegacyChannelTimeouts() {
    const rows = this.db.prepare("SELECT id, guardrails_json FROM channels").all() as { id: string; guardrails_json: string }[];
    const update = this.db.prepare("UPDATE channels SET guardrails_json = ? WHERE id = ?");
    for (const row of rows) {
      const parsed = parseJson<Partial<ChannelGuardrails>>(row.guardrails_json, {});
      if (parsed.taskTimeoutMs === LEGACY_DEFAULT_TASK_TIMEOUT_MS && parsed.taskIdleTimeoutMs === undefined) {
        const upgraded = normalizeGuardrails(parsed, { upgradeLegacyDefault: true });
        update.run(JSON.stringify(upgraded), row.id);
      }
    }
  }

  private hasTableColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.some((r) => String(r.name) === column);
  }

  backfillPaperclipFields() {
    if (!this.hasTableColumn("agents", "role_title")) return;
    const updateMeta = this.db.prepare(`UPDATE agents
      SET role_title = CASE WHEN trim(COALESCE(role_title, '')) = '' THEN ? ELSE role_title END,
          reports_to_agent_id = CASE WHEN reports_to_agent_id IS NULL THEN ? ELSE reports_to_agent_id END,
          context_rules_json = CASE WHEN COALESCE(context_rules_json, '{}') IN ('', '{}') THEN ? ELSE context_rules_json END
      WHERE id = ? AND is_builtin = 1`);
    for (const [agentId, meta] of Object.entries(BUILTIN_PAPERCLIP_META)) {
      updateMeta.run(meta.roleTitle, meta.reportsToAgentId ?? null, JSON.stringify(meta.contextRules), agentId);
    }
  }

  backfillV2SecretaryAndMatters(at: number) {
    // 1. Ensure one default fallback anchor exists.
    if (this.hasTableColumn("agents", "is_secretary")) {
      const hasSecretary = this.db.prepare("SELECT id FROM agents WHERE is_secretary = 1 LIMIT 1").get() as { id: string } | undefined;
      if (!hasSecretary) {
        const preferred = this.db.prepare("SELECT id FROM agents WHERE id = ? LIMIT 1").get(DEFAULT_SECRETARY_AGENT_ID) as { id: string } | undefined;
        const targetId = preferred?.id ?? DEFAULT_AGENT_ID;
        this.db.prepare("UPDATE agents SET is_secretary = 1 WHERE id = ?").run(targetId);
      }
    }
    const secretary = this.findPrimaryPartner();
    if (!secretary) return;

    // 2. Ensure legacy channel:secretary row exists for backward compatibility with RPC callers.
    this.db.prepare(`INSERT OR IGNORE INTO channels
      (id, kind, title, description, primary_agent_id, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, 'direct', '默认对话', '默认个人对话频道', ?, ?, 1, 0, ?, ?, ?)`)
      .run(DEFAULT_SECRETARY_CHANNEL_ID, secretary.id, JSON.stringify(DEFAULT_CHANNEL_GUARDRAILS), at, at, at);

    // 3. Classify existing background_tasks into matter / subtask / review and backfill root_task_id.
    this.db.exec(`
      UPDATE background_tasks
      SET task_kind = 'review'
      WHERE substr(request_id, 1, 7) = 'review:' AND task_kind != 'review';

      UPDATE background_tasks
      SET task_kind = 'subtask'
      WHERE parent_task_id IS NOT NULL AND task_kind = 'matter';
    `);

    const hasOwnerCol = this.hasTableColumn("background_tasks", "owner_agent_id");
    const allTasks = this.db.prepare(
      "SELECT id, parent_task_id AS parentTaskId, task_kind AS taskKind, root_task_id AS rootTaskId, status, assignee_agent_id AS assigneeAgentId, matter_phase AS matterPhase FROM background_tasks",
    ).all() as {
      id: string; parentTaskId: string | null; taskKind: string; rootTaskId: string | null;
      status: string; assigneeAgentId: string | null; matterPhase: string | null;
    }[];
    const parentById = new Map(allTasks.map((t) => [t.id, t.parentTaskId]));
    const resolveRoot = (id: string) => {
      let cur = id;
      const seen = new Set<string>([cur]);
      while (true) {
        const parent = parentById.get(cur);
        if (!parent || seen.has(parent) || !parentById.has(parent)) break;
        seen.add(parent);
        cur = parent;
      }
      return cur;
    };

    const updateTaskRoot = hasOwnerCol
      ? this.db.prepare(`UPDATE background_tasks
        SET root_task_id = ?,
            owner_agent_id = CASE WHEN task_kind = 'matter' THEN COALESCE(owner_agent_id, assignee_agent_id, ?) ELSE owner_agent_id END,
            matter_phase = CASE WHEN task_kind = 'matter' THEN COALESCE(matter_phase, ?) ELSE matter_phase END
        WHERE id = ?`)
      : this.db.prepare(`UPDATE background_tasks
        SET root_task_id = ?,
            assignee_agent_id = COALESCE(assignee_agent_id, ?),
            matter_phase = CASE WHEN task_kind = 'matter' THEN COALESCE(matter_phase, ?) ELSE matter_phase END
        WHERE id = ?`);
    for (const t of allTasks) {
      const rootId = t.rootTaskId ?? resolveRoot(t.id);
      const inferredPhase = t.status === "completed" ? "completed"
        : t.status === "stopped" ? "cancelled"
        : t.status === "failed" ? "needs_boss"
        : t.status === "interrupted" ? "interrupted"
        : "running";
      updateTaskRoot.run(rootId, secretary.id, inferredPhase, t.id);
    }

    // 4. Recompute progress_done / progress_total for every top-level matter.
    const matters = this.db.prepare("SELECT id, status FROM background_tasks WHERE task_kind = 'matter'")
      .all() as { id: string; status: string }[];
    const countSubs = this.db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
      FROM background_tasks WHERE root_task_id = ? AND id != ? AND task_kind = 'subtask' AND status != 'stopped'`);
    const updateProgress = this.db.prepare("UPDATE background_tasks SET progress_done = ?, progress_total = ? WHERE id = ?");
    for (const m of matters) {
      const counts = countSubs.get(m.id, m.id) as { total: number; done: number | null };
      const total = Number(counts.total ?? 0);
      if (total > 0) {
        updateProgress.run(Number(counts.done ?? 0), total, m.id);
      } else {
        updateProgress.run(m.status === "completed" ? 1 : 0, 1, m.id);
      }
    }

    // 5. Backfill root_task_id onto agent_mailbox and approval_requests.
    this.db.exec(`
      UPDATE agent_mailbox
      SET root_task_id = (SELECT COALESCE(root_task_id, id) FROM background_tasks WHERE id = agent_mailbox.task_id)
      WHERE task_id IS NOT NULL AND root_task_id IS NULL;

      UPDATE approval_requests
      SET root_task_id = (SELECT COALESCE(root_task_id, id) FROM background_tasks WHERE id = approval_requests.task_id)
      WHERE task_id IS NOT NULL AND root_task_id IS NULL;
    `);
  }

  seedQuickActions(at: number, force = false) {
    // Also ensure existing v2 databases normalize legacy coder policy to automatic isolation.
    this.db.prepare(`UPDATE agents
      SET workspace_policy = 'isolated_dir'
      WHERE id = 'agent:coder' AND is_builtin = 1 AND workspace_policy = 'git_worktree'`).run();

    if (this.hasTableColumn("quick_actions", "agent_id")) {
      this.db.prepare(`UPDATE quick_actions
        SET agent_id = NULL
        WHERE is_builtin = 1 AND agent_id = ?`).run(DEFAULT_AGENT_ID);
    }

    const migratedRow = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get("quick_actions.unified_v1_migrated") as { value_json: string } | undefined;
    const folderSeededRow = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get("quick_actions.folder_v1_seeded") as { value_json: string } | undefined;

    if (force || migratedRow?.value_json !== '"1"') {
      // Clean up untouched legacy colliding built-in templates before seeding unified canonical set.
      this.db.prepare(`DELETE FROM quick_actions
        WHERE is_builtin = 1
          AND id IN ('qa:translate-polish', 'qa:debug-code', 'qa:ppt-outline')
          AND created_at = updated_at`).run();

      // Update untouched legacy qa:summarize title & prompt to match unified canonical set.
      this.db.prepare(`UPDATE quick_actions
        SET title = ?, description = ?, prompt_template = ?, sort_order = 30
        WHERE id = 'qa:summarize' AND is_builtin = 1 AND created_at = updated_at`).run(
        "提炼要点",
        "快速提炼核心结论与行动项",
        "你是信息提炼专家。用中文提炼 3-5 条最关键的要点或行动结论，每条简洁有力，直接输出要点列表。\n\n{{input}}",
      );

      const builtinQuickActions: Omit<QuickAction, "createdAt" | "updatedAt">[] = [
      // Text & Writing
      {
        id: "qa:translate",
        title: "译为中文",
        description: "自动识别语种并默认译为简体中文",
        kind: "agent_prompt",
        promptTemplate: "你是专业的多语种翻译助手。自动检测输入文本的语种，默认将其翻译为自然、准确、流畅的简体中文（除非用户在输入中明确指定其他目标语言）；如果原文已经是中文，则保留原意整理为清晰通顺的中文，不要擅自翻译成英文或其他外语。只输出译文正文，不要解释、不要加前缀。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 10,
        isBuiltin: true,
      },
      {
        id: "qa:polish",
        title: "润色表达",
        description: "保留原意并提升流畅度与专业质感",
        kind: "agent_prompt",
        promptTemplate: "你是精炼克制的文字润色专家。保留原意与语种，提升流畅度、清晰度与专业质感。只输出润色后的正文，不要解释、不要加引号或前缀。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 20,
        isBuiltin: true,
      },
      {
        id: "qa:summarize",
        title: "提炼要点",
        description: "快速提炼核心结论与行动项",
        kind: "agent_prompt",
        promptTemplate: "你是信息提炼专家。用中文提炼 3-5 条最关键的要点或行动结论，每条简洁有力，直接输出要点列表。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 30,
        isBuiltin: true,
      },
      {
        id: "qa:draft_reply",
        title: "拟定回复",
        description: "结合上下文草拟自然得体的简短回复",
        kind: "agent_prompt",
        promptTemplate: "你是高效沟通助手。根据下面消息内容，用相同语种拟定一条礼貌、自然、直接可用的简短回复。只输出回复正文，不要加前缀。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 40,
        isBuiltin: true,
      },
      // Code & Errors
      {
        id: "qa:explain_error",
        title: "解释报错",
        description: "定位代码或报错根因并给出最短修复路径",
        kind: "agent_prompt",
        promptTemplate: "你是资深工程师。用中文直接点明下面代码、文件或报错的根本原因，并给出最短可行的修复步骤或代码片段，克制精炼。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 50,
        isBuiltin: true,
      },
      {
        id: "qa:improve_code",
        title: "优化代码",
        description: "指出关键可改进点并给出精简代码片段",
        kind: "agent_prompt",
        promptTemplate: "你是资深工程师。指出下面代码最值得改进的 1-3 个点，并给出优化后的简洁代码片段。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 60,
        isBuiltin: true,
      },
      // Image & Screenshot
      {
        id: "qa:ocr_image",
        title: "提取文字",
        description: "高精度识别截图或图片中的全部文字与排版",
        kind: "agent_prompt",
        promptTemplate: "你是高精度图文提取助手。请准确提取图片中的全部文字内容，尽量保留原有排版、列表与段落结构；不要添加多余寒暄或解释。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "image",
        pinned: true,
        sortOrder: 70,
        isBuiltin: true,
      },
      {
        id: "qa:translate_image",
        title: "翻译图文",
        description: "识别图中文字并默认翻译为自然流畅的中文",
        kind: "agent_prompt",
        promptTemplate: "你是高精度多语种图文翻译助手。先准确识别图片中的所有文字并自动检测源语种，默认统一翻译为自然、准确、流畅的简体中文（除非用户在附带说明中明确指定其他目标语言）；若图中文字本身已是中文，请保留中文并自然处理夹杂的外文内容，不要擅自翻成英文。直接输出清晰的中文译文，保留段落结构，不要多余解释。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "image",
        pinned: true,
        sortOrder: 80,
        isBuiltin: true,
      },
      {
        id: "qa:explain_image",
        title: "解释界面",
        description: "解读截图中的界面、图表、代码或报错弹窗",
        kind: "agent_prompt",
        promptTemplate: "你是视觉与工程分析助手。用中文清晰解读图片或截图的关键信息；如果是报错弹窗、代码、图表或界面问题，直接指出核心原因并给出最短可行的操作或修复步骤。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "image",
        pinned: true,
        sortOrder: 90,
        isBuiltin: true,
      },
      // File
      {
        id: "qa:summarize_file",
        title: "总结文件",
        description: "提炼文档或代码文件的核心内容与结论",
        kind: "agent_prompt",
        promptTemplate: "你是文档分析助手。用中文提炼所附文件的核心内容、关键数据与可行动要点，条理清晰、克制精炼；如果文件无法直接读取全文，明确说明并建议转入后台任务深度处理。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "file",
        pinned: true,
        sortOrder: 100,
        isBuiltin: true,
      },
      // Local 0-Token Clipboard Transforms
      {
        id: "qa:json-format-copy",
        title: "格式化 JSON 并复制",
        description: "本地秒级美化剪贴板或选中 JSON，不跳转窗口",
        kind: "transform_copy",
        autoSend: true,
        openInWindow: false,
        transform: "json_format",
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 110,
        isBuiltin: true,
      },
      {
        id: "qa:plain-text-copy",
        title: "去格式纯文本复制",
        description: "清理多余换行与富文本杂乱空白后复制到剪贴板",
        kind: "transform_copy",
        autoSend: true,
        openInWindow: false,
        transform: "strip_formatting",
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: false,
        sortOrder: 120,
        isBuiltin: true,
      },
    ];
    const insertQuickAction = this.db.prepare(`INSERT OR IGNORE INTO quick_actions
      (id, title, description, kind, channel_id, prompt_template, auto_send,
       extension_id, open_in_window, transform, show_in_launcher, show_in_context,
       accepts_input, pinned, sort_order, is_builtin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const qa of builtinQuickActions) {
      insertQuickAction.run(
        qa.id, qa.title, qa.description, qa.kind, qa.channelId ?? null,
        qa.promptTemplate ?? null, qa.autoSend ? 1 : 0, qa.extensionId ?? null,
        qa.openInWindow ? 1 : 0, qa.transform ?? null, qa.showInLauncher ? 1 : 0,
        qa.showInContext ? 1 : 0, qa.acceptsInput, qa.pinned ? 1 : 0, qa.sortOrder,
        qa.isBuiltin ? 1 : 0, at, at,
      );
    }

    // Migrate any legacy per-action routing overrides from Settings onto unified quick_actions.agent_id (pre-v32 only).
    const activeOrgId = this.getActiveOrganizationId();
    const existingRouting = this.getQuickActionRouting(activeOrgId);
    const remainingActionAgents: Record<string, string> = {};
    let migratedAnyRouting = false;
    if (this.hasTableColumn("quick_actions", "agent_id")) {
      for (const [actionKey, targetAgentId] of Object.entries(existingRouting.actionAgents)) {
        const qaId = actionKey.startsWith("qa:") ? actionKey : `qa:${actionKey}`;
        const existingRow = this.db.prepare("SELECT id, agent_id FROM quick_actions WHERE id = ?")
          .get(qaId) as { id: string; agent_id: string | null } | undefined;
        if (existingRow) {
          if (!existingRow.agent_id) {
            this.db.prepare("UPDATE quick_actions SET agent_id = ?, updated_at = ? WHERE id = ?")
              .run(targetAgentId, at, qaId);
          }
          migratedAnyRouting = true;
        } else {
          remainingActionAgents[actionKey] = targetAgentId;
        }
      }
    }
    if (migratedAnyRouting) {
      const routingKey = this.quickActionRoutingKey(activeOrgId);
      this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
        .run(
          routingKey,
          JSON.stringify({
            ...(existingRouting.defaultAgentId ? { defaultAgentId: existingRouting.defaultAgentId } : {}),
            actionAgents: remainingActionAgents,
          }),
          at,
        );
    }

      this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
        .run("quick_actions.unified_v1_migrated", '"1"', at);
    }

    if (force || folderSeededRow?.value_json !== '"1"') {
      this.db.prepare(`INSERT OR IGNORE INTO quick_actions
        (id, title, description, kind, channel_id, prompt_template, auto_send,
         extension_id, open_in_window, transform, show_in_launcher, show_in_context,
         accepts_input, accept_extensions_json, pinned, sort_order, is_builtin, created_at, updated_at)
        VALUES (?, ?, ?, 'agent_prompt', NULL, ?, 1, NULL, 0, NULL, 1, 1, 'folder', '[]', 1, 105, 1, ?, ?)`)
        .run(
          "qa:summarize_folder",
          "梳理目录概览",
          "快速解析文件夹结构、常见文件类型与关键文档",
          "你是项目与文件结构分析助手。根据所附目录结构、文件分布与关键文档节选，用中文清晰概括该文件夹的用途、核心内容组织与下一步可行动建议，条理简洁克制。",
          at,
          at,
        );
      this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
        .run("quick_actions.folder_v1_seeded", '"1"', at);
    }
  }

  // --- Organizations ---

  listOrganizations(includeArchived = false): Organization[] {
    const where = includeArchived ? "" : "WHERE o.archived = 0";
    const rows = this.db.prepare(`SELECT o.*,
      (SELECT COUNT(*) FROM agents a WHERE a.org_id = o.id AND a.archived = 0) AS member_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.org_id = o.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled', 'interrupted', 'stopped')) AS active_matter_count
      FROM organizations o ${where}
      ORDER BY o.created_at ASC`).all() as unknown as OrganizationRow[];
    return rows.map(organizationFromRow);
  }

  findOrganization(id: string): Organization | undefined {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId || !SAFE_ID.test(cleanId)) return undefined;
    const row = this.db.prepare(`SELECT o.*,
      (SELECT COUNT(*) FROM agents a WHERE a.org_id = o.id AND a.archived = 0) AS member_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.org_id = o.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled', 'interrupted', 'stopped')) AS active_matter_count
      FROM organizations o WHERE o.id = ?`).get(cleanId) as OrganizationRow | undefined;
    return row ? organizationFromRow(row) : undefined;
  }

  getOrganization(id: string): Organization {
    const org = this.findOrganization(id);
    if (!org) throw new Error("找不到这个组织。");
    return org;
  }

  getActiveOrganizationId(): string | null {
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'active_org_id'")
      .get() as { value_json: string } | undefined;
    const stored = row ? parseJson<unknown>(row.value_json, null) : null;
    if (typeof stored === "string" && stored.trim()) {
      const existing = this.findOrganization(stored.trim());
      if (existing && !existing.archived) return existing.id;
    }
    const first = this.db.prepare("SELECT id FROM organizations WHERE archived = 0 ORDER BY created_at ASC LIMIT 1")
      .get() as { id: string } | undefined;
    return first?.id ?? null;
  }

  setActiveOrganizationId(orgId: string | null, at = Date.now()): string | null {
    if (orgId === null) {
      this.db.prepare("DELETE FROM agent_workspace_settings WHERE key = 'active_org_id'").run();
      return null;
    }
    const org = this.getOrganization(orgId);
    if (org.archived) throw new Error("已归档的组织不能设为当前工作区。");
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES ('active_org_id', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(JSON.stringify(org.id), at);
    return org.id;
  }

  upsertOrganization(input: OrganizationInput, at = Date.now()): Organization {
    const id = input.id ? assertId(input.id, "组织标识") : `org:${randomUUID().slice(0, 10)}`;
    const existing = this.findOrganization(id);
    const name = assertText(input.name, "组织名称", 80);
    const mission = assertText(input.mission ?? existing?.mission ?? "", "组织使命", 2_000, true);
    const icon = typeof input.icon === "string" && input.icon.trim()
      ? input.icon.trim().slice(0, 32)
      : (existing?.icon ?? "sparkles");
    const color = typeof input.color === "string" && /^#[0-9a-f]{6}$/i.test(input.color.trim())
      ? input.color.trim()
      : (existing?.color ?? "#18181b");

    let slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) : "";
    if (!slug) {
      const derived = deriveInternalAgentSlug(name).slice(0, 24);
      slug = existing?.slug || (derived && derived !== "agent" ? derived : `org-${id.replace(/^org:/, "").slice(0, 8)}`);
    }
    if (!SAFE_SLUG.test(slug)) slug = `org-${randomUUID().slice(0, 8)}`;
    const collision = this.db.prepare("SELECT id FROM organizations WHERE slug = ? AND id != ?").get(slug, id);
    if (collision) {
      slug = `${slug.slice(0, 22)}-${randomUUID().slice(0, 6)}`;
    }

    const workspaceDir = this.ensureOrgWorkspaceDir({
      id,
      slug,
      name,
      workspaceDir: existing?.workspaceDir,
      stateDir: existing?.stateDir,
    }) ?? existing?.workspaceDir ?? null;
    const stateDir = this.ensureOrgStateDir({
      id,
      slug,
      name,
      workspaceDir: workspaceDir ?? undefined,
      stateDir: existing?.stateDir,
    }) ?? existing?.stateDir ?? null;

    this.db.prepare(`INSERT INTO organizations
      (id, slug, name, mission, icon, color, workspace_dir, state_dir, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slug = excluded.slug, name = excluded.name, mission = excluded.mission,
        icon = excluded.icon, color = excluded.color,
        workspace_dir = COALESCE(organizations.workspace_dir, excluded.workspace_dir),
        state_dir = COALESCE(organizations.state_dir, excluded.state_dir),
        archived = 0, updated_at = excluded.updated_at`)
      .run(id, slug, name, mission, icon, color, workspaceDir, stateDir, existing?.createdAt ?? at, at);

    // When an organization is renamed, upgrade any hardcoded old org-name mentions
    // in this organization's partner system prompts to the dynamic `{{org_name}}` variable
    // so prompts stay automatically synced across all future renames.
    const previousName = existing?.name?.trim();
    if (existing && previousName && previousName !== name) {
      const orgAgents = this.db.prepare(
        "SELECT id, system_prompt AS systemPrompt FROM agents WHERE org_id = ?",
      ).all(id) as Array<{ id: string; systemPrompt: string }>;
      const updateStmt = this.db.prepare("UPDATE agents SET system_prompt = ?, updated_at = ? WHERE id = ?");
      for (const row of orgAgents) {
        const normalized = normalizeOrgNameMentionsToVariable(row.systemPrompt, previousName);
        if (normalized.changed) {
          updateStmt.run(normalized.text, at, row.id);
        }
      }
    }

    const shouldActivate = input.activate !== undefined ? input.activate : !existing;
    if (shouldActivate) {
      this.setActiveOrganizationId(id, at);
    }
    return this.getOrganization(id);
  }

  findOrganizationByCloudSpace(cloudSpaceId: string, cloudServerUrl?: string): Organization | undefined {
    const cleanSpaceId = cloudSpaceId.trim();
    if (!cleanSpaceId) return undefined;
    const normServer = cloudServerUrl ? cloudServerUrl.trim().replace(/\/+$/, "") : "";
    const row = (
      normServer
        ? this.db.prepare(`SELECT o.*,
            (SELECT COUNT(*) FROM agents a WHERE a.org_id = o.id AND a.archived = 0) AS member_count,
            (SELECT COUNT(*) FROM background_tasks t WHERE t.org_id = o.id AND t.task_kind = 'matter'
              AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled', 'interrupted', 'stopped')) AS active_matter_count
            FROM organizations o
            WHERE o.cloud_space_id = ? AND COALESCE(o.cloud_server_url, '') = ? AND o.archived = 0
            LIMIT 1`).get(cleanSpaceId, normServer)
        : this.db.prepare(`SELECT o.*,
            (SELECT COUNT(*) FROM agents a WHERE a.org_id = o.id AND a.archived = 0) AS member_count,
            (SELECT COUNT(*) FROM background_tasks t WHERE t.org_id = o.id AND t.task_kind = 'matter'
              AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled', 'interrupted', 'stopped')) AS active_matter_count
            FROM organizations o
            WHERE o.cloud_space_id = ? AND o.archived = 0
            LIMIT 1`).get(cleanSpaceId)
    ) as OrganizationRow | undefined;
    return row ? organizationFromRow(row) : undefined;
  }

  setOrganizationCloudSpaceBinding(
    orgId: string,
    binding: {
      cloudSpaceId: string;
      cloudServerUrl: string;
      role?: CloudSpaceRole;
      memberCount?: number;
      detached?: boolean;
      syncedAt?: number;
    } | null,
    at = Date.now(),
  ): Organization {
    const org = this.getOrganization(orgId);
    if (!binding) {
      this.db.prepare(`UPDATE organizations
        SET cloud_space_id = NULL, cloud_server_url = NULL, cloud_space_role = NULL,
            cloud_member_count = NULL, cloud_space_detached = 0, cloud_space_synced_at = NULL,
            updated_at = ?
        WHERE id = ?`).run(at, org.id);
      return this.getOrganization(org.id);
    }
    const cleanServer = binding.cloudServerUrl.trim().replace(/\/+$/, "");
    const cleanSpaceId = binding.cloudSpaceId.trim();
    this.db.prepare(`UPDATE organizations
      SET cloud_space_id = ?, cloud_server_url = ?, cloud_space_role = ?,
          cloud_member_count = ?, cloud_space_detached = ?, cloud_space_synced_at = ?,
          updated_at = ?
      WHERE id = ?`).run(
      cleanSpaceId,
      cleanServer,
      binding.role ?? org.cloudSpaceRole ?? "member",
      binding.memberCount !== undefined ? Math.max(0, Math.floor(binding.memberCount)) : (org.cloudMemberCount ?? 1),
      binding.detached ? 1 : 0,
      binding.syncedAt ?? at,
      at,
      org.id,
    );
    return this.getOrganization(org.id);
  }

  upsertCloudSpaceOrganization(
    space: {
      id: string;
      slug?: string;
      name: string;
      mission?: string;
      icon?: string;
      color?: string;
      myRole: CloudSpaceRole;
      memberCount: number;
      serverUrl: string;
      activate?: boolean;
    },
    at = Date.now(),
  ): Organization {
    const cleanServer = space.serverUrl.trim().replace(/\/+$/, "");
    const existing = this.findOrganizationByCloudSpace(space.id, cleanServer);
    const org = existing
      ? this.upsertOrganization(
          {
            id: existing.id,
            name: space.name,
            mission: space.mission ?? existing.mission,
            icon: space.icon ?? existing.icon,
            color: space.color ?? existing.color,
            activate: space.activate ?? false,
          },
          at,
        )
      : this.upsertOrganization(
          {
            slug: space.slug,
            name: space.name,
            mission: space.mission ?? "",
            icon: space.icon ?? "sparkles",
            color: space.color ?? "#18181b",
            activate: space.activate ?? false,
          },
          at,
        );
    return this.setOrganizationCloudSpaceBinding(
      org.id,
      {
        cloudSpaceId: space.id,
        cloudServerUrl: cleanServer,
        role: space.myRole,
        memberCount: space.memberCount,
        detached: false,
        syncedAt: at,
      },
      at,
    );
  }

  deleteOrganization(id: string, at = Date.now()): { deleted: boolean; nextActiveOrgId: string | null } {
    const cleanId = assertId(id, "组织标识");
    const existing = this.findOrganization(cleanId);
    if (!existing || existing.archived) {
      return { deleted: false, nextActiveOrgId: this.getActiveOrganizationId() };
    }
    this.db.prepare("UPDATE organizations SET archived = 1, updated_at = ? WHERE id = ?").run(at, cleanId);
    const currentActive = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'active_org_id'")
      .get() as { value_json: string } | undefined;
    const stored = currentActive ? parseJson<unknown>(currentActive.value_json, null) : null;
    if (stored === cleanId) {
      const next = this.db.prepare("SELECT id FROM organizations WHERE archived = 0 ORDER BY created_at ASC LIMIT 1")
        .get() as { id: string } | undefined;
      this.setActiveOrganizationId(next?.id ?? null, at);
    }
    return { deleted: true, nextActiveOrgId: this.getActiveOrganizationId() };
  }

  // --- Task Projects / Spaces ---

  listProjects(includeArchived = false, orgId?: string): TaskProject[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (orgId) {
      clauses.push("p.org_id = ?");
      params.push(orgId);
    }
    if (!includeArchived) {
      clauses.push("p.archived = 0");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT p.*,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled')) AS active_matter_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter') AS total_matter_count
      FROM task_projects p ${where}
      ORDER BY p.archived ASC, p.sort_order ASC, p.created_at ASC`).all(...params) as unknown as TaskProjectRow[];
    return rows.map(taskProjectFromRow);
  }

  findProject(id: string | undefined | null): TaskProject | undefined {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId || !SAFE_ID.test(cleanId)) return undefined;
    const row = this.db.prepare(`SELECT p.*,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled')) AS active_matter_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter') AS total_matter_count
      FROM task_projects p WHERE p.id = ?`).get(cleanId) as TaskProjectRow | undefined;
    return row ? taskProjectFromRow(row) : undefined;
  }

  getProject(id: string): TaskProject {
    const project = this.findProject(id);
    if (!project) throw new Error("找不到这个项目。");
    return project;
  }

  findProjectBySpaceKey(spaceKey: string | undefined | null, orgId?: string): TaskProject | undefined {
    const clean = typeof spaceKey === "string" ? normalizeSpaceKey(spaceKey) : "";
    if (!clean) return undefined;
    const row = orgId
      ? this.db.prepare(`SELECT p.*,
          (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter'
            AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled')) AS active_matter_count,
          (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter') AS total_matter_count
          FROM task_projects p WHERE p.org_id = ? AND p.space_key = ? LIMIT 1`).get(orgId, clean) as TaskProjectRow | undefined
      : this.db.prepare(`SELECT p.*,
          (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter'
            AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled')) AS active_matter_count,
          (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter') AS total_matter_count
          FROM task_projects p WHERE p.space_key = ? LIMIT 1`).get(clean) as TaskProjectRow | undefined;
    return row ? taskProjectFromRow(row) : undefined;
  }

  getOrCreateLocalDeviceId(at = Date.now()): string {
    const existing = this.getWorkspaceSettingJson<{
      deviceId?: string;
      deviceName?: string;
      platform?: string;
      arch?: string;
      createdAt?: number;
    }>("sync_device_identity");
    if (existing?.deviceId && /^[a-zA-Z0-9_-]{4,64}$/.test(existing.deviceId)) {
      return existing.deviceId;
    }
    let deviceName = "";
    try {
      deviceName = hostname().trim().replace(/\.local$/i, "").slice(0, 48);
    } catch {
      deviceName = "";
    }
    if (!deviceName) {
      deviceName = process.platform === "darwin"
        ? "Mac"
        : process.platform === "win32"
          ? "Windows PC"
          : process.platform === "linux"
            ? "Linux Server"
            : "Keyline 设备";
    }
    const deviceId = `dev-${randomBytes(6).toString("hex")}`;
    this.setWorkspaceSettingJson("sync_device_identity", {
      deviceId,
      deviceName,
      platform: process.platform,
      arch: process.arch,
      createdAt: at,
    }, at);
    return deviceId;
  }

  private allocateUniqueSpaceKey(
    orgId: string,
    slug: string,
    name: string,
    excludeId?: string,
    explicitSpaceKey?: string,
  ): string {
    const existingRows = this.db.prepare(
      "SELECT id, space_key FROM task_projects",
    ).all() as Array<{ id: string; space_key?: string | null }>;
    const taken = new Set(
      existingRows
        .filter((r) => r.id !== excludeId && r.space_key && r.space_key.trim())
        .map((r) => r.space_key!.trim().toLowerCase()),
    );
    const normalizedExplicit = explicitSpaceKey ? normalizeSpaceKey(explicitSpaceKey) : "";
    if (normalizedExplicit && !taken.has(normalizedExplicit)) {
      return normalizedExplicit;
    }
    return deriveSpaceKey({
      orgId,
      slug: normalizedExplicit || slug,
      name,
      projectId: excludeId,
      takenKeys: taken,
    });
  }

  private allocateUniqueProjectSlug(orgId: string, desired: string, excludeId?: string): string {
    const base = slugifyProjectName(desired, excludeId);
    const existingRows = this.db.prepare(
      "SELECT id, slug FROM task_projects WHERE org_id = ?",
    ).all(orgId) as Array<{ id: string; slug?: string | null }>;
    const taken = new Set(
      existingRows
        .filter((r) => r.id !== excludeId && r.slug && r.slug.trim())
        .map((r) => r.slug!.trim().toLowerCase()),
    );
    if (!taken.has(base.toLowerCase())) return base;
    for (let n = 2; n < 500; n += 1) {
      const candidate = `${base}-${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 6)}`;
  }

  upsertProject(input: TaskProjectInput, at = Date.now()): TaskProject {
    const id = input.id ? assertId(input.id, "项目标识") : `proj:${randomUUID().slice(0, 10)}`;
    const existing = this.findProject(id);
    const orgId = (typeof input.orgId === "string" && input.orgId.trim())
      || existing?.orgId
      || this.getActiveOrganizationId();
    if (!orgId) throw new Error("请先创建并选择组织，再创建项目。");
    this.getOrganization(orgId);

    const name = assertText(input.name, "项目名称", 80);
    const slug = input.slug !== undefined && input.slug.trim()
      ? this.allocateUniqueProjectSlug(orgId, input.slug, id)
      : (existing?.slug?.trim() || this.allocateUniqueProjectSlug(orgId, name, id));
    const spaceKey = input.spaceKey !== undefined && input.spaceKey.trim()
      ? this.allocateUniqueSpaceKey(orgId, slug, name, id, input.spaceKey)
      : (existing?.spaceKey?.trim() || this.allocateUniqueSpaceKey(orgId, slug, name, id));
    const description = assertText(input.description ?? existing?.description ?? "", "项目背景与约束", 2_000, true);
    const instructions = input.instructions !== undefined
      ? assertText(input.instructions ?? "", "项目常驻规范", 16_384, true)
      : (existing?.instructions ?? "");
    const wikiDir = input.wikiDir !== undefined
      ? assertOptionalPath(input.wikiDir, "项目 Wiki 目录")
      : (existing?.wikiDir ?? null);
    const referencePaths = input.referencePaths !== undefined
      ? [...new Set(
          input.referencePaths
            .map((p) => assertOptionalPath(p, "项目参考路径"))
            .filter((p): p is string => Boolean(p)),
        )].slice(0, 24)
      : (existing?.referencePaths ?? []);
    const contextUrls = input.contextUrls !== undefined
      ? normalizeMatchRulesList(input.contextUrls, 256, 24)
      : (existing?.contextUrls ?? []);
    const skillIds = input.skillIds !== undefined
      ? assertStringArray(input.skillIds, "空间技能列表", 64)
      : (existing?.skillIds ?? []);
    const pinnedDocIds = input.pinnedDocIds !== undefined
      ? [...new Set(input.pinnedDocIds.map((d) => d.trim()).filter((d) => d.length > 0 && SAFE_ID.test(d)))].slice(0, 32)
      : (existing?.pinnedDocIds ?? []);
    const color = typeof input.color === "string" && /^#[0-9a-f]{6}$/i.test(input.color.trim())
      ? input.color.trim()
      : (existing?.color ?? "#2563eb");
    const rawIcon = typeof input.icon === "string" ? input.icon.trim().slice(0, 32) : undefined;
    const existingIcon = existing?.icon && existing.icon !== "folder" ? existing.icon : "";
    const icon = rawIcon !== undefined
      ? (rawIcon === "folder" ? "" : rawIcon)
      : existingIcon;
    const defaultCwd = input.defaultCwd !== undefined
      ? assertOptionalPath(input.defaultCwd, "空间默认目录")
      : (existing?.defaultCwd ?? null);
    const contextScopeMode: "self" | "linked" = input.contextScopeMode !== undefined
      ? (input.contextScopeMode === "linked" ? "linked" : "self")
      : (existing?.contextScopeMode ?? "self");
    const linkedProjectIds = input.linkedProjectIds !== undefined
      ? [...new Set(input.linkedProjectIds.map((p) => p.trim()).filter((p) => p.length > 0 && p !== id && SAFE_ID.test(p)))].slice(0, 32)
      : (existing?.linkedProjectIds ?? []).filter((p) => p !== id);
    const linkedChannelIds = input.linkedChannelIds !== undefined
      ? [...new Set(input.linkedChannelIds.map((c) => c.trim()).filter((c) => c.length > 0 && SAFE_ID.test(c)))].slice(0, 32)
      : (existing?.linkedChannelIds ?? []);
    let runtimeProviderId: string | null = existing?.runtimeProviderId ?? null;
    if (input.runtimeProviderId !== undefined) {
      if (input.runtimeProviderId === null || !input.runtimeProviderId.trim()) {
        runtimeProviderId = null;
      } else {
        const cleanProvider = assertId(input.runtimeProviderId, "空间执行器标识");
        this.getProvider(cleanProvider);
        runtimeProviderId = cleanProvider;
      }
    }
    const runtimeOverrideJson = input.runtimeOverride !== undefined
      ? (input.runtimeOverride && Object.keys(input.runtimeOverride).length > 0
        ? JSON.stringify(normalizeJsonObject(input.runtimeOverride, "空间执行器覆盖参数"))
        : null)
      : (existing?.runtimeOverride ? JSON.stringify(existing.runtimeOverride) : null);
    const archived = input.archived !== undefined ? (input.archived ? 1 : 0) : (existing?.archived ? 1 : 0);
    const sortOrder = typeof input.sortOrder === "number" && Number.isSafeInteger(input.sortOrder)
      ? input.sortOrder
      : (existing?.sortOrder ?? Number(
        (this.db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS nextOrder FROM task_projects WHERE org_id = ?").get(orgId) as { nextOrder?: number } | undefined)?.nextOrder ?? 0,
      ));

    this.db.prepare(`INSERT INTO task_projects
      (id, org_id, space_key, slug, name, description, instructions, icon, wiki_dir, reference_paths_json, context_urls_json, skill_ids_json, pinned_doc_ids_json,
       context_scope_mode, linked_project_ids_json, linked_channel_ids_json, runtime_provider_id, runtime_override_json,
       color, default_cwd, archived, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        space_key = excluded.space_key,
        slug = excluded.slug,
        name = excluded.name,
        description = excluded.description,
        instructions = excluded.instructions,
        icon = excluded.icon,
        wiki_dir = excluded.wiki_dir,
        reference_paths_json = excluded.reference_paths_json,
        context_urls_json = excluded.context_urls_json,
        skill_ids_json = excluded.skill_ids_json,
        pinned_doc_ids_json = excluded.pinned_doc_ids_json,
        context_scope_mode = excluded.context_scope_mode,
        linked_project_ids_json = excluded.linked_project_ids_json,
        linked_channel_ids_json = excluded.linked_channel_ids_json,
        runtime_provider_id = excluded.runtime_provider_id,
        runtime_override_json = excluded.runtime_override_json,
        color = excluded.color,
        default_cwd = excluded.default_cwd,
        archived = excluded.archived,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at`)
      .run(
        id, orgId, spaceKey, slug, name, description, instructions, icon, wikiDir,
        JSON.stringify(referencePaths), JSON.stringify(contextUrls), JSON.stringify(skillIds), JSON.stringify(pinnedDocIds),
        contextScopeMode, JSON.stringify(linkedProjectIds), JSON.stringify(linkedChannelIds),
        runtimeProviderId, runtimeOverrideJson,
        color, defaultCwd, archived, sortOrder, existing?.createdAt ?? at, at,
      );

    // Bidirectional compatibility projection: mirror local paths into space_device_bindings
    const localDeviceId = this.getOrCreateLocalDeviceId(at);
    const oldSpaceKey = existing?.spaceKey?.trim();
    const existingBinding = (oldSpaceKey ? this.getSpaceDeviceBinding(oldSpaceKey, localDeviceId) : undefined)
      ?? this.getSpaceDeviceBinding(spaceKey, localDeviceId);
    if (oldSpaceKey && oldSpaceKey !== spaceKey) {
      this.db.prepare("DELETE FROM space_device_bindings WHERE space_key = ? AND device_id = ?")
        .run(oldSpaceKey, localDeviceId);
      this.db.prepare("UPDATE OR IGNORE space_device_bindings SET space_key = ?, project_id = ? WHERE space_key = ?")
        .run(spaceKey, id, oldSpaceKey);
      this.db.prepare("DELETE FROM space_device_bindings WHERE space_key = ?")
        .run(oldSpaceKey);
    }
    this.db.prepare(`INSERT INTO space_device_bindings
      (space_key, device_id, project_id, local_cwd, local_wiki_dir, local_reference_paths_json,
       allow_remote_exec, exec_policy_json, capabilities_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(space_key, device_id) DO UPDATE SET
        project_id = excluded.project_id,
        local_cwd = excluded.local_cwd,
        local_wiki_dir = excluded.local_wiki_dir,
        local_reference_paths_json = excluded.local_reference_paths_json,
        updated_at = excluded.updated_at`)
      .run(
        spaceKey,
        localDeviceId,
        id,
        defaultCwd ?? "",
        wikiDir ?? "",
        JSON.stringify(referencePaths),
        existingBinding?.allowRemoteExec ? 1 : 0,
        JSON.stringify(existingBinding?.execPolicy ?? {}),
        JSON.stringify(existingBinding?.capabilities ?? {}),
        at,
      );

    return this.getProject(id);
  }

  getSpaceDeviceBinding(spaceKey: string, deviceId?: string): SpaceDeviceBinding | undefined {
    const cleanSpaceKey = normalizeSpaceKey(spaceKey);
    if (!cleanSpaceKey) return undefined;
    const cleanDeviceId = deviceId?.trim() || this.getOrCreateLocalDeviceId();
    const row = this.db.prepare(
      "SELECT * FROM space_device_bindings WHERE space_key = ? AND device_id = ?",
    ).get(cleanSpaceKey, cleanDeviceId) as SpaceDeviceBindingRow | undefined;
    return row ? spaceDeviceBindingFromRow(row) : undefined;
  }

  listSpaceDeviceBindings(spaceKey: string): SpaceDeviceBinding[] {
    const cleanSpaceKey = normalizeSpaceKey(spaceKey);
    if (!cleanSpaceKey) return [];
    const rows = this.db.prepare(
      "SELECT * FROM space_device_bindings WHERE space_key = ? ORDER BY updated_at DESC, device_id ASC",
    ).all(cleanSpaceKey) as unknown as SpaceDeviceBindingRow[];
    return rows.map(spaceDeviceBindingFromRow);
  }

  listAllSpaceDeviceBindings(deviceId?: string): SpaceDeviceBinding[] {
    const rows = deviceId?.trim()
      ? this.db.prepare(
          "SELECT * FROM space_device_bindings WHERE device_id = ? ORDER BY space_key ASC",
        ).all(deviceId.trim()) as unknown as SpaceDeviceBindingRow[]
      : this.db.prepare(
          "SELECT * FROM space_device_bindings ORDER BY space_key ASC, device_id ASC",
        ).all() as unknown as SpaceDeviceBindingRow[];
    return rows.map(spaceDeviceBindingFromRow);
  }

  upsertSpaceDeviceBinding(input: SpaceDeviceBindingInput, at = Date.now()): SpaceDeviceBinding {
    const spaceKey = normalizeSpaceKey(input.spaceKey);
    if (!spaceKey) throw new Error("空间标识 spaceKey 无效。");
    const localDeviceId = this.getOrCreateLocalDeviceId(at);
    const deviceId = input.deviceId?.trim() || localDeviceId;
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(deviceId)) {
      throw new Error("设备标识 deviceId 无效。");
    }

    const existing = this.getSpaceDeviceBinding(spaceKey, deviceId);
    const linkedProject = (input.projectId?.trim() ? this.findProject(input.projectId.trim()) : undefined)
      ?? (existing?.projectId ? this.findProject(existing.projectId) : undefined)
      ?? this.findProjectBySpaceKey(spaceKey);
    const projectId = linkedProject?.id ?? input.projectId?.trim() ?? existing?.projectId ?? "";

    const localCwd = input.localCwd !== undefined
      ? (assertOptionalPath(input.localCwd, "本机代码目录") ?? "")
      : (existing?.localCwd ?? "");
    const localWikiDir = input.localWikiDir !== undefined
      ? (assertOptionalPath(input.localWikiDir, "本机自定义资料库目录") ?? "")
      : (existing?.localWikiDir ?? "");
    const localReferencePaths = input.localReferencePaths !== undefined
      ? (input.localReferencePaths === null
        ? []
        : [...new Set(input.localReferencePaths
            .filter((p): p is string => typeof p === "string")
            .map((p) => assertOptionalPath(p, "外部参考路径") ?? "")
            .filter((p) => p.length > 0 && p.length <= 2_048))].slice(0, 24))
      : (existing?.localReferencePaths ?? []);
    const allowRemoteExec = input.allowRemoteExec !== undefined
      ? (input.allowRemoteExec ? 1 : 0)
      : (existing?.allowRemoteExec ? 1 : 0);
    const execPolicy = input.execPolicy !== undefined
      ? (input.execPolicy === null ? {} : normalizeJsonObject(input.execPolicy, "本机执行策略"))
      : (existing?.execPolicy ?? {});
    const capabilities = input.capabilities !== undefined
      ? (input.capabilities === null ? {} : normalizeJsonObject(input.capabilities, "本机能力摘要"))
      : (existing?.capabilities ?? {});

    this.db.prepare(`INSERT INTO space_device_bindings
      (space_key, device_id, project_id, local_cwd, local_wiki_dir, local_reference_paths_json,
       allow_remote_exec, exec_policy_json, capabilities_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(space_key, device_id) DO UPDATE SET
        project_id = excluded.project_id,
        local_cwd = excluded.local_cwd,
        local_wiki_dir = excluded.local_wiki_dir,
        local_reference_paths_json = excluded.local_reference_paths_json,
        allow_remote_exec = excluded.allow_remote_exec,
        exec_policy_json = excluded.exec_policy_json,
        capabilities_json = excluded.capabilities_json,
        updated_at = excluded.updated_at`)
      .run(
        spaceKey,
        deviceId,
        projectId,
        localCwd,
        localWikiDir,
        JSON.stringify(localReferencePaths),
        allowRemoteExec,
        JSON.stringify(execPolicy),
        JSON.stringify(capabilities),
        at,
      );

    // Bidirectional compatibility projection: refresh legacy task_projects path columns for current device
    if (deviceId === localDeviceId && linkedProject) {
      this.db.prepare(
        "UPDATE task_projects SET default_cwd = ?, wiki_dir = ?, reference_paths_json = ?, updated_at = ? WHERE id = ?",
      ).run(
        localCwd || null,
        localWikiDir || null,
        JSON.stringify(localReferencePaths),
        at,
        linkedProject.id,
      );
    }

    return this.getSpaceDeviceBinding(spaceKey, deviceId)!;
  }

  deleteSpaceDeviceBinding(spaceKey: string, deviceId?: string): boolean {
    const cleanSpaceKey = normalizeSpaceKey(spaceKey);
    if (!cleanSpaceKey) return false;
    const cleanDeviceId = deviceId?.trim() || this.getOrCreateLocalDeviceId();
    const res = this.db.prepare(
      "DELETE FROM space_device_bindings WHERE space_key = ? AND device_id = ?",
    ).run(cleanSpaceKey, cleanDeviceId);
    return Number(res.changes) > 0;
  }

  disableLocalSpaceRemoteExec(spaceKey?: string, at = Date.now()): number {
    const localDeviceId = this.getOrCreateLocalDeviceId(at);
    if (spaceKey?.trim()) {
      const clean = normalizeSpaceKey(spaceKey);
      if (!clean) return 0;
      const res = this.db.prepare(
        "UPDATE space_device_bindings SET allow_remote_exec = 0, updated_at = ? WHERE space_key = ? AND device_id = ? AND allow_remote_exec != 0",
      ).run(at, clean, localDeviceId);
      return Number(res.changes);
    }
    const res = this.db.prepare(
      "UPDATE space_device_bindings SET allow_remote_exec = 0, updated_at = ? WHERE device_id = ? AND allow_remote_exec != 0",
    ).run(at, localDeviceId);
    return Number(res.changes);
  }

  recordSpacePeerAuditLog(input: {
    callerDeviceId: string;
    callerDeviceName?: string;
    spaceKey: string;
    rootTaskId?: string;
    method: string;
    summary?: string;
    verdict: SpacePeerAuditVerdict;
    exitCode?: number | null;
    durationMs?: number | null;
    errorMessage?: string;
    createdAt?: number;
  }): SpacePeerAuditLogRecord {
    const id = `spaud_${randomUUID().slice(0, 12)}`;
    const createdAt = input.createdAt ?? Date.now();
    const spaceKey = normalizeSpaceKey(input.spaceKey) || input.spaceKey.trim().slice(0, 80);
    const callerDeviceId = input.callerDeviceId.trim().slice(0, 80);
    const callerDeviceName = (input.callerDeviceName ?? "").trim().slice(0, 120);
    const rootTaskId = (input.rootTaskId ?? "").trim().slice(0, 80);
    const method = input.method.trim().slice(0, 80);
    const summary = boundText((input.summary ?? "").trim(), 400);
    const errorMessage = boundText((input.errorMessage ?? "").trim(), 500);
    const exitCode = typeof input.exitCode === "number" && Number.isFinite(input.exitCode) ? Math.trunc(input.exitCode) : null;
    const durationMs = typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? Math.max(0, Math.trunc(input.durationMs)) : null;

    this.db.prepare(`INSERT INTO space_peer_audit_logs
      (id, caller_device_id, caller_device_name, space_key, root_task_id, method, summary, verdict, exit_code, duration_ms, error_message, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, callerDeviceId, callerDeviceName, spaceKey, rootTaskId, method, summary, input.verdict, exitCode, durationMs, errorMessage, createdAt);

    // Keep bounded audit history per space (latest 500 entries)
    this.db.prepare(`DELETE FROM space_peer_audit_logs WHERE space_key = ? AND id NOT IN (
      SELECT id FROM space_peer_audit_logs WHERE space_key = ? ORDER BY created_at DESC LIMIT 500
    )`).run(spaceKey, spaceKey);

    return {
      id,
      callerDeviceId,
      callerDeviceName,
      spaceKey,
      ...(rootTaskId ? { rootTaskId } : {}),
      method,
      summary,
      verdict: input.verdict,
      ...(exitCode !== null ? { exitCode } : {}),
      ...(durationMs !== null ? { durationMs } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      createdAt,
    };
  }

  listSpacePeerAuditLogs(spaceKey?: string, limit = 40): SpacePeerAuditLogRecord[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)));
    type AuditRow = {
      id: string;
      caller_device_id: string;
      caller_device_name: string;
      space_key: string;
      root_task_id: string;
      method: string;
      summary: string;
      verdict: SpacePeerAuditVerdict;
      exit_code: number | null;
      duration_ms: number | null;
      error_message: string;
      created_at: number;
    };
    const rows = (spaceKey?.trim()
      ? this.db.prepare(
          "SELECT * FROM space_peer_audit_logs WHERE space_key = ? ORDER BY created_at DESC LIMIT ?",
        ).all(normalizeSpaceKey(spaceKey) || spaceKey.trim(), cap)
      : this.db.prepare(
          "SELECT * FROM space_peer_audit_logs ORDER BY created_at DESC LIMIT ?",
        ).all(cap)) as unknown as AuditRow[];
    return rows.map((r) => ({
      id: r.id,
      callerDeviceId: r.caller_device_id,
      callerDeviceName: r.caller_device_name,
      spaceKey: r.space_key,
      ...(r.root_task_id ? { rootTaskId: r.root_task_id } : {}),
      method: r.method,
      summary: r.summary,
      verdict: r.verdict,
      ...(r.exit_code !== null ? { exitCode: r.exit_code } : {}),
      ...(r.duration_ms !== null ? { durationMs: r.duration_ms } : {}),
      ...(r.error_message ? { errorMessage: r.error_message } : {}),
      createdAt: r.created_at,
    }));
  }

  private spacePeerQueuedJobFromRow(row: {
    id: string;
    org_id: string;
    project_id: string;
    space_key: string;
    root_task_id: string;
    task_id: string;
    channel_id: string;
    idempotency_key: string;
    target_device_id: string;
    target_condition_json: string;
    method: string;
    payload_json: string;
    status: SpacePeerQueueStatus;
    attempts: number;
    max_attempts: number;
    expires_at: number;
    dispatched_device_id: string;
    result_json: string;
    error_message: string;
    created_at: number;
    updated_at: number;
    completed_at: number | null;
  }): SpacePeerQueuedJob {
    let targetCondition: TaskTargetNodeSpec | undefined;
    try {
      const parsed = JSON.parse(row.target_condition_json || "{}") as TaskTargetNodeSpec;
      if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) targetCondition = parsed;
    } catch { /* ignore */ }
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload_json || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch { /* ignore */ }
    let result: Record<string, unknown> | undefined;
    if (row.result_json) {
      try {
        const parsed = JSON.parse(row.result_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) result = parsed as Record<string, unknown>;
      } catch { /* ignore */ }
    }
    return {
      id: row.id,
      ...(row.org_id ? { orgId: row.org_id } : {}),
      ...(row.project_id ? { projectId: row.project_id } : {}),
      spaceKey: row.space_key,
      ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
      ...(row.task_id ? { taskId: row.task_id } : {}),
      ...(row.channel_id ? { channelId: row.channel_id } : {}),
      ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
      ...(row.target_device_id ? { targetDeviceId: row.target_device_id } : {}),
      ...(targetCondition ? { targetCondition } : {}),
      method: row.method,
      payload,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      expiresAt: row.expires_at,
      ...(row.dispatched_device_id ? { dispatchedDeviceId: row.dispatched_device_id } : {}),
      ...(result ? { result } : {}),
      ...(row.error_message ? { errorMessage: row.error_message } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    };
  }

  enqueueSpacePeerJob(input: SpacePeerQueuedJobInput, at = Date.now()): { job: SpacePeerQueuedJob; deduplicated: boolean } {
    const spaceKey = normalizeSpaceKey(input.spaceKey);
    if (!spaceKey) throw new Error("入队失败：spaceKey 无效。");
    const idempotencyKey = (input.idempotencyKey ?? "").trim().slice(0, 128);
    if (idempotencyKey) {
      const existing = this.db.prepare(
        "SELECT * FROM space_peer_job_queue WHERE space_key = ? AND idempotency_key = ? LIMIT 1",
      ).get(spaceKey, idempotencyKey) as Parameters<WorkspaceStore["spacePeerQueuedJobFromRow"]>[0] | undefined;
      if (existing) {
        return { job: this.spacePeerQueuedJobFromRow(existing), deduplicated: true };
      }
    }
    const id = `spq_${randomUUID().slice(0, 12)}`;
    const maxAttempts = Math.max(1, Math.min(5, Math.floor(input.maxAttempts ?? 3)));
    const ttlMs = Math.max(60_000, Math.min(7 * 24 * 60 * 60_000, Math.floor(input.ttlMs ?? 24 * 60 * 60_000)));
    const expiresAt = at + ttlMs;
    this.db.prepare(`INSERT INTO space_peer_job_queue
      (id, org_id, project_id, space_key, root_task_id, task_id, channel_id, idempotency_key,
       target_device_id, target_condition_json, method, payload_json, status, attempts, max_attempts,
       expires_at, dispatched_device_id, result_json, error_message, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, '', '', '', ?, ?, NULL)`)
      .run(
        id,
        (input.orgId ?? "").trim(),
        (input.projectId ?? "").trim(),
        spaceKey,
        (input.rootTaskId ?? "").trim(),
        (input.taskId ?? "").trim(),
        (input.channelId ?? "").trim(),
        idempotencyKey,
        (input.targetDeviceId ?? "").trim(),
        JSON.stringify(input.targetCondition ?? {}),
        input.method.trim(),
        JSON.stringify(input.payload ?? {}),
        maxAttempts,
        expiresAt,
        at,
        at,
      );
    return { job: this.getSpacePeerJob(id)!, deduplicated: false };
  }

  getSpacePeerJob(id: string): SpacePeerQueuedJob | undefined {
    const row = this.db.prepare("SELECT * FROM space_peer_job_queue WHERE id = ?")
      .get(id.trim()) as Parameters<WorkspaceStore["spacePeerQueuedJobFromRow"]>[0] | undefined;
    return row ? this.spacePeerQueuedJobFromRow(row) : undefined;
  }

  listSpacePeerJobs(opts?: { spaceKey?: string; statuses?: SpacePeerQueueStatus[]; rootTaskId?: string; limit?: number }): SpacePeerQueuedJob[] {
    const conds: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.spaceKey?.trim()) {
      conds.push("space_key = ?");
      params.push(normalizeSpaceKey(opts.spaceKey) || opts.spaceKey.trim());
    }
    if (opts?.rootTaskId?.trim()) {
      conds.push("root_task_id = ?");
      params.push(opts.rootTaskId.trim());
    }
    if (opts?.statuses?.length) {
      conds.push(`status IN (${opts.statuses.map(() => "?").join(", ")})`);
      params.push(...opts.statuses);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 60)));
    params.push(cap);
    const rows = this.db.prepare(
      `SELECT * FROM space_peer_job_queue ${where} ORDER BY created_at DESC LIMIT ?`,
    ).all(...params) as unknown as Array<Parameters<WorkspaceStore["spacePeerQueuedJobFromRow"]>[0]>;
    return rows.map((r) => this.spacePeerQueuedJobFromRow(r));
  }

  claimSpacePeerJob(id: string, dispatchedDeviceId: string, at = Date.now()): SpacePeerQueuedJob | undefined {
    const res = this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = 'dispatching', attempts = attempts + 1, dispatched_device_id = ?, updated_at = ?
       WHERE id = ? AND status = 'queued' AND attempts < max_attempts AND expires_at > ?`,
    ).run(dispatchedDeviceId.trim(), at, id.trim(), at);
    if (Number(res.changes) !== 1) return undefined;
    return this.getSpacePeerJob(id);
  }

  requeueSpacePeerJob(id: string, errorMessage?: string, at = Date.now()): SpacePeerQueuedJob | undefined {
    const current = this.getSpacePeerJob(id);
    if (!current || current.status !== "dispatching") return undefined;
    const nextStatus: SpacePeerQueueStatus = current.attempts >= current.maxAttempts ? "failed" : "queued";
    const res = this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = ?, error_message = ?, updated_at = ?, completed_at = ?
       WHERE id = ? AND status = 'dispatching'`,
    ).run(
      nextStatus,
      boundText((errorMessage ?? "").trim(), 600),
      at,
      nextStatus === "failed" ? at : null,
      id.trim(),
    );
    if (Number(res.changes) !== 1) return undefined;
    return this.getSpacePeerJob(id);
  }

  completeSpacePeerJob(
    id: string,
    outcome: { status: "completed" | "failed"; result?: Record<string, unknown>; errorMessage?: string },
    at = Date.now(),
  ): SpacePeerQueuedJob | undefined {
    const res = this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = ?, result_json = ?, error_message = ?, updated_at = ?, completed_at = ?
       WHERE id = ? AND status = 'dispatching'`,
    ).run(
      outcome.status,
      outcome.result ? JSON.stringify(outcome.result) : "",
      boundText((outcome.errorMessage ?? "").trim(), 600),
      at,
      at,
      id.trim(),
    );
    if (Number(res.changes) !== 1) return undefined;
    return this.getSpacePeerJob(id);
  }

  cancelSpacePeerJob(id: string, reason = "已取消排队作业", at = Date.now()): SpacePeerQueuedJob | undefined {
    const res = this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = 'cancelled', error_message = ?, updated_at = ?, completed_at = ?
       WHERE id = ? AND status IN ('queued', 'dispatching', 'running')`,
    ).run(boundText(reason, 300), at, at, id.trim());
    if (Number(res.changes) === 0) return this.getSpacePeerJob(id);
    return this.getSpacePeerJob(id);
  }

  expireStaleSpacePeerJobs(now = Date.now()): number {
    // 1. Expire both queued and dispatching jobs whose TTL has elapsed
    const expired = this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = 'expired', error_message = '等待目标节点超时已过期', updated_at = ?, completed_at = ?
       WHERE status IN ('queued', 'dispatching') AND expires_at <= ?`,
    ).run(now, now, now);
    // 2. Recover stale dispatching jobs still within TTL (respecting max_attempts)
    const staleBefore = now - 15 * 60_000;
    this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = 'queued', updated_at = ?
       WHERE status = 'dispatching' AND updated_at < ? AND expires_at > ? AND attempts < max_attempts`,
    ).run(now, staleBefore, now);
    this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = 'failed', error_message = '跨设备派发中断且达到最大重试次数', updated_at = ?, completed_at = ?
       WHERE status = 'dispatching' AND updated_at < ? AND expires_at > ? AND attempts >= max_attempts`,
    ).run(now, now, staleBefore, now);
    return Number(expired.changes);
  }

  recoverOrphanedSpacePeerJobs(now = Date.now()): number {
    const expired = this.expireStaleSpacePeerJobs(now);
    const requeued = this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = 'queued', error_message = '应用重启后自动恢复排队', updated_at = ?
       WHERE status = 'dispatching' AND expires_at > ? AND attempts < max_attempts`,
    ).run(now, now);
    const failed = this.db.prepare(
      `UPDATE space_peer_job_queue
       SET status = 'failed', error_message = '应用重启时派发中断且已达最大重试次数', updated_at = ?, completed_at = ?
       WHERE status = 'dispatching' AND expires_at > ? AND attempts >= max_attempts`,
    ).run(now, now, now);
    return expired + Number(requeued.changes) + Number(failed.changes);
  }

  reorderProjects(projectIds: string[], orgId?: string, at = Date.now()): TaskProject[] {
    if (!Array.isArray(projectIds)) throw new Error("项目排序列表无效。");
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of projectIds) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const cleanId = assertId(raw, "项目标识");
      if (seen.has(cleanId)) continue;
      seen.add(cleanId);
      deduped.push(cleanId);
    }

    let effectiveOrgId = orgId ? assertId(orgId, "组织标识") : undefined;
    if (!effectiveOrgId && deduped.length > 0) {
      for (const id of deduped) {
        const found = this.findProject(id);
        if (found?.orgId) {
          effectiveOrgId = found.orgId;
          break;
        }
      }
    }
    if (!effectiveOrgId) {
      effectiveOrgId = this.getActiveOrganizationId() ?? undefined;
    }
    const scopedAll = this.listProjects(true, effectiveOrgId);
    const activeById = new Map(scopedAll.filter((p) => !p.archived).map((p) => [p.id, p]));
    const orderedIds: string[] = [];
    for (const id of deduped) {
      if (activeById.has(id)) orderedIds.push(id);
    }
    for (const proj of scopedAll) {
      if (!proj.archived && !seen.has(proj.id)) {
        orderedIds.push(proj.id);
      }
    }
    const updateStmt = this.db.prepare("UPDATE task_projects SET sort_order = ?, updated_at = ? WHERE id = ?");
    this.db.exec("BEGIN");
    try {
      orderedIds.forEach((id, index) => {
        updateStmt.run(index, at, id);
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.listProjects(true, effectiveOrgId);
  }

  pinDocumentToProject(projectId: string, documentId: string, pin = true, at = Date.now()): TaskProject {
    const project = this.getProject(projectId);
    const doc = this.getDocument(documentId);
    const existing = project.pinnedDocIds ?? [];
    const next = pin
      ? [...new Set([...existing, doc.id])].slice(0, 32)
      : existing.filter((id) => id !== doc.id);
    this.db.prepare("UPDATE task_projects SET pinned_doc_ids_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(next), at, project.id);
    return this.getProject(project.id);
  }

  setProjectArchived(id: string, archived: boolean, at = Date.now()): TaskProject {
    const project = this.getProject(id);
    this.db.prepare("UPDATE task_projects SET archived = ?, updated_at = ? WHERE id = ?")
      .run(archived ? 1 : 0, at, project.id);
    return this.getProject(project.id);
  }

  deleteProject(id: string): {
    deleted: boolean;
    unlinkedTasks: number;
    unlinkedSchedules: number;
    unlinkedWatchers: number;
    unlinkedSignalFlows: number;
    unlinkedTools: number;
    unlinkedQuickActions: number;
    unlinkedSkills: number;
  } {
    const cleanId = assertId(id, "项目标识");
    const existing = this.findProject(cleanId);
    if (!existing) {
      return {
        deleted: false,
        unlinkedTasks: 0,
        unlinkedSchedules: 0,
        unlinkedWatchers: 0,
        unlinkedSignalFlows: 0,
        unlinkedTools: 0,
        unlinkedQuickActions: 0,
        unlinkedSkills: 0,
      };
    }
    const now = Date.now();
    const hasTable = (table: string): boolean => Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
    );
    const unlinkedTasks = Number(this.db.prepare("UPDATE background_tasks SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    const unlinkedSchedules = Number(this.db.prepare("UPDATE task_schedules SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    const unlinkedWatchers = Number(this.db.prepare("UPDATE folder_watchers SET project_id = NULL WHERE project_id = ?").run(cleanId).changes)
      + Number(this.db.prepare("UPDATE github_watchers SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    const unlinkedQuickActions = Number(this.db.prepare("UPDATE quick_actions SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    let unlinkedSkills = 0;
    if (hasTable("agent_skills")) {
      const skillCols = this.db.prepare("PRAGMA table_info(agent_skills)").all() as Array<{ name: string }>;
      if (skillCols.some((c) => c.name === "project_id")) {
        unlinkedSkills = Number(
          this.db.prepare("UPDATE agent_skills SET project_id = NULL WHERE project_id = ?").run(cleanId).changes,
        );
      }
    }

    // Unlink deleted space from peer Signal Flow rules (both rule-level project_id and target_json.projectId)
    let unlinkedSignalFlows = 0;
    if (hasTable("signal_flow_rules")) {
      const touchedFlowIds = new Set<string>();
      const ruleRows = this.db.prepare(
        "SELECT id, project_id, target_json FROM signal_flow_rules",
      ).all() as Array<{ id: string; project_id: string | null; target_json: string }>;
      const updateFlow = this.db.prepare(
        "UPDATE signal_flow_rules SET project_id = ?, target_json = ?, updated_at = ? WHERE id = ?",
      );
      for (const row of ruleRows) {
        let changed = false;
        let nextProjectId = row.project_id;
        if (nextProjectId === cleanId) {
          nextProjectId = null;
          changed = true;
        }
        let nextTargetJson = row.target_json;
        const parsedTarget = parseJson<Record<string, unknown> | null>(row.target_json, null);
        if (parsedTarget && typeof parsedTarget === "object" && !Array.isArray(parsedTarget) && parsedTarget.projectId === cleanId) {
          const rest = { ...parsedTarget };
          delete rest.projectId;
          nextTargetJson = JSON.stringify(rest);
          changed = true;
        }
        if (changed) {
          updateFlow.run(nextProjectId, nextTargetJson, now, row.id);
          touchedFlowIds.add(row.id);
        }
      }
      unlinkedSignalFlows = touchedFlowIds.size;
    }

    // Scrub deleted space ID from sibling spaces' linked_project_ids_json
    const siblingLinks = this.db.prepare("SELECT id, linked_project_ids_json FROM task_projects WHERE id != ?").all(cleanId) as Array<{
      id: string;
      linked_project_ids_json: string;
    }>;
    const updateSibling = this.db.prepare("UPDATE task_projects SET linked_project_ids_json = ?, updated_at = ? WHERE id = ?");
    for (const sib of siblingLinks) {
      const ids = parseJson<string[]>(sib.linked_project_ids_json, []);
      if (ids.includes(cleanId)) {
        updateSibling.run(JSON.stringify(ids.filter((pid) => pid !== cleanId)), now, sib.id);
      }
    }

    // Scrub deleted space ID from peer external channels and connector bindings
    if (hasTable("external_channel_links")) {
      const extLinks = this.db.prepare("SELECT id, linked_project_ids_json FROM external_channel_links").all() as Array<{
        id: string;
        linked_project_ids_json: string;
      }>;
      const updateExt = this.db.prepare("UPDATE external_channel_links SET linked_project_ids_json = ?, updated_at = ? WHERE id = ?");
      for (const row of extLinks) {
        const ids = parseJson<string[]>(row.linked_project_ids_json, []);
        if (ids.includes(cleanId)) {
          updateExt.run(JSON.stringify(ids.filter((pid) => pid !== cleanId)), now, row.id);
        }
      }
    }
    if (hasTable("partner_bindings")) {
      const bindings = this.db.prepare("SELECT id, scope_json FROM partner_bindings").all() as Array<{
        id: string;
        scope_json: string;
      }>;
      const updateBinding = this.db.prepare("UPDATE partner_bindings SET scope_json = ?, updated_at = ? WHERE id = ?");
      for (const row of bindings) {
        const scope = parseJson<Record<string, unknown>>(row.scope_json, {});
        if (Array.isArray(scope.linkedProjectIds) && scope.linkedProjectIds.includes(cleanId)) {
          const nextIds = (scope.linkedProjectIds as unknown[]).filter((pid) => pid !== cleanId);
          const nextScope = { ...scope };
          if (nextIds.length > 0) nextScope.linkedProjectIds = nextIds;
          else delete nextScope.linkedProjectIds;
          updateBinding.run(JSON.stringify(nextScope), now, row.id);
        }
      }
    }

    if (hasTable("space_device_bindings")) {
      if (existing.spaceKey) {
        this.db.prepare("DELETE FROM space_device_bindings WHERE project_id = ? OR space_key = ?")
          .run(cleanId, existing.spaceKey);
      } else {
        this.db.prepare("DELETE FROM space_device_bindings WHERE project_id = ?").run(cleanId);
      }
    }

    this.db.prepare("DELETE FROM task_projects WHERE id = ?").run(cleanId);
    return {
      deleted: true,
      unlinkedTasks,
      unlinkedSchedules,
      unlinkedWatchers,
      unlinkedSignalFlows,
      unlinkedTools: 0,
      unlinkedQuickActions,
      unlinkedSkills,
    };
  }

  /**
   * Removes a skill ID from any project's legacy `skill_ids_json` array so moving a skill
   * via `agent_skills.project_id` is authoritative with no stale legacy override.
   */
  scrubLegacyProjectSkillId(skillId: string): number {
    const cleanSkillId = skillId.trim();
    if (!cleanSkillId) return 0;
    const cols = this.db.prepare("PRAGMA table_info(task_projects)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "skill_ids_json")) return 0;
    const rows = this.db.prepare("SELECT id, skill_ids_json FROM task_projects").all() as Array<{
      id: string;
      skill_ids_json: string | null;
    }>;
    const update = this.db.prepare("UPDATE task_projects SET skill_ids_json = ?, updated_at = ? WHERE id = ?");
    const now = Date.now();
    let changedCount = 0;
    for (const row of rows) {
      const ids = parseJson<string[]>(row.skill_ids_json ?? "[]", []);
      if (!ids.includes(cleanSkillId)) continue;
      update.run(JSON.stringify(ids.filter((id) => id !== cleanSkillId)), now, row.id);
      changedCount += 1;
    }
    return changedCount;
  }

  // --- Runtime Providers ---

  listProviders(): RuntimeProviderRecord[] {
    const rows = this.db.prepare("SELECT * FROM runtime_providers ORDER BY available DESC, created_at ASC")
      .all() as unknown as ProviderRow[];
    return rows.map(providerFromRow);
  }

  findProvider(id: string | undefined | null): RuntimeProviderRecord | undefined {
    const clean = typeof id === "string" ? id.trim() : "";
    if (!clean) return undefined;
    const row = this.db.prepare("SELECT * FROM runtime_providers WHERE id = ?").get(clean) as ProviderRow | undefined;
    return row ? providerFromRow(row) : undefined;
  }

  getProvider(id: string): RuntimeProviderRecord {
    const row = this.db.prepare("SELECT * FROM runtime_providers WHERE id = ?").get(assertId(id, "执行器标识")) as ProviderRow | undefined;
    if (!row) throw new Error("找不到这个外部执行器。");
    return providerFromRow(row);
  }

  upsertProvider(input: RuntimeProviderInput, at = Date.now()): RuntimeProviderRecord {
    const id = input.id ? assertId(input.id, "执行器标识") : `rt:${randomUUID().slice(0, 12)}`;
    const name = assertText(input.name, "执行器名称", 120);
    if (!RUNTIME_KINDS.includes(input.kind)) throw new Error("仅支持外部 CLI 或 ACP 执行器。");
    if (input.preset !== undefined && !RUNTIME_PRESETS.includes(input.preset)) throw new Error("执行器预设无效。");
    if (!input.command || !input.command.trim()) {
      throw new Error("外部执行器需要填写可执行命令。");
    }
    const command = assertOptionalPath(input.command, "执行命令");
    const config = { ...normalizeJsonObject(input.config, "执行器配置") };
    const available = input.available ?? false;
    if (available && config.syncedPlaceholder === true) {
      delete config.syncedPlaceholder;
    }
    const detectedVersion = input.detectedVersion ? assertText(input.detectedVersion, "版本号", 128) : null;
    const lastCheckedAt = input.lastCheckedAt ?? null;

    this.db.prepare(`INSERT INTO runtime_providers
      (id, name, kind, preset, command, config_json, available, detected_version, last_checked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, kind = excluded.kind, preset = excluded.preset, command = excluded.command,
        config_json = excluded.config_json, available = excluded.available,
        detected_version = excluded.detected_version, last_checked_at = excluded.last_checked_at,
        updated_at = excluded.updated_at`)
      .run(id, name, input.kind, input.preset ?? null, command, JSON.stringify(config),
        Number(Boolean(available)), detectedVersion, lastCheckedAt, at, at);
    return this.getProvider(id);
  }

  isProviderReferenced(id: string): boolean {
    const providerId = assertId(id, "执行器标识");
    return Boolean(
      this.db.prepare("SELECT 1 FROM agents WHERE runtime_provider_id = ? LIMIT 1").get(providerId)
      || this.db.prepare("SELECT 1 FROM channel_sessions WHERE runtime_provider_id = ? LIMIT 1").get(providerId),
    );
  }

  deleteProvider(id: string): { id: string } {
    const providerId = assertId(id, "执行器标识");
    const agentInUse = this.db.prepare("SELECT 1 FROM agents WHERE runtime_provider_id = ? LIMIT 1").get(providerId);
    if (agentInUse) {
      throw new Error("仍有伙伴绑定了这个执行器，请先切换它们的执行器后再删除。");
    }
    const sessionInUse = this.db.prepare("SELECT 1 FROM channel_sessions WHERE runtime_provider_id = ? LIMIT 1").get(providerId);
    if (sessionInUse) {
      throw new Error("仍有会话记录引用了这个执行器，无法删除。");
    }
    const removed = this.db.prepare("DELETE FROM runtime_providers WHERE id = ?").run(providerId);
    if (removed.changes !== 1) throw new Error("找不到这个执行器。");
    return { id: providerId };
  }

  /**
   * Deletes an additional runtime slot cleanly by migrating bound agents to a sibling replacement
   * (clearing `pinProviderSlot`), pruning fallback references, and dropping stale external session links.
   */
  deleteProviderWithMigration(
    id: string,
    replacementProviderId?: string,
    at = Date.now(),
    options?: { clearModelOverride?: boolean },
  ): { id: string; migratedAgentCount: number } {
    const providerId = assertId(id, "执行器标识");
    this.getProvider(providerId);
    const replacement = replacementProviderId?.trim();
    if (replacement) {
      if (replacement === providerId) throw new Error("迁移目标执行器不能与待删除执行器相同。");
      this.getProvider(replacement);
    }

    let migratedAgentCount = 0;
    this.db.exec("BEGIN");
    try {
      const boundAgents = this.db.prepare(
        "SELECT id, runtime_override_json FROM agents WHERE runtime_provider_id = ?",
      ).all(providerId) as Array<{ id: string; runtime_override_json: string | null }>;

      if (boundAgents.length > 0) {
        if (!replacement) {
          throw new Error("仍有伙伴绑定了这个执行器，请先切换它们的执行器后再删除。");
        }
        const updateAgent = this.db.prepare(
          "UPDATE agents SET runtime_provider_id = ?, runtime_override_json = ?, updated_at = ? WHERE id = ?",
        );
        for (const row of boundAgents) {
          let nextOverride: Record<string, unknown> | null = null;
          if (row.runtime_override_json) {
            try {
              const parsed = JSON.parse(row.runtime_override_json) as Record<string, unknown>;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                delete parsed.pinProviderSlot;
                if (options?.clearModelOverride) {
                  delete parsed.model;
                  delete parsed.reasoningEffort;
                }
                nextOverride = Object.keys(parsed).length > 0 ? parsed : null;
              }
            } catch {
              nextOverride = null;
            }
          }
          updateAgent.run(replacement, nextOverride ? JSON.stringify(nextOverride) : null, at, row.id);
          migratedAgentCount += 1;
        }
      }

      // External CLI resume sessions tied to the removed slot cannot be resumed after deletion
      this.db.prepare("DELETE FROM channel_sessions WHERE runtime_provider_id = ?").run(providerId);

      const removed = this.db.prepare("DELETE FROM runtime_providers WHERE id = ?").run(providerId);
      if (removed.changes !== 1) throw new Error("找不到这个执行器。");
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }

    return { id: providerId, migratedAgentCount };
  }

  resetProviderSessions(providerId: string, at = Date.now()): { resetCount: number } {
    const cleanId = assertId(providerId, "执行器标识");
    const result = this.db
      .prepare("UPDATE channel_sessions SET status = 'reset', updated_at = ? WHERE runtime_provider_id = ? AND status = 'active'")
      .run(at, cleanId);
    return { resetCount: Number(result.changes) };
  }

  // --- Agents ---

  listAgents(includeArchived = false, orgId?: string): AgentProfile[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (!includeArchived) conditions.push("archived = 0");
    if (orgId) {
      conditions.push("org_id = ?");
      params.push(orgId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM agents
      ${where}
      ORDER BY (id = ?) DESC, is_builtin DESC, created_at ASC`)
      .all(...params, DEFAULT_AGENT_ID) as unknown as AgentRow[];
    return rows.map(agentFromRow);
  }

  reorderAgents(_agentIds: string[], orgId?: string): AgentProfile[] {
    const effectiveOrgId = orgId ? assertId(orgId, "组织标识") : undefined;
    return this.listAgents(false, effectiveOrgId);
  }

  findAgent(id: string): AgentProfile | undefined {
    try {
      const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(assertId(id, "伙伴标识")) as AgentRow | undefined;
      return row ? agentFromRow(row) : undefined;
    } catch {
      return undefined;
    }
  }

  getAgent(id: string): AgentProfile {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(assertId(id, "伙伴标识")) as AgentRow | undefined;
    if (!row) throw new Error("找不到这个伙伴。");
    return agentFromRow(row);
  }

  /**
   * Resolve a partner reference with graceful single-partner fallback so historical
   * conversations/tasks carrying retired or missing partner IDs (including removed
   * `agent:general` after v32 convergence) seamlessly bind to the workspace's active partner.
   * Respects organization boundaries whenever `orgId` is explicitly supplied.
   */
  findResolvedAgent(preferredId?: string | null, orgId?: string | null): AgentProfile | undefined {
    const cleanOrg = typeof orgId === "string" && orgId.trim() ? orgId.trim() : undefined;
    const cleanId = typeof preferredId === "string" && preferredId.trim() ? preferredId.trim() : undefined;
    if (cleanId) {
      const found = this.findAgent(cleanId);
      if (found && !found.archived) {
        return found;
      }
    }
    if (cleanOrg) {
      return this.findPrimaryPartner(cleanOrg);
    }
    const activeOrgId = this.getActiveOrganizationId();
    if (activeOrgId) {
      const activePrimary = this.findPrimaryPartner(activeOrgId);
      if (activePrimary) return activePrimary;
    }
    return this.findPrimaryPartner();
  }

  resolveAgent(preferredId?: string | null, orgId?: string | null): AgentProfile {
    const resolved = this.findResolvedAgent(preferredId, orgId);
    if (!resolved) throw new Error("尚未配置任何可用伙伴。");
    return resolved;
  }

  getAgentBySlug(slug: string, orgId?: string): AgentProfile | undefined {
    const normalized = typeof slug === "string" ? slug.trim().toLowerCase() : "";
    if (!SAFE_SLUG.test(normalized)) return undefined;
    const row = (orgId
      ? this.db.prepare("SELECT * FROM agents WHERE slug = ? AND org_id = ? LIMIT 1").get(normalized, orgId)
      : this.db.prepare("SELECT * FROM agents WHERE slug = ? LIMIT 1").get(normalized)) as AgentRow | undefined;
    return row ? agentFromRow(row) : undefined;
  }

  findAgentByMention(token: string, orgId?: string): AgentProfile | undefined {
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (!trimmed) return undefined;
    const scoped = this.listAgents(false, orgId);
    return resolveMentionToken(scoped, trimmed);
  }

  ensureAgentDirectChannel(agent: AgentProfile, at = Date.now()): Channel {
    const existing = (agent.orgId
      ? this.db.prepare(`SELECT * FROM channels
          WHERE kind = 'direct' AND archived = 0 AND primary_agent_id = ? AND org_id = ?
            AND parent_task_id IS NULL
            AND substr(id, 1, 4) != 'ext:'
            AND substr(id, 1, 12) != 'channel:sec:' AND substr(id, 1, 14) != 'channel:topic:'
            AND substr(id, 1, 9) != 'sidechat:'
          ORDER BY last_activity_at DESC LIMIT 1`).get(agent.id, agent.orgId)
      : this.db.prepare(`SELECT * FROM channels
          WHERE kind = 'direct' AND archived = 0 AND primary_agent_id = ?
            AND parent_task_id IS NULL
            AND substr(id, 1, 4) != 'ext:'
            AND substr(id, 1, 12) != 'channel:sec:' AND substr(id, 1, 14) != 'channel:topic:'
            AND substr(id, 1, 9) != 'sidechat:'
          ORDER BY last_activity_at DESC LIMIT 1`).get(agent.id)) as ChannelRow | undefined;
    if (existing) return this.attachMembers(existing);
    return this.createChannel({
      ...(agent.orgId ? { orgId: agent.orgId } : {}),
      kind: "direct",
      title: agent.name,
      description: agent.description || `与「${agent.name}」的对话`,
      primaryAgentId: agent.id,
      defaultCwd: agent.defaultCwd,
      pinned: true,
    }, at);
  }

  upsertAgent(input: AgentProfileInput, at = Date.now()): AgentProfile {
    const requestedId = input.id ? assertId(input.id, "伙伴标识") : undefined;
    const name = assertText(input.name, "伙伴名称", 120);
    const description = assertText(input.description ?? "", "伙伴简介", 1_024, true);
    const finalOrgIdHint = input.orgId !== undefined
      ? (input.orgId ? assertId(input.orgId, "组织标识") : null)
      : undefined;

    let id = requestedId ?? `agent:${randomUUID().slice(0, 12)}`;
    let existingRow = this.db.prepare(
      "SELECT id, org_id, canonical_id, identity_revision, is_unbound_default, slug, name, description, avatar_json, system_prompt, runtime_provider_id, skill_ids_json, extension_ids_json, mcp_policy_json, execution_safety_mode FROM agents WHERE id = ?",
    )
      .get(id) as {
        id: string; org_id?: string | null; canonical_id?: string | null;
        identity_revision?: number | null; is_unbound_default?: number | null;
        slug?: string; name?: string; description?: string;
        avatar_json?: string; system_prompt?: string; runtime_provider_id?: string;
        skill_ids_json?: string; extension_ids_json?: string; mcp_policy_json?: string;
        execution_safety_mode?: ExecutionSafetyMode | null;
      } | undefined;

    const finalOrgId = finalOrgIdHint !== undefined ? finalOrgIdHint : (existingRow?.org_id ?? null);
    if (finalOrgId) this.getOrganization(finalOrgId);

    // Enforce single active partner per workspace (org_id IS NOT NULL), matching agents_single_per_org_uniq.
    if (!existingRow && finalOrgId) {
      const existingOrgPartner = this.db
        .prepare("SELECT id FROM agents WHERE org_id = ? AND archived = 0 LIMIT 1")
        .get(finalOrgId) as { id: string } | undefined;
      if (existingOrgPartner) {
        throw new Error("每个工作区仅保留唯一一位总伙伴，请直接更新当前伙伴配置。");
      }
    }

    const rawProviderId = input.runtimeProviderId !== undefined
      ? input.runtimeProviderId.trim()
      : (existingRow?.runtime_provider_id ?? UNBOUND_RUNTIME_PROVIDER_ID);
    const runtimeProviderId = rawProviderId && rawProviderId !== "builtin-api"
      ? assertId(rawProviderId, "执行器标识")
      : UNBOUND_RUNTIME_PROVIDER_ID;
    if (runtimeProviderId) {
      this.getProvider(runtimeProviderId);
    }
    const workspacePolicy = input.workspacePolicy ?? "isolated_dir";
    if (!WORKSPACE_POLICIES.includes(workspacePolicy)) throw new Error("工作目录策略无效。");
    const memoryMode = input.memoryMode ?? "shared_global";
    if (!MEMORY_MODES.includes(memoryMode)) throw new Error("记忆模式无效。");
    const executionSafetyMode: ExecutionSafetyMode = input.executionSafetyMode !== undefined
      ? input.executionSafetyMode
      : (existingRow?.execution_safety_mode && SAFETY_MODES.includes(existingRow.execution_safety_mode)
        ? existingRow.execution_safety_mode
        : DEFAULT_EXECUTION_SAFETY_MODE);
    if (!SAFETY_MODES.includes(executionSafetyMode)) throw new Error("安全执行档位无效。");
    const maxConcurrency = input.maxConcurrency ?? 2;
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 8) {
      throw new Error("并发上限需在 1 到 8 之间。");
    }
    const systemPrompt = assertText(input.systemPrompt ?? "", "角色指令", 32_768, true);
    const defaultCwd = assertOptionalPath(input.defaultCwd, "默认工作目录");
    const runtimeOverride = input.runtimeOverride ? JSON.stringify(normalizeJsonObject(input.runtimeOverride, "执行器覆盖参数")) : null;

    const existingAvatar = existingRow?.avatar_json
      ? parseJson<AgentAvatar>(existingRow.avatar_json, { icon: "sparkles" })
      : undefined;
    const nextAvatarMofli = input.avatar?.mofli === null
      ? undefined
      : input.avatar?.mofli !== undefined
        ? normalizeMofliConfig(input.avatar.mofli)
        : existingAvatar?.mofli ?? undefined;
    const avatarColor = typeof input.avatar?.color === "string" && /^#[0-9a-f]{6}$/i.test(input.avatar.color)
      ? input.avatar.color
      : existingAvatar?.color;
    const avatar: AgentAvatar = {
      icon: typeof input.avatar?.icon === "string" && input.avatar.icon.trim()
        ? input.avatar.icon.trim().slice(0, 32)
        : (existingAvatar?.icon || "sparkles"),
      ...(avatarColor ? { color: avatarColor } : {}),
      ...(nextAvatarMofli ? { mofli: nextAvatarMofli } : {}),
    };

    const isNewFirstAgent = !existingRow;
    const skillIds = input.skillIds !== undefined
      ? [...new Set(assertStringArray(input.skillIds, "技能列表"))]
      : existingRow
        ? parseJson<string[]>(existingRow.skill_ids_json ?? "[]", [])
        : [...FIRST_AGENT_DEFAULT_SKILL_IDS];
    const extensionIds = input.extensionIds !== undefined
      ? [...new Set(assertStringArray(input.extensionIds, "扩展白名单"))]
      : existingRow
        ? parseJson<string[]>(existingRow.extension_ids_json ?? "[]", [])
        : [...FIRST_AGENT_DEFAULT_EXTENSION_IDS];
    const existingMcpPolicy = existingRow?.mcp_policy_json
      ? normalizeMcpPolicy(parseJson<Partial<AgentMcpPolicy>>(existingRow.mcp_policy_json, {}), true)
      : undefined;
    const mcpPolicy = input.mcpPolicy !== undefined
      ? normalizeMcpPolicy(
        {
          ...(existingMcpPolicy ?? {}),
          ...input.mcpPolicy,
        },
        true,
      )
      : (existingMcpPolicy ?? normalizeMcpPolicy(undefined, true));

    const requestedSlug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
    let slug = requestedSlug;
    if (requestedSlug) {
      if (!SAFE_SLUG.test(requestedSlug)) {
        throw new Error("伙伴内部标识需由小写字母、数字、下划线或连字符组成（最多 32 字符）。");
      }
      const existingSlug = this.db.prepare(
        "SELECT id FROM agents WHERE slug = ? AND COALESCE(org_id, '') = COALESCE(?, '') AND id != ?",
      ).get(requestedSlug, finalOrgId, id);
      if (existingSlug) throw new Error(`内部标识 @${requestedSlug} 已被其他伙伴使用。`);
    } else if (existingRow?.slug && SAFE_SLUG.test(existingRow.slug)) {
      slug = existingRow.slug;
    } else {
      const takenRows = this.db.prepare(
        "SELECT slug FROM agents WHERE COALESCE(org_id, '') = COALESCE(?, '') AND id != ?",
      ).all(finalOrgId, id) as { slug: string }[];
      const taken = new Set(takenRows.map((r) => r.slug.toLowerCase()));
      slug = deriveInternalAgentSlug(name, taken);
    }

    const requestedCanonicalId = typeof input.canonicalId === "string" && input.canonicalId.trim()
      ? assertId(input.canonicalId.trim(), "主伙伴统一标识")
      : undefined;
    const canonicalId = requestedCanonicalId
      ?? (existingRow?.canonical_id && existingRow.canonical_id.trim()
        ? existingRow.canonical_id.trim()
        : `canon:${randomUUID().slice(0, 12)}`);
    const nextAvatarJson = JSON.stringify(avatar);
    const identityChanged = Boolean(
      existingRow
      && (
        existingRow.name !== name
        || (existingRow.description ?? "") !== description
        || (existingRow.avatar_json ?? "") !== nextAvatarJson
        || (existingRow.system_prompt ?? "") !== systemPrompt
      ),
    );
    const existingRevision = typeof existingRow?.identity_revision === "number" && existingRow.identity_revision > 0
      ? existingRow.identity_revision
      : 1;
    const requestedRevision = typeof input.identityRevision === "number" && Number.isSafeInteger(input.identityRevision) && input.identityRevision > 0
      ? input.identityRevision
      : undefined;
    const identityRevision = requestedRevision !== undefined
      ? Math.max(requestedRevision, identityChanged ? existingRevision + 1 : existingRevision)
      : (identityChanged ? existingRevision + 1 : existingRevision);
    const isUnboundDefault = input.isUnboundDefault !== undefined
      ? (input.isUnboundDefault ? 1 : 0)
      : existingRow
        ? (identityChanged ? 0 : (existingRow.is_unbound_default ? 1 : 0))
        : 0;

    this.db.prepare(`INSERT INTO agents
      (id, org_id, canonical_id, identity_revision, is_unbound_default, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json, system_prompt,
       default_cwd, workspace_policy, skill_ids_json, extension_ids_json, mcp_policy_json, memory_mode, execution_safety_mode,
       max_concurrency, is_builtin, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        org_id = COALESCE(excluded.org_id, agents.org_id),
        canonical_id = excluded.canonical_id,
        identity_revision = excluded.identity_revision,
        is_unbound_default = excluded.is_unbound_default,
        slug = excluded.slug, name = excluded.name, description = excluded.description,
        avatar_json = excluded.avatar_json, runtime_provider_id = excluded.runtime_provider_id,
        runtime_override_json = excluded.runtime_override_json, system_prompt = excluded.system_prompt,
        default_cwd = excluded.default_cwd, workspace_policy = excluded.workspace_policy,
        skill_ids_json = excluded.skill_ids_json, extension_ids_json = excluded.extension_ids_json,
        mcp_policy_json = excluded.mcp_policy_json,
        memory_mode = excluded.memory_mode, execution_safety_mode = excluded.execution_safety_mode,
        max_concurrency = excluded.max_concurrency,
        updated_at = excluded.updated_at`)
      .run(id, finalOrgId, canonicalId, identityRevision, isUnboundDefault, slug, name, description, nextAvatarJson, runtimeProviderId, runtimeOverride,
        systemPrompt, defaultCwd, workspacePolicy, JSON.stringify(skillIds), JSON.stringify(extensionIds),
        JSON.stringify(mcpPolicy), memoryMode, executionSafetyMode, maxConcurrency, at, at);
    const saved = this.getAgent(id);
    if (saved.orgId) {
      const org = this.findOrganization(saved.orgId);
      if (org) this.ensureAgentDirectories(org, saved);
    }
    this.syncSecretaryChannels(id, at, saved.orgId);
    if (saved.orgId && isNewFirstAgent) {
      this.ensureAgentDirectChannel(saved, at);
    }
    return saved;
  }

  /**
   * Return a zero-retention identity summary for the active workspace's primary partner,
   * used during peer handshake or mobile multi-device convergence.
   */
  getPrimaryPartnerIdentitySummary(orgId?: string): PartnerIdentitySummary | null {
    const targetOrgId = orgId?.trim() || this.getActiveOrganizationId() || undefined;
    const primary = this.findPrimaryPartner(targetOrgId);
    if (!primary) return null;

    const matterCountRow = this.db.prepare(
      `SELECT COUNT(*) AS n FROM background_tasks
       WHERE parent_task_id IS NULL
         AND COALESCE(matter_role, 'standard') = 'standard'
         AND assignee_agent_id = ?`
    ).get(primary.id) as { n?: number } | undefined;
    const matterCount = Number(matterCountRow?.n ?? 0);

    const directMsgRow = this.db.prepare(
      `SELECT COUNT(*) AS n FROM messages m
       JOIN channels c ON c.id = m.channel_id
       WHERE c.kind = 'direct' AND c.primary_agent_id = ? AND m.role = 'user'`
    ).get(primary.id) as { n?: number } | undefined;
    const directMessageCount = Number(directMsgRow?.n ?? 0);

    const identityRevision = typeof primary.identityRevision === "number" && primary.identityRevision > 0
      ? primary.identityRevision
      : 1;
    const isUnboundDefault = Boolean(primary.isUnboundDefault)
      && matterCount === 0 && directMessageCount === 0;
    const isCustomized = !isUnboundDefault
      && (identityRevision > 1 || matterCount > 0 || directMessageCount > 0);

    let canonicalId = primary.canonicalId?.trim() || "";
    if (!canonicalId) {
      canonicalId = `canon:${randomUUID().slice(0, 12)}`;
      this.db.prepare("UPDATE agents SET canonical_id = ? WHERE id = ?").run(canonicalId, primary.id);
    }
    return {
      agentId: primary.id,
      ...(primary.orgId ? { orgId: primary.orgId } : {}),
      canonicalId,
      identityRevision,
      name: primary.name,
      description: primary.description,
      avatar: primary.avatar,
      systemPrompt: primary.systemPrompt,
      isUnboundDefault,
      isCustomized,
      matterCount,
      directMessageCount,
      updatedAt: primary.updatedAt,
    };
  }

  /**
   * Align this device's primary partner identity (canonicalId, name, avatar, description,
   * systemPrompt, identityRevision) to an authoritative peer snapshot while preserving the
   * local agent row ID (so all local matters/channels/runs remain intact) and all
   * device-local settings (runtime provider, override, defaultCwd, connectors, mcpPolicy).
   */
  adoptPrimaryPartnerIdentity(
    input: {
      canonicalId: string;
      identityRevision?: number;
      name: string;
      description?: string;
      avatar?: AgentAvatar;
      systemPrompt?: string;
      orgId?: string;
      onlyIfUnbound?: boolean;
      expectedAgentId?: string;
      expectedCanonicalId?: string;
      expectedRevision?: number;
    },
    at = Date.now(),
  ): AgentProfile {
    const targetOrgId = input.orgId?.trim() || this.getActiveOrganizationId() || undefined;
    const primary = this.findPrimaryPartner(targetOrgId);
    if (!primary) {
      throw new Error("当前工作区尚未初始化主伙伴，无法执行身份对齐。");
    }
    const cleanCanonicalId = assertId(input.canonicalId.trim(), "主伙伴统一标识");
    const sameProfile = primary.canonicalId === cleanCanonicalId
      && !primary.isUnboundDefault
      && primary.name === input.name
      && primary.description === (input.description ?? primary.description)
      && primary.systemPrompt === (input.systemPrompt ?? primary.systemPrompt)
      && JSON.stringify(primary.avatar) === JSON.stringify(input.avatar ?? primary.avatar);
    if (sameProfile && (input.identityRevision ?? 1) <= (primary.identityRevision ?? 1)) return primary;
    if ((input.expectedAgentId !== undefined && primary.id !== input.expectedAgentId)
      || (input.expectedCanonicalId !== undefined && primary.canonicalId !== input.expectedCanonicalId)
      || (input.expectedRevision !== undefined && primary.identityRevision !== input.expectedRevision)) {
      throw new Error("目标设备的伙伴档案已变化，请刷新后重试。");
    }
    if (input.onlyIfUnbound && !this.getPrimaryPartnerIdentitySummary(targetOrgId)?.isUnboundDefault) {
      throw new Error("目标设备已有伙伴档案或历史，需要确认后统一。");
    }
    const nextRevision = typeof input.identityRevision === "number" && Number.isSafeInteger(input.identityRevision) && input.identityRevision > 0
      ? Math.max(input.identityRevision, (primary.identityRevision ?? 1) + 1)
      : (primary.identityRevision ?? 1) + 1;
    return this.upsertAgent(
      {
        id: primary.id,
        orgId: primary.orgId,
        canonicalId: cleanCanonicalId,
        identityRevision: nextRevision,
        isUnboundDefault: false,
        name: input.name,
        description: input.description ?? primary.description,
        avatar: input.avatar ?? primary.avatar,
        systemPrompt: input.systemPrompt !== undefined ? input.systemPrompt : primary.systemPrompt,
        runtimeProviderId: primary.runtimeProviderId,
        ...(primary.runtimeOverride ? { runtimeOverride: primary.runtimeOverride } : {}),
        ...(primary.defaultCwd ? { defaultCwd: primary.defaultCwd } : {}),
        workspacePolicy: primary.workspacePolicy,
        skillIds: primary.skillIds,
        extensionIds: primary.extensionIds,
        mcpPolicy: primary.mcpPolicy,
        memoryMode: primary.memoryMode,
        executionSafetyMode: primary.executionSafetyMode,
        maxConcurrency: primary.maxConcurrency,
      },
      at,
    );
  }

  private syncSecretaryChannels(secretaryAgentId: string, at: number, orgId?: string) {
    if (orgId) {
      this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
        WHERE org_id = ? AND (id = ? OR substr(id, 1, 12) = 'channel:sec:')`).run(secretaryAgentId, at, orgId, DEFAULT_SECRETARY_CHANNEL_ID);
    } else {
      this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
        WHERE id = ? OR substr(id, 1, 12) = 'channel:sec:'`).run(secretaryAgentId, at, DEFAULT_SECRETARY_CHANNEL_ID);
    }
  }

  findPrimaryPartner(orgId?: string): AgentProfile | undefined {
    if (orgId) {
      const first = this.db.prepare("SELECT * FROM agents WHERE org_id = ? AND archived = 0 ORDER BY created_at ASC LIMIT 1")
        .get(orgId) as AgentRow | undefined;
      return first ? agentFromRow(first) : undefined;
    }
    const fallback = this.db.prepare("SELECT * FROM agents WHERE id IN (?, ?) AND archived = 0 ORDER BY (id = ?) DESC LIMIT 1")
      .get(DEFAULT_SECRETARY_AGENT_ID, DEFAULT_AGENT_ID, DEFAULT_SECRETARY_AGENT_ID) as AgentRow | undefined;
    if (fallback) return agentFromRow(fallback);
    const first = this.db.prepare("SELECT * FROM agents WHERE archived = 0 ORDER BY created_at ASC LIMIT 1").get() as AgentRow | undefined;
    return first ? agentFromRow(first) : undefined;
  }

  getPrimaryPartner(orgId?: string): AgentProfile {
    const found = this.findPrimaryPartner(orgId);
    if (!found) throw new Error("尚未配置任何可用伙伴。");
    return found;
  }

  findSecretaryAgent(orgId?: string): AgentProfile | undefined {
    return this.findPrimaryPartner(orgId);
  }

  getSecretaryAgent(orgId?: string): AgentProfile {
    return this.getPrimaryPartner(orgId);
  }

  setSecretaryAgent(agentId: string, at = Date.now()): AgentProfile {
    const id = assertId(agentId, "伙伴标识");
    const target = this.getAgent(id);
    if (target.archived) throw new Error("已归档的伙伴不能设为当前伙伴。");
    this.syncSecretaryChannels(id, at, target.orgId);
    return this.getAgent(id);
  }

  createSecretaryTopic(title?: string, at = Date.now(), orgId?: string): Channel {
    const secretary = this.getSecretaryAgent(orgId);
    const cleanTitle = title?.trim() ? assertText(title, "对话主题", 160) : `新对话 · ${new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
    return this.createChannel({
      ...(orgId ?? secretary.orgId ? { orgId: orgId ?? secretary.orgId } : {}),
      id: `channel:sec:${randomUUID().slice(0, 12)}`,
      kind: "direct",
      title: cleanTitle,
      description: `与「${secretary.name}」的对话主题`,
      primaryAgentId: secretary.id,
      defaultCwd: secretary.defaultCwd,
    }, at);
  }

  setAgentExtensions(agentId: string, extensionIds: string[], at = Date.now()): AgentProfile {
    const id = assertId(agentId, "伙伴标识");
    this.getAgent(id);
    const clean = [...new Set(assertStringArray(extensionIds, "扩展白名单"))];
    this.db.prepare("UPDATE agents SET extension_ids_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(clean), at, id);
    return this.getAgent(id);
  }

  setAgentArchived(id: string, archived: boolean, at = Date.now()): AgentProfile {
    const agentId = assertId(id, "伙伴标识");
    const current = this.getAgent(agentId);
    if (agentId === DEFAULT_AGENT_ID && !current.orgId && archived) throw new Error("默认通用助手不能归档。");
    if (typeof archived !== "boolean") throw new Error("归档状态无效。");
    const updated = this.db.prepare("UPDATE agents SET archived = ?, updated_at = ? WHERE id = ?")
      .run(Number(archived), at, agentId);
    if (updated.changes !== 1) throw new Error("找不到这个伙伴。");
    if (archived) {
      const nextPrimary = (current.orgId
        ? this.db.prepare("SELECT id FROM agents WHERE org_id = ? AND archived = 0 ORDER BY created_at ASC LIMIT 1").get(current.orgId)
        : this.db.prepare("SELECT id FROM agents WHERE org_id IS NULL AND archived = 0 ORDER BY created_at ASC LIMIT 1").get()) as { id: string } | undefined;
      if (nextPrimary) {
        this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
          WHERE primary_agent_id = ? AND COALESCE(org_id, '') = COALESCE(?, '')`).run(nextPrimary.id, at, agentId, current.orgId ?? null);
      } else if (current.orgId) {
        this.db.prepare(`UPDATE channels SET archived = 1, updated_at = ?
          WHERE primary_agent_id = ? AND org_id = ?`).run(at, agentId, current.orgId);
      }
    }
    return this.getAgent(agentId);
  }

  private quickActionRoutingKey(orgId?: string | null): string {
    const clean = orgId?.trim();
    return clean ? `quick_action_routing:${clean}` : "quick_action_routing:default";
  }

  private readStoredQuickActionRouting(scope: string | null): QuickActionRoutingConfig {
    const key = this.quickActionRoutingKey(scope);
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    return row ? normalizeQuickActionRouting(parseJson<unknown>(row.value_json, {})) : { actionAgents: {} };
  }

  getQuickActionRouting(orgId?: string | null): QuickActionRoutingConfig {
    const scope = orgId === undefined ? this.getActiveOrganizationId() : orgId;
    const stored = this.readStoredQuickActionRouting(scope);

    const activeAgents = this.listAgents(false, scope ?? undefined);
    const activeIds = new Set(activeAgents.map((a) => a.id));
    const defaultAgentId = stored.defaultAgentId && activeIds.has(stored.defaultAgentId)
      ? stored.defaultAgentId
      : undefined;
    const actionAgents: Record<string, string> = {};
    for (const [actionId, agentId] of Object.entries(stored.actionAgents)) {
      if (activeIds.has(agentId)) actionAgents[actionId] = agentId;
    }
    return {
      ...(defaultAgentId ? { defaultAgentId } : {}),
      actionAgents,
    };
  }

  setQuickActionRouting(
    input: {
      defaultAgentId?: string | null;
      actionAgents?: Record<string, string | null>;
      resetActionOverrides?: boolean;
    },
    orgId?: string | null,
    at = Date.now(),
  ): QuickActionRoutingConfig {
    const scope = orgId === undefined ? this.getActiveOrganizationId() : orgId;
    const activeAgents = this.listAgents(false, scope ?? undefined);
    const activeIds = new Set(activeAgents.map((a) => a.id));
    const current = this.getQuickActionRouting(scope);

    let nextDefault = current.defaultAgentId;
    if (input.defaultAgentId === null || input.defaultAgentId === "") {
      nextDefault = undefined;
    } else if (typeof input.defaultAgentId === "string" && input.defaultAgentId.trim()) {
      const candidate = assertId(input.defaultAgentId, "默认承接伙伴标识");
      if (!activeIds.has(candidate)) {
        throw new Error("所选默认承接伙伴不存在或不属于当前组织。");
      }
      nextDefault = candidate;
    }

    const nextActions: Record<string, string> = input.resetActionOverrides ? {} : { ...current.actionAgents };
    if (input.actionAgents && typeof input.actionAgents === "object") {
      for (const [rawAction, rawAgent] of Object.entries(input.actionAgents)) {
        const actionId = rawAction.trim();
        if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(actionId)) continue;
        if (rawAgent === null || rawAgent === "") {
          delete nextActions[actionId];
        } else if (typeof rawAgent === "string" && rawAgent.trim()) {
          const candidate = assertId(rawAgent, "操作承接伙伴标识");
          if (!activeIds.has(candidate)) {
            throw new Error(`快捷操作「${actionId}」指定的伙伴不存在或不属于当前组织。`);
          }
          nextActions[actionId] = candidate;
        }
      }
    }

    const saved: QuickActionRoutingConfig = {
      ...(nextDefault ? { defaultAgentId: nextDefault } : {}),
      actionAgents: nextActions,
    };
    const key = this.quickActionRoutingKey(scope);
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(saved), at);
    return saved;
  }

  private findAgentOptional(id: string): AgentProfile | undefined {
    try {
      return this.getAgent(id);
    } catch {
      return undefined;
    }
  }

  findQuickActionByActionId(actionId?: string): QuickAction | undefined {
    const clean = actionId?.trim();
    if (!clean) return undefined;
    const candidates = clean.startsWith("qa:") ? [clean] : [clean, `qa:${clean}`];
    for (const candidate of candidates) {
      const row = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?")
        .get(candidate) as unknown as QuickActionRow | undefined;
      if (row) return quickActionFromRow(row);
    }
    return undefined;
  }

  resolveQuickActionAgent(
    _actionId?: string,
    opts?: { explicitAgentId?: string; orgId?: string | null },
  ): AgentProfile | undefined {
    const scope = opts?.orgId === undefined ? this.getActiveOrganizationId() : opts.orgId;
    return this.findPrimaryPartner(scope ?? undefined);
  }

  // --- Channels ---

  private attachMembers(row: ChannelRow): Channel {
    return {
      id: row.id,
      ...(row.org_id ? { orgId: row.org_id } : {}),
      ...(row.parent_task_id ? { parentTaskId: row.parent_task_id } : {}),
      kind: row.kind,
      title: row.title,
      description: row.description,
      ...(row.primary_agent_id ? { primaryAgentId: row.primary_agent_id } : {}),
      ...(row.default_cwd ? { defaultCwd: localRuntimePath(row.default_cwd) } : {}),
      guardrails: normalizeGuardrails(parseJson<Partial<ChannelGuardrails>>(row.guardrails_json, {}), { upgradeLegacyDefault: true }),
      pinned: Boolean(row.pinned),
      archived: Boolean(row.archived),
      lastActivityAt: row.last_activity_at,
      ...(row.last_reply_at !== null && row.last_reply_at !== undefined ? { lastReplyAt: row.last_reply_at } : {}),
      ...(row.last_viewed_at !== null && row.last_viewed_at !== undefined ? { lastViewedAt: row.last_viewed_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listChannels(includeArchived = false, orgId?: string, parentTaskId?: string): Channel[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (!includeArchived) conditions.push("archived = 0");
    if (parentTaskId) {
      conditions.push("parent_task_id = ?");
      params.push(assertId(parentTaskId, "关联任务标识"));
    } else {
      conditions.push("parent_task_id IS NULL");
    }
    if (orgId) {
      conditions.push("org_id = ?");
      params.push(orgId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM channels
      ${where}
      ORDER BY pinned DESC, (id = ?) DESC, last_activity_at DESC`)
      .all(...params, DEFAULT_CHANNEL_ID) as unknown as ChannelRow[];
    return rows.map((row) => this.attachMembers(row));
  }

  listSideChatChannels(includeArchived = false, orgId?: string): Channel[] {
    const conditions: string[] = ["parent_task_id IS NOT NULL"];
    const params: (string | number)[] = [];
    if (!includeArchived) conditions.push("archived = 0");
    if (orgId) {
      conditions.push("org_id = ?");
      params.push(orgId);
    }
    const rows = this.db.prepare(`SELECT * FROM channels
      WHERE ${conditions.join(" AND ")}
      ORDER BY last_activity_at DESC`)
      .all(...params) as unknown as ChannelRow[];
    return rows.map((row) => this.attachMembers(row));
  }

  findChannel(id: string): Channel | undefined {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(assertId(id, "频道标识")) as ChannelRow | undefined;
    return row ? this.attachMembers(row) : undefined;
  }

  getChannel(id: string): Channel {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(assertId(id, "频道标识")) as ChannelRow | undefined;
    if (!row) throw new Error("找不到这个频道。");
    return this.attachMembers(row);
  }

  createChannel(input: ChannelInput, at = Date.now()): Channel {
    const parentTaskId = input.parentTaskId ? assertId(input.parentTaskId, "关联任务标识") : null;
    const id = input.id
      ? assertId(input.id, "频道标识")
      : (parentTaskId ? createSideChatChannelId() : `channel:${randomUUID()}`);
    if (!CHANNEL_KINDS.includes(input.kind)) throw new Error("频道类型无效。");
    const title = assertText(input.title, "频道名称", 160);
    const description = assertText(input.description ?? "", "频道说明", 1_024, true);
    const explicitOrgId = input.orgId ? assertId(input.orgId, "组织标识") : undefined;
    const requestedPrimaryId = input.primaryAgentId ? assertId(input.primaryAgentId, "主责伙伴标识") : undefined;
    const primaryAgent = this.resolveAgent(requestedPrimaryId, explicitOrgId);
    const primaryAgentId = primaryAgent.id;
    const finalOrgId = explicitOrgId ?? primaryAgent.orgId ?? null;
    if (finalOrgId) this.getOrganization(finalOrgId);
    const defaultCwd = assertOptionalPath(input.defaultCwd, "工作目录");
    const guardrails = normalizeGuardrails(input.guardrails);

    this.db.prepare(`INSERT INTO channels
      (id, org_id, parent_task_id, kind, title, description, primary_agent_id, default_cwd, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      .run(id, finalOrgId, parentTaskId, input.kind, title, description, primaryAgentId, defaultCwd, JSON.stringify(guardrails),
        Number(Boolean(input.pinned)), at, at, at);

    return this.getChannel(id);
  }

  updateChannel(
    id: string,
    patch: Partial<Pick<ChannelInput, "title" | "description" | "primaryAgentId" | "defaultCwd" | "guardrails" | "pinned">> & { archived?: boolean },
    at = Date.now(),
  ): Channel {
    const current = this.getChannel(id);
    if (current.id === DEFAULT_CHANNEL_ID && patch.archived === true) throw new Error("默认频道不能归档。");
    const title = patch.title !== undefined ? assertText(patch.title, "频道名称", 160) : current.title;
    const description = patch.description !== undefined ? assertText(patch.description, "频道说明", 1_024, true) : current.description;
    const rawPrimaryAgentId = patch.primaryAgentId !== undefined ? assertId(patch.primaryAgentId, "主责伙伴标识") : current.primaryAgentId;
    const primaryAgentId = rawPrimaryAgentId
      ? (patch.primaryAgentId !== undefined
          ? this.resolveAgent(rawPrimaryAgentId, current.orgId).id
          : (this.findResolvedAgent(rawPrimaryAgentId, current.orgId)?.id ?? rawPrimaryAgentId))
      : undefined;
    const defaultCwd = patch.defaultCwd !== undefined ? assertOptionalPath(patch.defaultCwd, "工作目录") : (current.defaultCwd ?? null);
    const guardrails = patch.guardrails !== undefined ? normalizeGuardrails({ ...current.guardrails, ...patch.guardrails }) : current.guardrails;
    const pinned = patch.pinned !== undefined ? Boolean(patch.pinned) : current.pinned;
    const archived = patch.archived !== undefined ? Boolean(patch.archived) : current.archived;

    this.db.prepare(`UPDATE channels SET
      title = ?, description = ?, primary_agent_id = ?, default_cwd = ?, guardrails_json = ?,
      pinned = ?, archived = ?, updated_at = ? WHERE id = ?`)
      .run(title, description, primaryAgentId ?? null, defaultCwd, JSON.stringify(guardrails),
        Number(pinned), Number(archived), at, current.id);
    return this.getChannel(current.id);
  }

  setChannelMembers(_channelId: string, _members: ChannelMemberInput[], _at = Date.now()): ChannelMember[] {
    return [];
  }

  touchChannel(channelId: string, at = Date.now()) {
    this.db.prepare("UPDATE channels SET last_activity_at = MAX(last_activity_at, ?), updated_at = MAX(updated_at, ?) WHERE id = ?")
      .run(at, at, channelId);
  }

  recordChannelReply(channelId: string, at = Date.now()) {
    this.db.prepare(`UPDATE channels SET
      last_reply_at = MAX(COALESCE(last_reply_at, 0), ?),
      last_activity_at = MAX(last_activity_at, ?),
      updated_at = MAX(updated_at, ?)
      WHERE id = ?`)
      .run(at, at, at, channelId);
  }

  markChannelViewed(channelId: string, at = Date.now()): Channel | undefined {
    const id = assertId(channelId, "频道标识");
    const row = this.db.prepare("SELECT id FROM channels WHERE id = ?").get(id);
    if (!row) return undefined;
    this.db.prepare("UPDATE channels SET last_viewed_at = MAX(COALESCE(last_viewed_at, 0), ?) WHERE id = ?")
      .run(at, id);
    return this.getChannel(id);
  }

  // --- Channel Sessions (External CLI Resume Binding) ---

  getActiveSession(
    channelId: string,
    agentId: string,
    taskId?: string,
    runtimeProviderId?: string,
  ): ChannelSession | undefined {
    const cleanProviderId = runtimeProviderId?.trim() || undefined;
    const row = (cleanProviderId
      ? this.db.prepare(`SELECT * FROM channel_sessions
          WHERE channel_id = ? AND agent_id = ? AND task_id IS ? AND runtime_provider_id = ? AND status = 'active'
          ORDER BY updated_at DESC LIMIT 1`).get(channelId, agentId, taskId ?? null, cleanProviderId)
      : this.db.prepare(`SELECT * FROM channel_sessions
          WHERE channel_id = ? AND agent_id = ? AND task_id IS ? AND status = 'active'
          ORDER BY updated_at DESC LIMIT 1`).get(channelId, agentId, taskId ?? null)) as SessionRow | undefined;
    return row ? sessionFromRow(row) : undefined;
  }

  listActiveSessionsForScope(channelId: string, agentId: string, taskId?: string): ChannelSession[] {
    const rows = this.db.prepare(`SELECT * FROM channel_sessions
      WHERE channel_id = ? AND agent_id = ? AND task_id IS ? AND status = 'active'
      ORDER BY updated_at DESC`).all(channelId, agentId, taskId ?? null) as unknown as SessionRow[];
    return rows.map(sessionFromRow);
  }

  listSessions(channelId: string): ChannelSession[] {
    const rows = this.db.prepare("SELECT * FROM channel_sessions WHERE channel_id = ? ORDER BY updated_at DESC")
      .all(assertId(channelId, "频道标识")) as unknown as SessionRow[];
    return rows.map(sessionFromRow);
  }

  upsertSession(input: {
    channelId: string; agentId: string; taskId?: string;
    runtimeProviderId: string; externalSessionId: string; cwd: string;
    systemContextDigest?: string;
    contextInputTokens?: number;
    contextWindowTokens?: number;
    incrementTurns?: boolean;
  }, at = Date.now()): ChannelSession {
    const channel = this.getChannel(input.channelId);
    const agent = this.resolveAgent(input.agentId, channel.orgId);
    this.getProvider(input.runtimeProviderId);
    const externalSessionId = assertText(input.externalSessionId, "外部会话标识", 512);
    const cwd = assertText(input.cwd, "工作目录", 2_048);

    // Isolate sessions per (channel_id, agent_id, task_id, runtime_provider_id) so switching engines
    // within a Matter never overwrites another engine's external_session_id or systemContextDigest.
    const existing = this.getActiveSession(input.channelId, agent.id, input.taskId, input.runtimeProviderId);
    if (existing) {
      const sameExtSession = existing.runtimeProviderId === input.runtimeProviderId
        && existing.externalSessionId === externalSessionId;
      const nextDigest = input.systemContextDigest !== undefined
        ? input.systemContextDigest
        : (sameExtSession ? existing.systemContextDigest ?? null : null);
      const nextInputTokens = input.contextInputTokens !== undefined
        ? input.contextInputTokens
        : (sameExtSession ? existing.contextInputTokens ?? null : null);
      const nextWindowTokens = input.contextWindowTokens !== undefined
        ? input.contextWindowTokens
        : (sameExtSession ? existing.contextWindowTokens ?? null : null);
      const nextTurnCount = sameExtSession
        ? (existing.contextTurnCount ?? 0) + (input.incrementTurns ? 1 : 0)
        : (input.incrementTurns ? 1 : 0);
      this.db.prepare(`UPDATE channel_sessions
        SET runtime_provider_id = ?, external_session_id = ?, cwd = ?,
            system_context_digest = ?, context_input_tokens = ?, context_window_tokens = ?, context_turn_count = ?,
            updated_at = ?
        WHERE id = ?`).run(
        input.runtimeProviderId, externalSessionId, cwd,
        nextDigest, nextInputTokens, nextWindowTokens, nextTurnCount,
        at, existing.id,
      );
      return this.getActiveSession(input.channelId, agent.id, input.taskId, input.runtimeProviderId)!;
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO channel_sessions
      (id, channel_id, agent_id, task_id, runtime_provider_id, external_session_id, cwd, status,
       system_context_digest, context_input_tokens, context_window_tokens, context_turn_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`)
      .run(
        id, input.channelId, agent.id, input.taskId ?? null, input.runtimeProviderId, externalSessionId, cwd,
        input.systemContextDigest ?? null,
        input.contextInputTokens ?? null,
        input.contextWindowTokens ?? null,
        input.incrementTurns ? 1 : 0,
        at,
      );
    return this.getActiveSession(input.channelId, agent.id, input.taskId, input.runtimeProviderId)!;
  }

  getPersistedSystemContextDigest(runtimeProviderId: string, externalSessionId: string): string | undefined {
    const row = this.db.prepare(`SELECT system_context_digest AS digest FROM channel_sessions
      WHERE runtime_provider_id = ? AND external_session_id = ? AND status = 'active' AND system_context_digest IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1`).get(runtimeProviderId, externalSessionId) as { digest?: string | null } | undefined;
    return row?.digest ?? undefined;
  }

  recordPersistedSystemContextDigest(runtimeProviderId: string, externalSessionId: string, digest: string, at = Date.now()): void {
    if (!runtimeProviderId || !externalSessionId || !digest) return;
    this.db.prepare(`UPDATE channel_sessions
      SET system_context_digest = ?, updated_at = ?
      WHERE runtime_provider_id = ? AND external_session_id = ? AND status = 'active'`)
      .run(digest, at, runtimeProviderId, externalSessionId);
  }

  listPersistedSystemContextDigests(limit = 500): Array<{ providerId: string; sessionId: string; digest: string }> {
    const rows = this.db.prepare(`SELECT runtime_provider_id AS providerId, external_session_id AS sessionId, system_context_digest AS digest
      FROM channel_sessions
      WHERE status = 'active' AND system_context_digest IS NOT NULL AND system_context_digest != ''
      ORDER BY updated_at DESC LIMIT ?`).all(limit) as Array<{ providerId: string; sessionId: string; digest: string }>;
    return rows;
  }

  resetSessionById(sessionId: string, at = Date.now()): void {
    const sid = assertId(sessionId, "会话标识");
    const row = this.db.prepare(
      "SELECT runtime_provider_id AS providerId, external_session_id AS externalSessionId FROM channel_sessions WHERE id = ? AND status = 'active'",
    ).get(sid) as { providerId: string; externalSessionId: string } | undefined;
    this.db.prepare("UPDATE channel_sessions SET status = 'reset', updated_at = ? WHERE id = ? AND status = 'active'")
      .run(at, sid);
    if (row) {
      evictDeliveredSystemContextDigest(row.providerId, row.externalSessionId);
    }
  }

  resetChannelSessions(channelId: string, agentId?: string, at = Date.now()): { resetCount: number } {
    const cid = assertId(channelId, "频道标识");
    const aid = agentId ? assertId(agentId, "伙伴标识") : undefined;
    const rows = (aid
      ? this.db.prepare(
          "SELECT runtime_provider_id AS providerId, external_session_id AS externalSessionId FROM channel_sessions WHERE channel_id = ? AND agent_id = ? AND status = 'active'",
        ).all(cid, aid)
      : this.db.prepare(
          "SELECT runtime_provider_id AS providerId, external_session_id AS externalSessionId FROM channel_sessions WHERE channel_id = ? AND status = 'active'",
        ).all(cid)) as Array<{ providerId: string; externalSessionId: string }>;
    const result = aid
      ? this.db.prepare("UPDATE channel_sessions SET status = 'reset', updated_at = ? WHERE channel_id = ? AND agent_id = ? AND status = 'active'")
          .run(at, cid, aid)
      : this.db.prepare("UPDATE channel_sessions SET status = 'reset', updated_at = ? WHERE channel_id = ? AND status = 'active'")
          .run(at, cid);
    for (const row of rows) {
      evictDeliveredSystemContextDigest(row.providerId, row.externalSessionId);
    }
    return { resetCount: Number(result.changes) };
  }

  getLatestActiveSessionForTask(taskId: string): {
    id: string;
    channelId: string;
    agentId: string;
    runtimeProviderId: string;
    contextInputTokens: number | null;
    contextWindowTokens: number | null;
    contextTurnCount: number;
    updatedAt: number;
  } | undefined {
    const tid = assertId(taskId, "任务标识");
    return this.db.prepare(`
      SELECT
        id,
        channel_id AS channelId,
        agent_id AS agentId,
        runtime_provider_id AS runtimeProviderId,
        context_input_tokens AS contextInputTokens,
        context_window_tokens AS contextWindowTokens,
        context_turn_count AS contextTurnCount,
        updated_at AS updatedAt
      FROM channel_sessions
      WHERE task_id = ? AND status = 'active'
      ORDER BY updated_at DESC
      LIMIT 1
    `).get(tid) as {
      id: string;
      channelId: string;
      agentId: string;
      runtimeProviderId: string;
      contextInputTokens: number | null;
      contextWindowTokens: number | null;
      contextTurnCount: number;
      updatedAt: number;
    } | undefined;
  }

  resetTaskSessions(taskId: string, at = Date.now()): { resetCount: number } {
    const tid = assertId(taskId, "任务标识");
    const rows = this.db.prepare(
      "SELECT runtime_provider_id AS providerId, external_session_id AS externalSessionId FROM channel_sessions WHERE task_id = ? AND status = 'active'",
    ).all(tid) as Array<{ providerId: string; externalSessionId: string }>;
    const result = this.db.prepare(
      "UPDATE channel_sessions SET status = 'reset', updated_at = ? WHERE task_id = ? AND status = 'active'",
    ).run(at, tid);
    for (const row of rows) {
      evictDeliveredSystemContextDigest(row.providerId, row.externalSessionId);
    }
    return { resetCount: Number(result.changes) };
  }

  // --- Agent Mailbox ---

  private resolveRootTaskId(taskId?: string | null, explicitRootTaskId?: string | null): string | null {
    if (explicitRootTaskId) return explicitRootTaskId;
    if (!taskId) return null;
    const row = this.db.prepare("SELECT COALESCE(root_task_id, id) AS rootId FROM background_tasks WHERE id = ?")
      .get(taskId) as { rootId: string } | undefined;
    return row?.rootId ?? taskId;
  }

  sendMail(input: MailboxMessageInput, at = Date.now()): MailboxMessage {
    const channel = this.getChannel(input.channelId);
    if (!MAILBOX_KINDS.includes(input.kind)) throw new Error("协作消息类型无效。");
    const resolvedFromAgentId = input.fromAgentId
      ? this.resolveAgent(input.fromAgentId, channel.orgId).id
      : null;
    const resolvedToAgentId = input.toAgentId
      ? this.resolveAgent(input.toAgentId, channel.orgId).id
      : null;
    const hopCount = input.hopCount ?? 0;
    if (!Number.isSafeInteger(hopCount) || hopCount < 0) throw new Error("消息跳数无效。");
    if (hopCount > channel.guardrails.maxHops) {
      throw new Error(`协作传递次数已达上限（${channel.guardrails.maxHops}），已自动拦截以防死循环。`);
    }
    const subject = assertText(input.subject, "消息主题", 320);
    const body = assertText(input.body, "消息内容", 32_768);
    const artifactIds = assertStringArray(input.artifactIds, "产物列表", 32);
    const metadata = normalizeJsonObject(input.metadata, "消息元数据");
    const rootTaskId = this.resolveRootTaskId(input.taskId, input.rootTaskId);
    const id = randomUUID();
    this.db.prepare(`INSERT INTO agent_mailbox
      (id, channel_id, task_id, root_task_id, from_agent_id, to_agent_id, kind, subject, body, artifact_ids_json, metadata_json, hop_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, channel.id, input.taskId ?? null, rootTaskId, resolvedFromAgentId, resolvedToAgentId,
        input.kind, subject, body, JSON.stringify(artifactIds), JSON.stringify(metadata), hopCount, at);
    // Match the user-confirmed positions to actual persisted IDs, including fan-out and real-time follow-ups.
    if (rootTaskId && input.kind==="boss_instruction" && !input.fromAgentId && Array.isArray(metadata.workRelations)) {
      const bind = this.db.prepare(`UPDATE work_history_inputs SET previous_id=?,batch=?
        WHERE task_id=? AND origin=? AND artifact_id=? AND (? IS NULL OR EXISTS (
          SELECT 1 FROM work_history_inputs old WHERE old.task_id=? AND old.artifact_id=?))`);
      for (const link of metadata.workRelations) {
        const file = input.artifactIds?.[link?.index];
        if (!file || !Number.isSafeInteger(link.index)) continue;
        const previous = typeof link.previousId==="string" && link.previousId!==file ? link.previousId : null;
        const batch = typeof link.batch==="string" ? link.batch : null;
        bind.run(previous,batch,rootTaskId,"mail:"+id,file,previous,rootTaskId,previous);
      }
    }
    this.touchChannel(channel.id, at);
    const row = this.db.prepare("SELECT * FROM agent_mailbox WHERE id = ?").get(id) as MailboxRow;
    return mailFromRow(row);
  }

  // Scheduling needs the actual dispatch chain, even when it falls outside the
  // first page of the conversation. Omit command logs and handoff payloads.
  listMatterRelayMail(rootTaskId: string): MailboxMessage[] {
    const root = assertId(rootTaskId, "顶层任务标识");
    const rows = this.db.prepare(`SELECT id, channel_id, task_id, root_task_id, from_agent_id, to_agent_id,
      kind, subject, CASE WHEN kind = 'boss_instruction' AND
        COALESCE(json_extract(metadata_json, '$.triggerKind'), '') NOT IN ('async_command_completed', 'async_wakeup_triggered')
        THEN body ELSE '' END AS body, artifact_ids_json, metadata_json, read_at, hop_count, created_at
      FROM agent_mailbox WHERE (root_task_id = ? OR task_id = ?)
        AND (kind IN ('boss_instruction', 'handoff', 'review_request')
          OR (kind = 'status' AND json_extract(metadata_json, '$.systemNotice') = 'finalizing'))
      ORDER BY created_at, rowid`).all(root, root) as unknown as MailboxRow[];
    return rows.map(mailFromRow);
  }

  /** Do not page out a fresh instruction behind older status updates. */
  recentMatterInstructions(rootTaskId: string): MailboxMessage[] {
    const root = assertId(rootTaskId, "顶层任务标识");
    const rows = this.db.prepare(`SELECT * FROM agent_mailbox WHERE root_task_id = ?
      AND kind = 'boss_instruction' ORDER BY created_at DESC, rowid DESC LIMIT 40`).all(root) as unknown as MailboxRow[];
    return rows.map(mailFromRow);
  }

  listMail(filter: {
    channelId?: string;
    toAgentId?: string;
    taskId?: string;
    rootTaskId?: string;
    unreadOnly?: boolean;
    limit?: number;
    threadWindow?: { since?: number; before?: number; followupIds: readonly string[] };
  }): MailboxMessage[] {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(assertId(filter.channelId, "频道标识"));
    }
    if (filter.toAgentId) {
      conditions.push("(to_agent_id = ? OR to_agent_id IS NULL)");
      params.push(assertId(filter.toAgentId, "目标伙伴标识"));
    }
    if (filter.taskId) {
      conditions.push("task_id = ?");
      params.push(assertId(filter.taskId, "任务标识"));
    }
    if (filter.rootTaskId) {
      conditions.push("(root_task_id = ? OR task_id = ?)");
      const rid = assertId(filter.rootTaskId, "顶层任务标识");
      params.push(rid, rid);
    }
    if (filter.unreadOnly) conditions.push("read_at IS NULL");
    if (!conditions.length) throw new Error("请提供频道或任务筛选条件。");
    const window = filter.threadWindow;
    if (window) {
      const linkedFollowup = "json_extract(metadata_json, '$.followupTaskId')";
      const ids = JSON.stringify(window.followupIds);
      conditions.push(`(CASE WHEN kind = 'boss_instruction' AND ${linkedFollowup} IS NOT NULL
        THEN ${linkedFollowup} IN (SELECT value FROM json_each(?))
        ELSE task_id IN (SELECT value FROM json_each(?)) OR (
          created_at >= CASE WHEN kind = 'boss_instruction' THEN ? ELSE ? END AND created_at < ?
        ) END)`);
      params.push(ids, ids, (window.since ?? 0) - 2_000, window.since ?? 0, window.before ?? Number.MAX_SAFE_INTEGER);
      // Live steering and older instructions may have no followupTaskId. Keep every
      // instruction in the selected turns even when status updates fill the page.
      const rows = this.db.prepare(`WITH ranked AS (
        SELECT rowid AS seq, kind, ROW_NUMBER() OVER (
          ORDER BY (kind = 'boss_instruction') DESC, created_at DESC, rowid DESC
        ) AS position FROM agent_mailbox WHERE ${conditions.join(" AND ")}
      )
      SELECT * FROM agent_mailbox WHERE rowid IN (
        SELECT seq FROM ranked WHERE kind = 'boss_instruction' OR position <= ?
      ) ORDER BY created_at, rowid`).all(...params, limit) as unknown as MailboxRow[];
      return rows.map(mailFromRow);
    }
    const rows = this.db.prepare(`SELECT * FROM agent_mailbox WHERE ${conditions.join(" AND ")}
      ORDER BY created_at ASC LIMIT ?`).all(...params, limit) as unknown as MailboxRow[];
    return rows.map(mailFromRow);
  }

  findFollowupTriggerMail(rootTaskId: string, followupTaskId: string): MailboxMessage | undefined {
    const cleanRoot = rootTaskId.trim();
    const cleanFollowup = followupTaskId.trim();
    if (!cleanRoot || !cleanFollowup) return undefined;
    const row = this.db.prepare(
      `SELECT * FROM agent_mailbox
       WHERE root_task_id = ? AND kind = 'boss_instruction'
         AND json_extract(metadata_json, '$.followupTaskId') = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    ).get(cleanRoot, cleanFollowup) as MailboxRow | undefined;
    return row ? mailFromRow(row) : undefined;
  }

  markMailRead(ids: string[], at = Date.now()): { updated: number } {
    const valid = assertStringArray(ids, "消息标识列表", 100);
    if (!valid.length) return { updated: 0 };
    const result = this.db.prepare(`UPDATE agent_mailbox SET read_at = COALESCE(read_at, ?)
      WHERE id IN (SELECT value FROM json_each(?))`).run(at, JSON.stringify(valid));
    return { updated: Number(result.changes) };
  }

  // --- Task DAG Dependencies (with cycle detection) ---

  addDependency(taskId: string, dependsOnTaskId: string): { taskId: string; dependsOnTaskId: string } {
    const child = assertId(taskId, "任务标识");
    const parent = assertId(dependsOnTaskId, "前置任务标识");
    if (child === parent) throw new Error("任务不能依赖自身。");
    const exists = this.db.prepare("SELECT COUNT(*) AS n FROM background_tasks WHERE id IN (?, ?)").get(child, parent);
    if (Number(exists?.n ?? 0) !== 2) throw new Error("任务或前置任务不存在。");

    // Reject cycles: walk upward from `parent` to ensure `child` is not an ancestor.
    const visited = new Set<string>([parent]);
    const queue = [parent];
    const query = this.db.prepare("SELECT depends_on_task_id AS id FROM task_dependencies WHERE task_id = ?");
    while (queue.length) {
      const current = queue.shift()!;
      for (const row of query.all(current) as { id: string }[]) {
        if (row.id === child) throw new Error("任务依赖存在循环，无法添加。");
        if (!visited.has(row.id)) {
          visited.add(row.id);
          queue.push(row.id);
        }
      }
    }
    this.db.prepare("INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)").run(child, parent);
    return { taskId: child, dependsOnTaskId: parent };
  }

  removeDependency(taskId: string, dependsOnTaskId: string) {
    this.db.prepare("DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?")
      .run(assertId(taskId, "任务标识"), assertId(dependsOnTaskId, "前置任务标识"));
  }

  listDependencies(taskId: string): string[] {
    return (this.db.prepare("SELECT depends_on_task_id AS id FROM task_dependencies WHERE task_id = ? ORDER BY rowid")
      .all(assertId(taskId, "任务标识")) as { id: string }[]).map(({ id }) => id);
  }

  listDependenciesForTasks(taskIds: string[]): MatterEdge[] {
    if (!taskIds.length) return [];
    const rows = this.db.prepare(`SELECT depends_on_task_id AS fromTaskId, task_id AS toTaskId
      FROM task_dependencies
      WHERE task_id IN (SELECT value FROM json_each(?))
      ORDER BY rowid ASC`)
      .all(JSON.stringify(taskIds)) as { fromTaskId: string; toTaskId: string }[];
    return rows.map(({ fromTaskId, toTaskId }) => ({ fromTaskId, toTaskId }));
  }

  areDependenciesMet(taskId: string): boolean {
    const unmet = this.db.prepare(`SELECT 1 FROM task_dependencies d
      JOIN background_tasks t ON t.id = d.depends_on_task_id
      WHERE d.task_id = ? AND (
        t.status != 'completed'
        OR (
          t.reviewer_runtime_provider_id IS NOT NULL
          AND t.reviewer_runtime_provider_id != ''
          AND COALESCE(t.error, '') = ''
          AND COALESCE((
            SELECT r.verdict FROM task_reviews r
            WHERE r.task_id = t.id
            ORDER BY r.round DESC, r.created_at DESC
            LIMIT 1
          ), 'pending') != 'approved'
        )
      ) LIMIT 1`).get(assertId(taskId, "任务标识"));
    return !unmet;
  }

  // --- Task Reviews (Cross-Engine Independent Verification) ---

  createReview(input: {
    taskId: string;
    reviewerRuntimeProviderId?: string;
    reviewerModel?: string;
    reviewerLabel?: string;
    reviewRunId?: string;
  }, at = Date.now()): TaskReview {
    const taskId = assertId(input.taskId, "任务标识");
    const reviewerRuntimeProviderId = input.reviewerRuntimeProviderId?.trim()
      ? assertId(input.reviewerRuntimeProviderId, "复核引擎标识")
      : null;
    const reviewerModel = input.reviewerModel?.trim() ? boundText(input.reviewerModel.trim(), 120) : null;
    const providerName = reviewerRuntimeProviderId ? (this.findProvider(reviewerRuntimeProviderId)?.name ?? reviewerRuntimeProviderId) : "";
    const reviewerLabel = input.reviewerLabel?.trim()
      ? boundText(input.reviewerLabel.trim(), 160)
      : ([providerName, reviewerModel].filter(Boolean).join(" · ") || "跨引擎复核");
    const task = this.db.prepare("SELECT review_round AS reviewRound, max_review_rounds AS maxReviewRounds FROM background_tasks WHERE id = ?")
      .get(taskId) as { reviewRound: number; maxReviewRounds: number } | undefined;
    if (!task) throw new Error("找不到这项任务。");
    const round = Number(task.reviewRound ?? 0) + 1;
    const id = randomUUID();
    this.db.prepare(`INSERT INTO task_reviews
      (id, task_id, round, reviewer_runtime_provider_id, reviewer_model, reviewer_label, review_run_id, verdict, summary, issues_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', '[]', ?)`)
      .run(id, taskId, round, reviewerRuntimeProviderId, reviewerModel, reviewerLabel, input.reviewRunId ?? null, at);
    this.db.prepare("UPDATE background_tasks SET review_round = ?, updated_at = ? WHERE id = ?").run(round, at, taskId);
    const row = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(id) as ReviewRow;
    return reviewFromRow(row);
  }

  decideReview(
    reviewId: string,
    verdict: Exclude<ReviewVerdict, "pending">,
    summary: string,
    issues: string[] = [],
    at = Date.now(),
  ): TaskReview {
    if (!DECIDED_REVIEW_VERDICTS.includes(verdict)) throw new Error("审校裁决无效。");
    const existing = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(assertId(reviewId, "审校标识")) as ReviewRow | undefined;
    if (!existing) throw new Error("找不到这条审校记录。");
    const task = this.db.prepare("SELECT max_review_rounds AS maxReviewRounds FROM background_tasks WHERE id = ?")
      .get(existing.task_id) as { maxReviewRounds: number } | undefined;
    const effectiveVerdict: ReviewVerdict = verdict === "changes_requested" && task && existing.round >= task.maxReviewRounds
      ? "escalated" : verdict;
    const cleanSummary = boundText(assertText(summary, "审校总结", 8_192, true), 8_192);
    const cleanIssues = assertStringArray(issues, "修改意见列表", 32);
    this.db.prepare("UPDATE task_reviews SET verdict = ?, summary = ?, issues_json = ?, decided_at = ? WHERE id = ?")
      .run(effectiveVerdict, cleanSummary, JSON.stringify(cleanIssues), at, existing.id);
    const row = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(existing.id) as ReviewRow;
    return reviewFromRow(row);
  }

  setReviewAcknowledgedAction(reviewId: string, action: "revise" | "accept"): TaskReview {
    const id = assertId(reviewId, "审校标识");
    const existing = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(id) as ReviewRow | undefined;
    if (!existing) throw new Error("找不到这条审校记录。");
    this.db.prepare("UPDATE task_reviews SET acknowledged_action = ? WHERE id = ?").run(action, id);
    const row = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(id) as ReviewRow;
    return reviewFromRow(row);
  }

  hasPendingProjectDisambiguation(rootTaskId: string): boolean {
    if (!rootTaskId) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM approval_requests
      WHERE root_task_id = ?
        AND status = 'pending'
        AND json_extract(detail_json, '$.projectAssignDisambiguation') IN (1, 'true')
      LIMIT 1`).get(rootTaskId));
  }

  listReviews(taskId: string): TaskReview[] {
    const rows = this.db.prepare("SELECT * FROM task_reviews WHERE task_id = ? ORDER BY round ASC")
      .all(assertId(taskId, "任务标识")) as unknown as ReviewRow[];
    return rows.map(reviewFromRow);
  }

  listReviewsForTasks(taskIds: string[]): TaskReview[] {
    if (!taskIds.length) return [];
    const rows = this.db.prepare(`SELECT * FROM task_reviews
      WHERE task_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at ASC, round ASC`)
      .all(JSON.stringify(taskIds)) as unknown as ReviewRow[];
    return rows.map(reviewFromRow);
  }

  // --- Approval Queue & Structured Decision Cards ---

  createApproval(input: ApprovalRequestInput, at = Date.now()): ApprovalRequest {
    const channel = this.getChannel(input.channelId);
    const resolvedAgent = this.resolveAgent(input.agentId, channel.orgId);
    if (!APPROVAL_ACTIONS.includes(input.actionKind)) throw new Error("审批动作类型无效。");
    const runId = input.runId ? assertId(input.runId, "运行标识") : null;
    const title = assertText(input.title, "审批标题", 320);
    const isBrowserFileUpload = Boolean(
      input.detail && typeof input.detail === "object" && !Array.isArray(input.detail)
      && (input.detail as Record<string, unknown>).requestType === "browser_file_upload",
    );
    const detail = normalizeJsonObject(input.detail, "审批详情", isBrowserFileUpload ? 98_304 : 32_768);
    const maxSummaryBytes = detail.requestType === "browser_file_upload" ? 16_384 : 4_096;
    const summary = input.summary
      ? boundText(assertText(input.summary, "决策摘要", maxSummaryBytes, true), maxSummaryBytes)
      : "";
    const attempted = Array.isArray(input.attempted)
      ? input.attempted.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => boundText(x.trim(), 480)).slice(0, 12)
      : [];
    const options = normalizeDecisionOptions(input.options);
    const rootTaskId = this.resolveRootTaskId(input.taskId, input.rootTaskId);
    const enrichedDetail: Record<string, unknown> = { ...detail };
    if (!rootTaskId && isSideChatChannelRef(channel)) {
      const sideChatParentTaskId = channel.parentTaskId
        || (typeof enrichedDetail.sideChatParentTaskId === "string" && enrichedDetail.sideChatParentTaskId.trim()
          ? enrichedDetail.sideChatParentTaskId.trim()
          : undefined);
      if (sideChatParentTaskId) {
        if (typeof enrichedDetail.sideChatParentTaskId !== "string" || !enrichedDetail.sideChatParentTaskId.trim()) {
          enrichedDetail.sideChatParentTaskId = sideChatParentTaskId;
        }
        if (typeof enrichedDetail.projectId !== "string" || !enrichedDetail.projectId.trim()) {
          const parentRow = this.db.prepare("SELECT project_id AS projectId FROM background_tasks WHERE id = ?")
            .get(sideChatParentTaskId) as { projectId: string | null } | undefined;
          if (parentRow?.projectId) {
            enrichedDetail.projectId = parentRow.projectId;
          }
        }
      }
      if (channel.title && (typeof enrichedDetail.sideChatChannelTitle !== "string" || !enrichedDetail.sideChatChannelTitle.trim())) {
        enrichedDetail.sideChatChannelTitle = channel.title;
      }
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO approval_requests
      (id, channel_id, task_id, root_task_id, run_id, agent_id, action_kind, title, summary, attempted_json, options_json, detail_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .run(id, input.channelId, input.taskId ?? null, rootTaskId, runId, resolvedAgent.id, input.actionKind,
        title, summary, JSON.stringify(attempted), JSON.stringify(options), JSON.stringify(enrichedDetail), at);
    const row = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(id) as ApprovalRow;
    return approvalFromRow(row);
  }

  getApproval(id: string): ApprovalRequest | null {
    const approvalId = id.trim();
    if (!approvalId) return null;
    const row = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(approvalId) as ApprovalRow | undefined;
    return row ? approvalFromRow(row) : null;
  }

  updatePendingApprovalDetail(
    id: string,
    detailPatch: Record<string, unknown>,
  ): ApprovalRequest | null {
    const approvalId = id.trim();
    if (!approvalId) return null;
    const existing = this.getApproval(approvalId);
    if (!existing || existing.status !== "pending") return null;
    const mergedRaw = {
      ...existing.detail,
      ...detailPatch,
    };
    const merged = normalizeJsonObject(
      mergedRaw,
      "审批详情",
      mergedRaw.requestType === "browser_file_upload" ? 98_304 : 32_768,
    );
    const updated = this.db.prepare(
      "UPDATE approval_requests SET detail_json = ? WHERE id = ? AND status = 'pending'",
    ).run(JSON.stringify(merged), approvalId);
    if (updated.changes !== 1) return null;
    return this.getApproval(approvalId);
  }

  resolveApproval(
    id: string,
    status: Exclude<ApprovalStatus, "pending">,
    note?: string,
    at = Date.now(),
    chosenOptionId?: string,
  ): ApprovalRequest {
    if (!RESOLVED_APPROVAL_STATUSES.includes(status)) throw new Error("审批状态无效。");
    const approvalId = assertId(id, "审批标识");
    const cleanNote = note ? assertText(note, "审批备注", 1_024) : null;
    const cleanChoice = chosenOptionId && chosenOptionId.trim() ? chosenOptionId.trim().slice(0, 64) : null;
    const updated = this.db.prepare(`UPDATE approval_requests
      SET status = ?, decision_note = ?, chosen_option_id = COALESCE(?, chosen_option_id), resolved_at = ?
      WHERE id = ? AND status = 'pending'`)
      .run(status, cleanNote, cleanChoice, at, approvalId);
    if (updated.changes !== 1) throw new Error("这条审批不存在或已处理。");
    const row = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(approvalId) as ApprovalRow;
    return approvalFromRow(row);
  }

  listApprovals(filter: { orgId?: string; channelId?: string; rootTaskId?: string; status?: ApprovalStatus; limit?: number } = {}): ApprovalRequest[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.orgId) {
      conditions.push("(channel_id IN (SELECT id FROM channels WHERE org_id = ?) OR agent_id IN (SELECT id FROM agents WHERE org_id = ?))");
      params.push(filter.orgId, filter.orgId);
    }
    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(assertId(filter.channelId, "频道标识"));
    }
    if (filter.rootTaskId) {
      conditions.push("(root_task_id = ? OR task_id = ?)");
      const rid = assertId(filter.rootTaskId, "顶层任务标识");
      params.push(rid, rid);
    }
    if (filter.status) {
      if (!APPROVAL_STATUSES.includes(filter.status)) throw new Error("审批状态无效。");
      conditions.push("status = ?");
      params.push(filter.status);
    }
    params.push(Math.max(1, Math.min(100, filter.limit ?? 50)));
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM approval_requests ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as ApprovalRow[];
    return rows.map(approvalFromRow);
  }

  // --- Launcher Pinned Tools & Quick Actions ---

  getLauncherPins(): string[] {
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'launcher_pins'")
      .get() as { value_json: string } | undefined;
    if (!row) return [];
    const parsed = parseJson<unknown>(row.value_json, []);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0).slice(0, 12);
  }

  setLauncherPins(ids: string[], at = Date.now()): string[] {
    const clean = [...new Set(ids
      .filter((id): id is string => typeof id === "string")
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && id.length <= 128))].slice(0, 12);
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES ('launcher_pins', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(JSON.stringify(clean), at);
    return clean;
  }

  listQuickActions(filter: { surface?: "launcher" | "context"; projectId?: string | null } = {}): QuickAction[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.surface === "launcher") {
      clauses.push("show_in_launcher = 1");
    } else if (filter.surface === "context") {
      clauses.push("show_in_context = 1");
    }
    if (filter.projectId === null) {
      clauses.push("project_id IS NULL");
    } else if (typeof filter.projectId === "string" && filter.projectId.trim()) {
      clauses.push("project_id = ?");
      params.push(filter.projectId.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM quick_actions ${where} ORDER BY pinned DESC, sort_order ASC, created_at ASC`)
      .all(...params) as unknown as QuickActionRow[];
    return rows.map(quickActionFromRow);
  }

  // Updating an instruction must not round-trip the entire editor model. In
  // particular, preserve hidden bindings, run mode, capabilities and unknown
  // synced fields as-is. The caller commits its local undo entry in the same
  // AgentStore transaction.
  replaceInstruction(
    target: { kind: "partner" | "shortcut"; id: string; orgId: string; projectId?: string; updatedAt: number },
    body: string, at: number,
  ): void {
    const result = target.kind === "partner"
      ? this.db.prepare(`UPDATE agents SET system_prompt=?, updated_at=?
          WHERE id=? AND org_id=? AND archived=0 AND updated_at=?`)
        .run(assertText(body, "角色指令", 32_768, true), at, target.id, target.orgId, target.updatedAt)
      : this.db.prepare(`UPDATE quick_actions SET prompt_template=?, updated_at=?
          WHERE id=? AND project_id IS ? AND kind='agent_prompt' AND updated_at=?`)
        .run(assertText(body, "提示词模板", 16_000), at, target.id, target.projectId ?? null, target.updatedAt);
    if (result.changes !== 1) throw new Error("内容已变更，请刷新后重新确认。");
  }

  upsertQuickAction(input: QuickActionInput, at = Date.now()): QuickAction {
    const id = input.id ? assertId(input.id, "快捷动作标识") : `qa:${randomUUID().slice(0, 8)}`;
    const existing = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?")
      .get(id) as unknown as QuickActionRow | undefined;
    const title = boundText(typeof input.title === "string" ? input.title.trim() : "", 240);
    if (!title) throw new Error("快捷动作名称不能为空。");
    const description = boundText(typeof input.description === "string" ? input.description.trim() : "", 720);
    if (!QUICK_ACTION_KINDS.includes(input.kind)) throw new Error("快捷动作类型无效。");
    const channelId = input.channelId ? assertId(input.channelId, "目标频道标识") : undefined;
    const promptTemplate = input.promptTemplate !== undefined
      ? boundText(input.promptTemplate.trim(), 16_000) || undefined
      : undefined;
    const extensionId = typeof input.extensionId === "string" && input.extensionId.trim()
      ? boundText(input.extensionId.trim(), 128)
      : undefined;
    const transform = input.transform !== undefined
      ? (QUICK_ACTION_TRANSFORMS.includes(input.transform) ? input.transform : (() => { throw new Error("转换类型无效。"); })())
      : undefined;
    if (input.kind === "agent_prompt" && !promptTemplate) {
      throw new Error("AI 快捷动作需要填写提示词模板。");
    }
    if (input.kind === "extension" && !extensionId) {
      throw new Error("扩展快捷动作需要指定目标小工具。");
    }
    if (input.kind === "transform_copy" && !transform) {
      throw new Error("本地转换动作需要指定转换方式。");
    }
    const acceptsInput = input.acceptsInput
      ?? (existing?.accepts_input as QuickActionAcceptsInput | undefined)
      ?? (input.kind === "transform_copy" ? "text" : "any");
    if (!QUICK_ACTION_ACCEPTS.includes(acceptsInput)) throw new Error("输入类型设置无效。");
    const acceptExtensions = acceptsInput === "file"
      ? (input.acceptExtensions !== undefined
        ? normalizeQuickActionExtensions(input.acceptExtensions)
        : normalizeQuickActionExtensions(parseJson<unknown>(existing?.accept_extensions_json ?? "[]", [])))
      : [];
    const matchApps = input.matchApps !== undefined
      ? normalizeMatchRulesList(input.matchApps, 80, 24)
      : normalizeMatchRulesList(parseJson<unknown>(existing?.match_apps_json ?? "[]", []), 80, 24);
    const matchUrlPatterns = input.matchUrlPatterns !== undefined
      ? normalizeMatchRulesList(input.matchUrlPatterns, 200, 24)
      : normalizeMatchRulesList(parseJson<unknown>(existing?.match_url_patterns_json ?? "[]", []), 200, 24);
    const autoSend = input.autoSend ?? existing?.auto_send !== 0;
    const openInWindow = input.openInWindow ?? (existing ? existing.open_in_window !== 0 : false);
    const showInLauncher = input.showInLauncher ?? (existing ? existing.show_in_launcher !== 0 : true);
    const showInContext = input.showInContext ?? (existing ? existing.show_in_context !== 0 : true);
    const pinned = input.pinned ?? (existing ? existing.pinned !== 0 : true);
    const sortOrder = typeof input.sortOrder === "number" && Number.isFinite(input.sortOrder)
      ? Math.max(0, Math.min(10_000, Math.round(input.sortOrder)))
      : (existing?.sort_order ?? 100);
    const isBuiltin = existing ? existing.is_builtin : 0;
    let projectId: string | null = existing?.project_id ?? null;
    if (isBuiltin !== 0) {
      projectId = null;
    } else if (input.projectId !== undefined) {
      if (input.projectId === null || (typeof input.projectId === "string" && !input.projectId.trim())) {
        projectId = null;
      } else {
        const cleanPid = assertId(input.projectId, "所属项目标识");
        if (!this.findProject(cleanPid)) {
          throw new Error(`找不到所属项目：${cleanPid}`);
        }
        projectId = cleanPid;
      }
    }
    const rawSlug = typeof input.slashSlug === "string"
      ? input.slashSlug.trim().replace(/^\/+/, "").toLowerCase().replace(/[^\w\u4e00-\u9fff-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 48)
      : (existing?.slash_slug ?? "");
    const slashSlug = rawSlug || null;
    const defaultMode: QuickActionRunMode = input.defaultMode === "task"
      ? "task"
      : (input.defaultMode === "chat" ? "chat" : (existing?.default_mode === "task" ? "task" : "chat"));

    this.db.prepare(`INSERT INTO quick_actions
      (id, project_id, title, description, kind, slash_slug, default_mode, channel_id, prompt_template, auto_send,
       extension_id, open_in_window, transform, show_in_launcher, show_in_context,
       accepts_input, accept_extensions_json, match_apps_json, match_url_patterns_json, pinned, sort_order, is_builtin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        title = excluded.title, description = excluded.description, kind = excluded.kind,
        slash_slug = excluded.slash_slug, default_mode = excluded.default_mode,
        channel_id = excluded.channel_id,
        prompt_template = excluded.prompt_template, auto_send = excluded.auto_send,
        extension_id = excluded.extension_id, open_in_window = excluded.open_in_window,
        transform = excluded.transform, show_in_launcher = excluded.show_in_launcher,
        show_in_context = excluded.show_in_context, accepts_input = excluded.accepts_input,
        accept_extensions_json = excluded.accept_extensions_json,
        match_apps_json = excluded.match_apps_json,
        match_url_patterns_json = excluded.match_url_patterns_json,
        pinned = excluded.pinned, sort_order = excluded.sort_order, updated_at = excluded.updated_at`)
      .run(
        id, projectId, title, description, input.kind, slashSlug, defaultMode, channelId ?? null,
        promptTemplate ?? null, autoSend ? 1 : 0, extensionId ?? null, openInWindow ? 1 : 0,
        transform ?? null, showInLauncher ? 1 : 0, showInContext ? 1 : 0,
        acceptsInput, JSON.stringify(acceptExtensions), JSON.stringify(matchApps), JSON.stringify(matchUrlPatterns),
        pinned ? 1 : 0, sortOrder, isBuiltin, existing?.created_at ?? at, at,
      );
    const row = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?").get(id) as unknown as QuickActionRow;
    return quickActionFromRow(row);
  }

  setQuickActionProject(id: string, projectId: string | null, at = Date.now()): QuickAction {
    const cleanId = assertId(id, "快捷动作标识");
    const existing = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?")
      .get(cleanId) as unknown as QuickActionRow | undefined;
    if (!existing) throw new Error(`找不到快捷指令：${cleanId}`);
    if (existing.is_builtin !== 0 && projectId) {
      throw new Error("内置快捷指令始终为全局通用，不支持移入项目。");
    }
    let nextProjectId: string | null = null;
    if (projectId !== null && projectId.trim()) {
      const cleanPid = assertId(projectId, "所属项目标识");
      if (!this.findProject(cleanPid)) {
        throw new Error(`找不到所属项目：${cleanPid}`);
      }
      nextProjectId = cleanPid;
    }
    this.db.prepare("UPDATE quick_actions SET project_id = ?, updated_at = ? WHERE id = ?")
      .run(nextProjectId, at, cleanId);
    const row = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?").get(cleanId) as unknown as QuickActionRow;
    return quickActionFromRow(row);
  }

  deleteQuickAction(id: string): { deleted: boolean } {
    const cleanId = assertId(id, "快捷动作标识");
    const result = this.db.prepare("DELETE FROM quick_actions WHERE id = ?").run(cleanId);
    return { deleted: Number(result.changes) > 0 };
  }

  // --- Activity Feed ---

  listActivityFeed(limit = 40, orgId?: string): ActivityFeedItem[] {
    const cap = Math.max(1, Math.min(100, limit));
    const items: ActivityFeedItem[] = [];
    const tasks = (orgId
      ? this.db.prepare(`SELECT id, title, status, assignee_agent_id, channel_id, updated_at, error
          FROM background_tasks WHERE org_id = ? ORDER BY updated_at DESC LIMIT ?`).all(orgId, cap)
      : this.db.prepare(`SELECT id, title, status, assignee_agent_id, channel_id, updated_at, error
          FROM background_tasks ORDER BY updated_at DESC LIMIT ?`).all(cap)) as {
      id: string; title: string; status: string; assignee_agent_id: string | null;
      channel_id: string | null; updated_at: number; error: string | null;
    }[];
    for (const t of tasks) {
      items.push({
        id: `task:${t.id}`,
        kind: "task",
        title: t.title,
        ...(t.error ? { detail: t.error } : {}),
        status: t.status,
        ...(t.assignee_agent_id ? { agentId: t.assignee_agent_id } : {}),
        ...(t.channel_id ? { channelId: t.channel_id } : {}),
        taskId: t.id,
        createdAt: t.updated_at,
      });
    }
    const approvals = (orgId
      ? this.db.prepare(`SELECT id, title, status, agent_id, channel_id, task_id, created_at
          FROM approval_requests
          WHERE channel_id IN (SELECT id FROM channels WHERE org_id = ?) OR agent_id IN (SELECT id FROM agents WHERE org_id = ?)
          ORDER BY created_at DESC LIMIT ?`).all(orgId, orgId, cap)
      : this.db.prepare(`SELECT id, title, status, agent_id, channel_id, task_id, created_at
          FROM approval_requests ORDER BY created_at DESC LIMIT ?`).all(cap)) as {
      id: string; title: string; status: string; agent_id: string; channel_id: string; task_id: string | null; created_at: number;
    }[];
    for (const ap of approvals) {
      items.push({
        id: `approval:${ap.id}`,
        kind: "approval",
        title: ap.title,
        status: ap.status,
        agentId: ap.agent_id,
        channelId: ap.channel_id,
        ...(ap.task_id ? { taskId: ap.task_id } : {}),
        createdAt: ap.created_at,
      });
    }
    const reviews = (orgId
      ? this.db.prepare(`SELECT r.id, r.task_id, r.verdict, r.summary, r.reviewer_runtime_provider_id, r.reviewer_label, r.created_at, t.title AS task_title
          FROM task_reviews r LEFT JOIN background_tasks t ON t.id = r.task_id
          WHERE t.org_id = ?
          ORDER BY r.created_at DESC LIMIT ?`).all(orgId, cap)
      : this.db.prepare(`SELECT r.id, r.task_id, r.verdict, r.summary, r.reviewer_runtime_provider_id, r.reviewer_label, r.created_at, t.title AS task_title
          FROM task_reviews r LEFT JOIN background_tasks t ON t.id = r.task_id
          ORDER BY r.created_at DESC LIMIT ?`).all(cap)) as {
      id: string; task_id: string; verdict: string; summary: string; reviewer_runtime_provider_id: string | null; reviewer_label: string | null; created_at: number; task_title: string | null;
    }[];
    for (const rv of reviews) {
      items.push({
        id: `review:${rv.id}`,
        kind: "review",
        title: rv.task_title ? `审校「${rv.task_title}」` : "任务审校",
        ...(rv.summary ? { detail: rv.summary } : {}),
        status: rv.verdict,
        ...(rv.reviewer_runtime_provider_id ? { agentId: rv.reviewer_runtime_provider_id } : {}),
        taskId: rv.task_id,
        createdAt: rv.created_at,
      });
    }
    const mail = (orgId
      ? this.db.prepare(`SELECT m.id, m.subject, m.kind, m.from_agent_id, m.channel_id, m.task_id, m.created_at
          FROM agent_mailbox m JOIN channels c ON c.id = m.channel_id
          WHERE c.org_id = ?
          ORDER BY m.created_at DESC LIMIT ?`).all(orgId, cap)
      : this.db.prepare(`SELECT id, subject, kind, from_agent_id, channel_id, task_id, created_at
          FROM agent_mailbox ORDER BY created_at DESC LIMIT ?`).all(cap)) as {
      id: string; subject: string; kind: string; from_agent_id: string | null; channel_id: string; task_id: string | null; created_at: number;
    }[];
    for (const m of mail) {
      items.push({
        id: `mail:${m.id}`,
        kind: "mail",
        title: m.subject,
        status: m.kind,
        ...(m.from_agent_id ? { agentId: m.from_agent_id } : {}),
        channelId: m.channel_id,
        ...(m.task_id ? { taskId: m.task_id } : {}),
        createdAt: m.created_at,
      });
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return items.slice(0, cap);
  }

  /* --------------------------------------------------------------------------
     Dual-Use Tool Registry (`tool_registry`) — Human + Agent Shared Tools
     -------------------------------------------------------------------------- */

  listTools(filter: {
    sourceKind?: ToolSourceKind;
    enabledOnly?: boolean;
    showInLauncherOnly?: boolean;
    query?: string;
  } = {}): ToolRegistryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.sourceKind) {
      clauses.push("source_kind = ?");
      params.push(filter.sourceKind);
    }
    if (filter.enabledOnly) {
      clauses.push("enabled = 1");
    }
    if (filter.showInLauncherOnly) {
      clauses.push("show_in_launcher = 1");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT id, slug, title, description, source_kind, version, scope_mode, project_id, author_agent_id, source_ref, package_dir,
              has_custom_view, keywords_json, triggers_json, default_window_size_json,
              input_schema_json, output_schema_json, permissions_json, context_rules_json,
              show_in_launcher, enabled, human_run_count, agent_run_count, last_error, created_at, updated_at
       FROM tool_registry ${where}
       ORDER BY (source_kind = 'builtin') DESC, created_at ASC, title COLLATE NOCASE ASC, id ASC`,
    ).all(...params) as unknown as ToolRegistryRow[];
    const items = rows.map(toolRegistryFromRow).sort((a, b) => {
      const aBuiltin = a.sourceKind === "builtin" ? 0 : 1;
      const bBuiltin = b.sourceKind === "builtin" ? 0 : 1;
      if (aBuiltin !== bBuiltin) return aBuiltin - bBuiltin;
      if (aBuiltin === 0) {
        const aIdx = BUILTIN_TOOL_ORDER.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const bIdx = BUILTIN_TOOL_ORDER.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        if (aIdx !== bIdx) return aIdx - bIdx;
        return a.title.localeCompare(b.title, "zh-CN") || a.id.localeCompare(b.id);
      }
      return (a.createdAt - b.createdAt)
        || a.title.localeCompare(b.title, "zh-CN")
        || a.id.localeCompare(b.id);
    });
    const q = filter.query?.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      `${item.title} ${item.slug} ${item.description} ${item.id} ${(item.keywords ?? []).join(" ")} ${(item.triggers ?? []).join(" ")}`.toLowerCase().includes(q),
    );
  }

  findTool(idOrSlug: string): ToolRegistryRecord | undefined {
    const key = idOrSlug.trim();
    if (!key) return undefined;
    const row = this.db.prepare(
      `SELECT id, slug, title, description, source_kind, version, scope_mode, project_id, author_agent_id, source_ref, package_dir,
              has_custom_view, keywords_json, triggers_json, default_window_size_json,
              input_schema_json, output_schema_json, permissions_json, context_rules_json,
              show_in_launcher, enabled, human_run_count, agent_run_count, last_error, created_at, updated_at
       FROM tool_registry WHERE id = ? OR slug = ? LIMIT 1`,
    ).get(key, key.toLowerCase()) as ToolRegistryRow | undefined;
    return row ? toolRegistryFromRow(row) : undefined;
  }

  getTool(idOrSlug: string): ToolRegistryRecord {
    const found = this.findTool(idOrSlug);
    if (!found) throw new Error(`找不到小工具：${idOrSlug}`);
    return found;
  }

  upsertTool(input: ToolRegistryInput, at = Date.now()): ToolRegistryRecord {
    const slug = String(input.slug ?? "").trim().toLowerCase();
    if (!slug || slug.length > 100 || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(slug)) {
      throw new Error("工具短名（slug）仅支持小写字母、数字、点、下划线和连字符。");
    }
    const title = String(input.title ?? "").trim();
    if (!title || title.length > 120) {
      throw new Error("工具标题不能为空且不能超过 120 字符。");
    }
    const sourceKind = input.sourceKind;
    if (!["builtin", "agent_authored", "community_package", "community_mcp"].includes(sourceKind)) {
      throw new Error("工具来源类型无效。");
    }
    const existing = (input.id ? this.findTool(input.id) : undefined) ?? this.findTool(slug);
    const id = existing?.id ?? (input.id?.trim() || (sourceKind === "builtin" ? slug : `tool:${slug}`));
    const description = boundText(String(input.description ?? existing?.description ?? "").trim(), 500);
    const version = boundText(String(input.version ?? existing?.version ?? "1.0.0").trim() || "1.0.0", 32);
    // Keep legacy columns for older clients. A tool is installed once, keyed by slug.
    const scopeMode = "global";
    const projectId = null;
    const authorAgentId = input.authorAgentId ?? existing?.authorAgentId ?? null;
    const sourceRef = input.sourceRef ?? existing?.sourceRef ?? null;
    const packageDir = input.packageDir ?? existing?.packageDir ?? null;
    const hasCustomView = (input.hasCustomView ?? existing?.hasCustomView ?? false) ? 1 : 0;
    const keywords = input.keywords !== undefined
      ? [...new Set(input.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map((k) => boundText(k.trim(), 40)))].slice(0, 16)
      : (existing?.keywords ?? undefined);
    const triggers = input.triggers !== undefined
      ? [...new Set(input.triggers.filter((t): t is MicroToolTriggerIntent => typeof t === "string" && (MICRO_TOOL_TRIGGER_INTENTS as readonly string[]).includes(t.trim().toLowerCase())).map((t) => t.trim().toLowerCase() as MicroToolTriggerIntent))].slice(0, 10)
      : (existing?.triggers ?? undefined);
    const defaultWindowSize = input.defaultWindowSize !== undefined
      ? input.defaultWindowSize
      : existing?.defaultWindowSize;
    const keywordsJson = keywords && keywords.length > 0 ? JSON.stringify(keywords) : null;
    const triggersJson = triggers && triggers.length > 0 ? JSON.stringify(triggers) : null;
    const defaultWindowSizeJson = defaultWindowSize ? JSON.stringify(defaultWindowSize) : null;
    // Store the package declaration as a private JSON Schema annotation, never a model argument.
    // Full package imports clear a removed declaration. UI-only edits retain the current one.
    const materialInput = Object.hasOwn(input, "materialInput") ? parseMaterialInput(input.materialInput) : existing?.materialInput;
    const recommendation = Object.hasOwn(input, "recommendation") ? parseToolRecommendation(input.recommendation) : existing?.recommendation;
    const inputSchemaJson = JSON.stringify({
      ...(input.inputSchema ?? existing?.inputSchema ?? {}),
      "x-keyline-material-input": materialInput,
      "x-keyline-recommendation": recommendation,
    });
    const outputSchemaJson = JSON.stringify(input.outputSchema ?? existing?.outputSchema ?? {});
    const permissions = Array.isArray(input.permissions)
      ? [...new Set(input.permissions.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim()))]
      : (existing?.permissions ?? []);
    const contextRules = input.contextRules !== undefined
      ? normalizeContextRules(input.contextRules)
      : existing?.contextRules;
    const showInLauncher = (input.showInLauncher ?? existing?.showInLauncher ?? true) ? 1 : 0;
    const enabled = (input.enabled ?? existing?.enabled ?? true) ? 1 : 0;

    if (existing) {
      this.db.prepare(`
        UPDATE tool_registry
        SET slug = ?, title = ?, description = ?, source_kind = ?, version = ?, scope_mode = ?, project_id = ?,
            author_agent_id = ?, source_ref = ?, package_dir = ?, has_custom_view = ?,
            keywords_json = ?, triggers_json = ?, default_window_size_json = ?,
            input_schema_json = ?, output_schema_json = ?, permissions_json = ?,
            context_rules_json = ?, show_in_launcher = ?, enabled = ?, updated_at = ?
        WHERE id = ?
      `).run(
        slug, title, description, sourceKind, version, scopeMode, projectId,
        authorAgentId, sourceRef, packageDir, hasCustomView,
        keywordsJson, triggersJson, defaultWindowSizeJson,
        inputSchemaJson, outputSchemaJson, JSON.stringify(permissions),
        contextRules ? JSON.stringify(contextRules) : null, showInLauncher, enabled, at,
        id,
      );
    } else {
      this.db.prepare(`
        INSERT INTO tool_registry (
          id, slug, title, description, source_kind, version, scope_mode, project_id, author_agent_id, source_ref, package_dir,
          has_custom_view, keywords_json, triggers_json, default_window_size_json,
          input_schema_json, output_schema_json, permissions_json, context_rules_json,
          show_in_launcher, enabled, human_run_count, agent_run_count, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)
      `).run(
        id, slug, title, description, sourceKind, version, scopeMode, projectId, authorAgentId, sourceRef, packageDir,
        hasCustomView, keywordsJson, triggersJson, defaultWindowSizeJson,
        inputSchemaJson, outputSchemaJson, JSON.stringify(permissions),
        contextRules ? JSON.stringify(contextRules) : null, showInLauncher, enabled, at, at,
      );
    }
    return this.getTool(id);
  }

  setToolEnabled(id: string, enabled: boolean, at = Date.now()): ToolRegistryRecord {
    const existing = this.getTool(id);
    this.db.prepare("UPDATE tool_registry SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, at, existing.id);
    return this.getTool(existing.id);
  }

  setToolLauncherVisibility(id: string, showInLauncher: boolean, at = Date.now()): ToolRegistryRecord {
    const existing = this.getTool(id);
    this.db.prepare("UPDATE tool_registry SET show_in_launcher = ?, updated_at = ? WHERE id = ?")
      .run(showInLauncher ? 1 : 0, at, existing.id);
    return this.getTool(existing.id);
  }

  recordToolRun(
    idOrSlug: string,
    actor: "human" | "agent",
    error?: string | null,
    at = Date.now(),
  ): ToolRegistryRecord | undefined {
    const existing = this.findTool(idOrSlug);
    if (!existing) return undefined;
    const col = actor === "human" ? "human_run_count" : "agent_run_count";
    const boundedError = error ? boundText(String(error), 400) : null;
    this.db.prepare(`UPDATE tool_registry SET ${col} = ${col} + 1, last_error = ?, updated_at = ? WHERE id = ?`)
      .run(boundedError, at, existing.id);
    return this.getTool(existing.id);
  }

  deleteTool(id: string): { deleted: boolean } {
    const existing = this.findTool(id);
    if (!existing) return { deleted: false };
    if (existing.sourceKind === "builtin") {
      throw new Error("内置扩展不能在工具注册表中删除，请使用启停开关。");
    }
    this.db.prepare("DELETE FROM tool_registry WHERE id = ?").run(existing.id);
    return { deleted: true };
  }

  syncBuiltinTools(items: BuiltinToolSyncItem[], at = Date.now(), pruneMissing = items.length > 0): ToolRegistryRecord[] {
    const seen = new Set<string>();
    for (const item of items) {
      const id = String(item.id ?? "").trim();
      const title = String(item.title ?? "").trim();
      if (!id || !title || id === "keyline.clipboard-history") continue;
      seen.add(id);
      const existing = this.findTool(id);
      this.upsertTool({
        id,
        slug: id.toLowerCase(),
        title,
        description: item.description ?? existing?.description ?? "",
        sourceKind: "builtin",
        version: existing?.version ?? "1.0.0",
        hasCustomView: item.hasCustomView ?? existing?.hasCustomView ?? true,
        ...(item.keywords ? { keywords: item.keywords } : {}),
        ...(item.triggers ? { triggers: item.triggers } : {}),
        ...(item.defaultWindowSize ? { defaultWindowSize: item.defaultWindowSize } : {}),
        inputSchema: item.inputSchema ?? existing?.inputSchema ?? {},
        permissions: item.permissions ?? existing?.permissions ?? [],
        showInLauncher: existing?.showInLauncher ?? true,
        enabled: existing ? existing.enabled : (item.enabled ?? true),
      }, at);
    }
    if (pruneMissing) {
      const currentBuiltins = this.listTools({ sourceKind: "builtin" });
      for (const tool of currentBuiltins) {
        if (!seen.has(tool.id)) {
          this.db.prepare("DELETE FROM tool_registry WHERE id = ? AND source_kind = 'builtin'").run(tool.id);
        }
      }
    }
    return this.listTools();
  }

  /* --------------------------------------------------------------------------
     Inline Chat A2UI Tool Embeds (`tool_embeds`)
     -------------------------------------------------------------------------- */

  saveToolEmbed(
    input: {
      id?: string;
      toolId: string;
      title?: string;
      subtitle?: string;
      input: Record<string, unknown>;
      fallbackMarkdown?: string;
    },
    at = Date.now(),
  ): ToolEmbedRecord {
    const id = (input.id?.trim() || `te_${randomUUID().replace(/-/g, "").slice(0, 14)}`).slice(0, 120);
    const toolId = String(input.toolId ?? "").trim().slice(0, 160);
    if (!toolId) throw new Error("缺少工具标识（toolId）。");
    const title = input.title?.trim() ? input.title.trim().slice(0, 160) : undefined;
    const subtitle = input.subtitle?.trim() ? input.subtitle.trim().slice(0, 240) : undefined;
    const fallbackMarkdown = input.fallbackMarkdown?.trim()
      ? input.fallbackMarkdown.trim().slice(0, 16_000)
      : undefined;
    const inputObj = input.input && typeof input.input === "object" && !Array.isArray(input.input)
      ? input.input
      : {};
    const inputJson = JSON.stringify(inputObj);
    if (Buffer.byteLength(inputJson, "utf8") > 512 * 1024) {
      throw new Error("工具小窗输入数据超过 512 KiB 上限，请缩减内容或改用本地文件产物。");
    }

    this.db.prepare(`
      INSERT INTO tool_embeds (id, tool_id, title, subtitle, project_id, input_json, fallback_markdown, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tool_id = excluded.tool_id,
        title = excluded.title,
        subtitle = excluded.subtitle,
        project_id = excluded.project_id,
        input_json = excluded.input_json,
        fallback_markdown = excluded.fallback_markdown,
        created_at = excluded.created_at
    `).run(
      id,
      toolId,
      title ?? null,
      subtitle ?? null,
      null,
      inputJson,
      fallbackMarkdown ?? null,
      at,
    );

    // Keep table bounded to the latest 2,000 embeds so long-lived workspaces stay compact.
    const countRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM tool_embeds").get() as { cnt: number } | undefined;
    if (countRow && countRow.cnt > 2_000) {
      const overflow = countRow.cnt - 2_000;
      this.db.prepare(`
        DELETE FROM tool_embeds WHERE id IN (
          SELECT id FROM tool_embeds ORDER BY created_at ASC LIMIT ?
        )
      `).run(overflow);
    }

    return {
      id,
      toolId,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      input: inputObj,
      ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
      createdAt: at,
    };
  }

  getToolEmbed(id: string): ToolEmbedRecord | undefined {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return undefined;
    const row = this.db.prepare(`
      SELECT id, tool_id, title, subtitle, input_json, fallback_markdown, created_at
      FROM tool_embeds
      WHERE id = ?
    `).get(cleanId) as {
      id: string;
      tool_id: string;
      title: string | null;
      subtitle: string | null;
      input_json: string;
      fallback_markdown: string | null;
      created_at: number;
    } | undefined;
    if (!row) return undefined;
    let parsedInput: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.input_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedInput = parsed as Record<string, unknown>;
      }
    } catch {
      parsedInput = {};
    }
    return {
      id: row.id,
      toolId: row.tool_id,
      ...(row.title ? { title: row.title } : {}),
      ...(row.subtitle ? { subtitle: row.subtitle } : {}),
      input: parsedInput,
      ...(row.fallback_markdown ? { fallbackMarkdown: row.fallback_markdown } : {}),
      createdAt: row.created_at,
    };
  }

  /* --------------------------------------------------------------------------
     Versioned Matter & Channel Documents (`matter_documents` & revisions)
     -------------------------------------------------------------------------- */

  listDocuments(filter: {
    orgId?: string;
    channelId?: string;
    rootTaskId?: string;
    kind?: MatterDocumentKind;
    status?: MatterDocumentStatus;
    limit?: number;
    metadataOnly?: boolean;
  } = {}): MatterDocument[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.orgId) {
      clauses.push("org_id = ?");
      params.push(filter.orgId);
    }
    if (filter.channelId && filter.rootTaskId) {
      clauses.push("(channel_id = ? OR root_task_id = ?)");
      params.push(filter.channelId, filter.rootTaskId);
    } else if (filter.channelId) {
      clauses.push("channel_id = ?");
      params.push(filter.channelId);
    } else if (filter.rootTaskId) {
      clauses.push("root_task_id = ?");
      params.push(filter.rootTaskId);
    }
    if (filter.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(filter.limit ?? 80, 200));
    const rows = this.db.prepare(
      `SELECT id, org_id, channel_id, root_task_id, doc_key, title, kind, format,
              ${filter.metadataOnly ? "'' AS content" : "content"}, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents ${where}
       ORDER BY updated_at DESC LIMIT ?`,
    ).all(...params, cap) as unknown as MatterDocumentRow[];
    return rows.map((row) => ({ ...matterDocumentFromRow(row), ...(filter.metadataOnly ? { contentDeferred: true } : {}) }));
  }

  findDocument(id: string): MatterDocument | undefined {
    const row = this.db.prepare(
      `SELECT id, org_id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents WHERE id = ?`,
    ).get(id.trim()) as MatterDocumentRow | undefined;
    return row ? matterDocumentFromRow(row) : undefined;
  }

  getDocument(id: string): MatterDocument {
    const found = this.findDocument(id);
    if (!found) throw new Error(`找不到文档：${id}`);
    return found;
  }

  findDocumentByScopeKey(
    scope: { channelId?: string; rootTaskId?: string },
    docKey: string,
  ): MatterDocument | undefined {
    const scopeKey = scope.rootTaskId?.trim()
      ? `matter:${scope.rootTaskId.trim()}`
      : `channel:${scope.channelId?.trim() || DEFAULT_SECRETARY_CHANNEL_ID}`;
    const normalizedKey = docKey.trim().toLowerCase();
    const row = this.db.prepare(
      `SELECT id, org_id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents WHERE scope_key = ? AND doc_key = ?`,
    ).get(scopeKey, normalizedKey) as MatterDocumentRow | undefined;
    return row ? matterDocumentFromRow(row) : undefined;
  }

  private mirrorDocumentToOrgDir(doc: MatterDocument) {
    if (!doc.orgId) return;
    const org = this.findOrganization(doc.orgId);
    if (!org) return;
    const orgWorkspaceDir = this.ensureOrgWorkspaceDir(org);
    if (!orgWorkspaceDir) return;
    const ext = doc.format === "json" ? ".json" : doc.format === "text" ? ".txt" : ".md";
    const baseKey = doc.docKey.replace(/[^a-z0-9._-]/gi, "-").slice(0, 64) || "document";
    const hasExt = /\.[a-z0-9]{1,8}$/i.test(baseKey);
    const idShort = doc.id.replace(/^doc:/, "").slice(0, 8);
    const filename = hasExt ? `${idShort}-${baseKey}` : `${idShort}-${baseKey}${ext}`;
    try {
      writeFileSync(join(orgWorkspaceDir, "shared", "docs", filename), doc.content, { encoding: "utf8", mode: 0o600 });
    } catch { /* non-fatal mirror write */ }
  }

  upsertDocument(input: MatterDocumentInput, at = Date.now()): MatterDocument {
    const docKey = String(input.docKey ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 80);
    if (!docKey) throw new Error("文档标识（docKey）不能为空。");
    const title = boundText(String(input.title ?? docKey).trim() || docKey, 160);
    const kind: MatterDocumentKind = (["review", "spec", "doc"] as const).includes(input.kind as MatterDocumentKind)
      ? input.kind as MatterDocumentKind
      : (docKey.includes("review") ? "review"
        : docKey.includes("spec") ? "spec" : "doc");
    const format: MatterDocumentFormat = (["markdown", "text", "json"] as const).includes(input.format as MatterDocumentFormat)
      ? input.format as MatterDocumentFormat : "markdown";
    const content = boundText(String(input.content ?? ""), 256 * 1024);
    const authorType: "user" | "agent" | "system" = input.authorType === "user" || input.authorType === "system"
      ? input.authorType : "agent";
    const authorAgentId = input.authorAgentId?.trim() || null;
    const channelId = input.channelId?.trim() || null;
    const rootTaskId = input.rootTaskId?.trim() || null;
    const sourceRunId = input.sourceRunId?.trim() || null;
    const scopeKey = rootTaskId
      ? `matter:${rootTaskId}`
      : `channel:${channelId || DEFAULT_SECRETARY_CHANNEL_ID}`;
    let resolvedOrgId: string | null = input.orgId ? assertId(input.orgId, "组织标识") : null;
    if (!resolvedOrgId && channelId) {
      const ch = this.db.prepare("SELECT org_id FROM channels WHERE id = ?").get(channelId) as { org_id: string | null } | undefined;
      if (ch?.org_id) resolvedOrgId = ch.org_id;
    }
    if (!resolvedOrgId && rootTaskId) {
      const t = this.db.prepare("SELECT org_id FROM background_tasks WHERE id = ?").get(rootTaskId) as { org_id: string | null } | undefined;
      if (t?.org_id) resolvedOrgId = t.org_id;
    }
    if (!resolvedOrgId && authorAgentId) {
      const a = this.db.prepare("SELECT org_id FROM agents WHERE id = ?").get(authorAgentId) as { org_id: string | null } | undefined;
      if (a?.org_id) resolvedOrgId = a.org_id;
    }

    const existing = (input.id ? this.findDocument(input.id) : undefined)
      ?? this.findDocumentByScopeKey({ channelId: channelId ?? undefined, rootTaskId: rootTaskId ?? undefined }, docKey);

    if (existing) {
      if (typeof input.baseRevision === "number" && input.baseRevision !== existing.currentRevision) {
        throw new Error(`文档「${existing.title}」已更新至 v${existing.currentRevision}（期望 v${input.baseRevision}），请重新读取后再保存。`);
      }
      const nextStatus: MatterDocumentStatus = normalizeDocumentStatusForKind(kind, input.status ?? existing.status);
      const contentChanged = content !== existing.content;
      const nextRevision = contentChanged ? existing.currentRevision + 1 : existing.currentRevision;
      this.db.prepare(`
        UPDATE matter_documents
        SET org_id = COALESCE(?, org_id),
            title = ?, kind = ?, format = ?, content = ?, status = ?,
            author_type = ?, author_agent_id = COALESCE(?, author_agent_id),
            source_run_id = COALESCE(?, source_run_id),
            current_revision = ?, updated_at = ?
        WHERE id = ?
      `).run(
        resolvedOrgId, title, kind, format, content, nextStatus,
        authorType, authorAgentId, sourceRunId,
        nextRevision, at, existing.id,
      );
      if (contentChanged) {
        this.db.prepare(`
          INSERT INTO matter_document_revisions
            (id, document_id, revision, content, summary, author_type, author_agent_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          `docrev:${randomUUID()}`,
          existing.id,
          nextRevision,
          content,
          boundText(String(input.summary ?? `更新至 v${nextRevision}`).trim(), 240),
          authorType,
          authorAgentId,
          at,
        );
      }
      const updated = this.getDocument(existing.id);
      this.mirrorDocumentToOrgDir(updated);
      return updated;
    }

    const id = input.id?.trim() || `doc:${randomUUID()}`;
    const initialStatus: MatterDocumentStatus = normalizeDocumentStatusForKind(
      kind,
      input.status ?? "draft",
    );
    this.db.prepare(`
      INSERT INTO matter_documents (
        id, org_id, scope_key, channel_id, root_task_id, doc_key, title, kind, format, content,
        status, author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      id, resolvedOrgId, scopeKey, channelId, rootTaskId, docKey, title, kind, format, content,
      initialStatus, authorType, authorAgentId, sourceRunId, at, at,
    );
    this.db.prepare(`
      INSERT INTO matter_document_revisions
        (id, document_id, revision, content, summary, author_type, author_agent_id, created_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?)
    `).run(
      `docrev:${randomUUID()}`,
      id,
      content,
      boundText(String(input.summary ?? "初始版本").trim(), 240),
      authorType,
      authorAgentId,
      at,
    );
    const created = this.getDocument(id);
    this.mirrorDocumentToOrgDir(created);
    return created;
  }

  listDocumentRevisions(documentId: string, limit = 30): MatterDocumentRevision[] {
    const cap = Math.max(1, Math.min(limit, 100));
    const rows = this.db.prepare(
      `SELECT id, document_id, revision, content, summary, author_type, author_agent_id, created_at
       FROM matter_document_revisions
       WHERE document_id = ?
       ORDER BY revision DESC LIMIT ?`,
    ).all(documentId.trim(), cap) as unknown as MatterDocumentRevisionRow[];
    return rows.map((row) => ({
      id: row.id,
      documentId: row.document_id,
      revision: Number(row.revision),
      content: row.content,
      summary: row.summary,
      authorType: row.author_type,
      ...(row.author_agent_id ? { authorAgentId: row.author_agent_id } : {}),
      createdAt: row.created_at,
    }));
  }

  setDocumentStatus(
    documentId: string,
    status: MatterDocumentStatus,
    at = Date.now(),
  ): MatterDocument {
    if (!["draft", "proposed", "approved", "changes_requested", "archived"].includes(status)) {
      throw new Error("文档状态无效。");
    }
    const existing = this.getDocument(documentId);
    const normalized = normalizeDocumentStatusForKind(existing.kind, status);
    this.db.prepare("UPDATE matter_documents SET status = ?, updated_at = ? WHERE id = ?")
      .run(normalized, at, existing.id);
    return this.getDocument(existing.id);
  }

  deleteDocument(documentId: string): { deleted: boolean } {
    const existing = this.findDocument(documentId);
    if (!existing) return { deleted: false };
    this.db.prepare("DELETE FROM matter_documents WHERE id = ?").run(existing.id);
    return { deleted: true };
  }

  dismissInboxItem(itemId: string, at = Date.now()): { dismissed: boolean } {
    const clean = itemId.trim();
    if (!clean || clean.length > 160) throw new Error("收件箱条目标识无效。");
    this.db.prepare("INSERT OR REPLACE INTO inbox_dismissals (item_id, dismissed_at) VALUES (?, ?)")
      .run(clean, at);
    return { dismissed: true };
  }

  listDismissedInboxIds(): Set<string> {
    const rows = this.db.prepare("SELECT item_id FROM inbox_dismissals").all() as unknown as { item_id: string }[];
    return new Set(rows.map((r) => r.item_id));
  }

  /* --------------------------------------------------------------------------
     Shared External MCP Server Catalog (`mcp_servers`)
     -------------------------------------------------------------------------- */

  listMcpServers(enabledOnly = false): McpServerRecord[] {
    const sql = enabledOnly
      ? "SELECT * FROM mcp_servers WHERE enabled = 1 ORDER BY name ASC, id ASC"
      : "SELECT * FROM mcp_servers ORDER BY name ASC, id ASC";
    const rows = this.db.prepare(sql).all() as unknown as McpServerRow[];
    return rows.map(mcpServerFromRow);
  }

  findMcpServer(id: string): McpServerRecord | undefined {
    const row = this.db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as McpServerRow | undefined;
    return row ? mcpServerFromRow(row) : undefined;
  }

  getMcpServer(id: string): McpServerRecord {
    const found = this.findMcpServer(id);
    if (!found) throw new Error("未找到指定的外部 MCP 服务。");
    return found;
  }

  upsertMcpServer(input: McpServerInput, at = Date.now()): McpServerRecord {
    const name = assertText(input.name, "MCP 服务名称", 80);
    const rawId = typeof input.id === "string" && input.id.trim()
      ? input.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
      : name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    const id = (rawId && rawId !== "keyline" && SAFE_MCP_SERVER_ID.test(rawId))
      ? rawId
      : `mcp-${randomUUID().slice(0, 8)}`;
    const transport: McpServerTransport = input.transport === "streamable_http" || input.transport === "sse"
      ? input.transport
      : "stdio";
    let command: string | null = null;
    let args: string[] = [];
    let url: string | null = null;
    if (transport === "stdio") {
      command = assertText(input.command, "MCP 启动命令", 512);
      args = Array.isArray(input.args)
        ? input.args.filter((v): v is string => typeof v === "string" && v.length <= 1_024 && !/[\u0000-\u001F\u007F]/.test(v)).slice(0, 32)
        : [];
    } else {
      const cleanUrl = assertText(input.url, "MCP 服务地址", 2_048);
      if (!/^https?:\/\/\S+$/i.test(cleanUrl)) throw new Error("MCP 服务地址必须以 http:// 或 https:// 开头。");
      url = cleanUrl;
    }
    const env = normalizeStringRecord(input.env, "MCP 环境变量") ?? {};
    const headers = normalizeStringRecord(input.headers, "MCP 请求头") ?? {};
    const envKeys = Object.keys(env);
    const enabled = typeof input.enabled === "boolean" ? Number(input.enabled) : 1;
    const requireApproval = typeof input.requireApprovalOnWrite === "boolean" ? Number(input.requireApprovalOnWrite) : 1;

    this.db.prepare(`INSERT INTO mcp_servers
      (id, name, transport, command, args_json, url, env_json, headers_json, env_keys_json, require_approval_on_write, enabled, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'configured', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        transport = excluded.transport,
        command = excluded.command,
        args_json = excluded.args_json,
        url = excluded.url,
        env_json = excluded.env_json,
        headers_json = excluded.headers_json,
        env_keys_json = excluded.env_keys_json,
        require_approval_on_write = excluded.require_approval_on_write,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at`)
      .run(
        id, name, transport, command, JSON.stringify(args), url,
        JSON.stringify(env), JSON.stringify(headers), JSON.stringify(envKeys),
        requireApproval, enabled, at, at,
      );
    return this.getMcpServer(id);
  }

  deleteMcpServer(id: string): { deleted: boolean } {
    const existing = this.findMcpServer(id);
    if (!existing) return { deleted: false };
    this.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(existing.id);
    // Clean up references from agents' mcp_policy_json.serverIds
    const agents = this.listAgents(true);
    for (const agent of agents) {
      if (agent.mcpPolicy.serverIds?.includes(existing.id)) {
        const nextPolicy: AgentMcpPolicy = {
          ...agent.mcpPolicy,
          serverIds: agent.mcpPolicy.serverIds.filter((sid) => sid !== existing.id),
        };
        this.db.prepare("UPDATE agents SET mcp_policy_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(normalizeMcpPolicy(nextPolicy, true)), Date.now(), agent.id);
      }
    }
    return { deleted: true };
  }

  /**
   * Resolve all active external MCP servers for the workspace partner:
   * all globally enabled servers in `mcp_servers` (plus any enabled inline `mcpPolicy.servers`).
   */
  resolveAgentMcpServers(agent: Pick<AgentProfile, "mcpPolicy">): AgentMcpServerConfig[] {
    const seen = new Set<string>();
    const out: AgentMcpServerConfig[] = [];
    for (const rec of this.listMcpServers(true)) {
      if (!rec.enabled || seen.has(rec.id)) continue;
      seen.add(rec.id);
      if (rec.transport === "stdio" && rec.command) {
        out.push({
          id: rec.id,
          name: rec.name,
          transport: "stdio",
          command: rec.command,
          ...(rec.args.length > 0 ? { args: rec.args } : {}),
          ...(rec.env && Object.keys(rec.env).length > 0 ? { env: rec.env } : {}),
          enabled: true,
        });
      } else if ((rec.transport === "streamable_http" || rec.transport === "sse") && rec.url) {
        out.push({
          id: rec.id,
          name: rec.name,
          transport: "http",
          url: rec.url,
          ...(rec.headers && Object.keys(rec.headers).length > 0 ? { headers: rec.headers } : {}),
          enabled: true,
        });
      }
    }
    for (const inline of agent.mcpPolicy?.servers ?? []) {
      if (inline.enabled === false || !inline.id || seen.has(inline.id)) continue;
      seen.add(inline.id);
      out.push(inline);
    }
    return out;
  }

  /* --------------------------------------------------------------------------
     Usage Ledger & Monthly Budget Governance
     -------------------------------------------------------------------------- */

  recordUsageLedger(input: Partial<Omit<UsageLedgerRecord, "id" | "createdAt">>, at = Date.now(), attemptId?: string): void {
    const id = attemptId ?? randomUUID();
    const cacheCount = (value?: number) => value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const inputTokens = Math.max(0, Math.round(Number(input.inputTokens ?? 0) || 0));
    const outputTokens = Math.max(0, Math.round(Number(input.outputTokens ?? 0) || 0));
    const estimatedCostUsd = Math.max(0, Number(input.estimatedCostUsd ?? 0) || 0);
    const durationMs = Math.max(0, Math.round(Number(input.durationMs ?? 0) || 0));
    this.db.prepare(`INSERT INTO usage_ledger
      (id, run_id, root_task_id, agent_id, tool_id, provider_id, input_tokens, output_tokens,
       estimated_cost_usd, duration_ms, created_at, cached_input_tokens, cache_write_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(
        id,
        input.runId ?? null,
        input.rootTaskId ?? null,
        input.agentId ?? null,
        input.toolId ?? null,
        input.providerId ?? null,
        inputTokens,
        outputTokens,
        estimatedCostUsd,
        durationMs,
        at,
        cacheCount(input.cachedInputTokens),
        cacheCount(input.cacheWriteTokens),
      );
  }

  listMonthlySpendByAgent(now = Date.now()): Record<string, {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    runCount: number;
  }> {
    const d = new Date(now);
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const rows = this.db.prepare(`SELECT u.agent_id AS agentId,
      COALESCE(SUM(${LEDGER_EFFECTIVE_INPUT_SQL}), 0) AS inputTokens,
      COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
      COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd,
      COUNT(*) AS runCount
      FROM usage_ledger u
      LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
      WHERE u.agent_id IS NOT NULL AND u.created_at >= ?
      GROUP BY u.agent_id`).all(monthStart) as {
      agentId: string; inputTokens: number; outputTokens: number; estimatedCostUsd: number; runCount: number;
    }[];
    const out: Record<string, { inputTokens: number; outputTokens: number; estimatedCostUsd: number; runCount: number }> = {};
    for (const row of rows) {
      out[row.agentId] = {
        inputTokens: Number(row.inputTokens ?? 0),
        outputTokens: Number(row.outputTokens ?? 0),
        estimatedCostUsd: Number(row.estimatedCostUsd ?? 0),
        runCount: Number(row.runCount ?? 0),
      };
    }
    return out;
  }

  listUsageSummaryByProvider(now = Date.now()): Record<string, {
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
  }> {
    const d = new Date(now);
    const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const rows = this.db.prepare(`SELECT
      u.provider_id AS providerId,
      SUM(CASE WHEN u.created_at >= ? THEN 1 ELSE 0 END) AS todayRuns,
      COALESCE(SUM(CASE WHEN u.created_at >= ? THEN ${LEDGER_EFFECTIVE_INPUT_SQL} ELSE 0 END), 0) AS todayInputTokens,
      COALESCE(SUM(CASE WHEN u.created_at >= ? THEN u.output_tokens ELSE 0 END), 0) AS todayOutputTokens,
      COALESCE(SUM(CASE WHEN u.created_at >= ? THEN u.estimated_cost_usd ELSE 0 END), 0) AS todayEstimatedCostUsd,
      SUM(CASE WHEN u.created_at >= ? THEN 1 ELSE 0 END) AS monthRuns,
      COALESCE(SUM(CASE WHEN u.created_at >= ? THEN ${LEDGER_EFFECTIVE_INPUT_SQL} ELSE 0 END), 0) AS monthInputTokens,
      COALESCE(SUM(CASE WHEN u.created_at >= ? THEN u.output_tokens ELSE 0 END), 0) AS monthOutputTokens,
      COALESCE(SUM(CASE WHEN u.created_at >= ? THEN u.estimated_cost_usd ELSE 0 END), 0) AS monthEstimatedCostUsd,
      MAX(u.created_at) AS lastUsedAt
      FROM usage_ledger u
      LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
      WHERE u.provider_id IS NOT NULL AND TRIM(u.provider_id) != ''
      GROUP BY u.provider_id`).all(
      todayStart,
      todayStart,
      todayStart,
      todayStart,
      monthStart,
      monthStart,
      monthStart,
      monthStart,
    ) as {
      providerId: string;
      todayRuns: number;
      todayInputTokens: number;
      todayOutputTokens: number;
      todayEstimatedCostUsd: number;
      monthRuns: number;
      monthInputTokens: number;
      monthOutputTokens: number;
      monthEstimatedCostUsd: number;
      lastUsedAt: number | null;
    }[];
    const out: Record<string, {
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
    }> = {};
    for (const row of rows) {
      out[row.providerId] = {
        providerId: row.providerId,
        todayRuns: Number(row.todayRuns ?? 0),
        todayInputTokens: Number(row.todayInputTokens ?? 0),
        todayOutputTokens: Number(row.todayOutputTokens ?? 0),
        todayEstimatedCostUsd: Number(row.todayEstimatedCostUsd ?? 0),
        monthRuns: Number(row.monthRuns ?? 0),
        monthInputTokens: Number(row.monthInputTokens ?? 0),
        monthOutputTokens: Number(row.monthOutputTokens ?? 0),
        monthEstimatedCostUsd: Number(row.monthEstimatedCostUsd ?? 0),
        ...(typeof row.lastUsedAt === "number" && row.lastUsedAt > 0 ? { lastUsedAt: row.lastUsedAt } : {}),
      };
    }
    return out;
  }

  getUsageAnalytics(days = 30, now = Date.now(), options?: { sinceMs?: number; todayOnly?: boolean }): {
    days: number;
    since: number;
    totals: {
      runs: number;
      inputTokens: number;
      cachedInputTokens?: number;
      cacheReadInputTokens?: number;
      cacheReadReportedRuns?: number;
      cacheWriteTokens?: number;
      cacheWriteReportedRuns?: number;
      outputTokens: number;
      estimatedCostUsd: number;
      totalDurationMs: number;
      zeroTokenToolRuns: number;
    };
    byDay: {
      date: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    }[];
    byHour: {
      hour: string;
      label: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    }[];
    byProvider: {
      providerId: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
      totalDurationMs: number;
    }[];
    byAgent: {
      agentId: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
      totalDurationMs: number;
    }[];
    byProject: {
      projectId: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    }[];
  } {
    const clampedDays = Math.max(1, Math.min(365, Math.round(days) || 30));
    const explicitSince = typeof options?.sinceMs === "number" && Number.isFinite(options.sinceMs)
      ? Math.max(0, Math.min(now, Math.floor(options.sinceMs)))
      : undefined;
    const since = explicitSince ?? (now - clampedDays * 24 * 60 * 60 * 1000);

    const totalRow = this.db.prepare(`SELECT
      COUNT(*) AS runs,
      COALESCE(SUM(${LEDGER_EFFECTIVE_INPUT_SQL}), 0) AS inputTokens,
      SUM(u.cached_input_tokens) AS cachedInputTokens,
      SUM(CASE WHEN u.cached_input_tokens IS NOT NULL THEN ${LEDGER_EFFECTIVE_INPUT_SQL} ELSE 0 END) AS cacheReadInputTokens,
      COUNT(u.cached_input_tokens) AS cacheReadReportedRuns,
      SUM(u.cache_write_tokens) AS cacheWriteTokens,
      COUNT(u.cache_write_tokens) AS cacheWriteReportedRuns,
      COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
      COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd,
      COALESCE(SUM(u.duration_ms), 0) AS totalDurationMs
      FROM usage_ledger u
      LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
      WHERE u.created_at >= ? AND u.created_at <= ?`).get(since, now) as {
      runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number; totalDurationMs: number;
      cachedInputTokens: number | null; cacheReadInputTokens: number | null; cacheReadReportedRuns: number;
      cacheWriteTokens: number | null; cacheWriteReportedRuns: number;
    } | undefined;

    let zeroTokenToolRuns = 0;
    try {
      const toolRow = this.db.prepare(`SELECT COALESCE(SUM(run_count), 0) AS cnt FROM tool_registry`)
        .get() as { cnt: number } | undefined;
      zeroTokenToolRuns = Number(toolRow?.cnt ?? 0);
    } catch {
      zeroTokenToolRuns = 0;
    }

    const dayRows = this.db.prepare(`SELECT
      strftime('%Y-%m-%d', u.created_at / 1000, 'unixepoch', 'localtime') AS date,
      COUNT(*) AS runs,
      COALESCE(SUM(${LEDGER_EFFECTIVE_INPUT_SQL}), 0) AS inputTokens,
      COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
      COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd
      FROM usage_ledger u
      LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
      WHERE u.created_at >= ? AND u.created_at <= ?
      GROUP BY date
      ORDER BY date ASC`).all(since, now) as {
      date: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number;
    }[];

    const byHour: {
      hour: string;
      label: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    }[] = [];
    if (clampedDays === 1) {
      const HOUR_MS = 60 * 60 * 1000;
      const hourRows = this.db.prepare(`SELECT
        CAST(u.created_at / 3600000 AS INTEGER) * 3600000 AS bucketMs,
        COUNT(*) AS runs,
        COALESCE(SUM(${LEDGER_EFFECTIVE_INPUT_SQL}), 0) AS inputTokens,
        COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
        COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd
        FROM usage_ledger u
        LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
        WHERE u.created_at >= ? AND u.created_at <= ?
        GROUP BY bucketMs
        ORDER BY bucketMs ASC`).all(since, now) as {
        bucketMs: number; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number;
      }[];
      const byBucketMs = new Map(hourRows.map((r) => [Number(r.bucketMs), r]));
      const endBucketMs = Math.floor(now / HOUR_MS) * HOUR_MS;
      const startBucketMs = options?.todayOnly
        ? Math.floor(since / HOUR_MS) * HOUR_MS
        : endBucketMs - 23 * HOUR_MS;
      const pad2 = (v: number) => String(v).padStart(2, "0");
      for (let bucketMs = startBucketMs; bucketMs <= endBucketMs; bucketMs += HOUR_MS) {
        const d = new Date(bucketMs);
        const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:00`;
        const row = byBucketMs.get(bucketMs);
        byHour.push({
          hour: key,
          label: `${pad2(d.getHours())}:00`,
          runs: Number(row?.runs ?? 0),
          inputTokens: Number(row?.inputTokens ?? 0),
          outputTokens: Number(row?.outputTokens ?? 0),
          estimatedCostUsd: Number(row?.estimatedCostUsd ?? 0),
        });
      }
    }

    const providerRows = this.db.prepare(`SELECT
      u.provider_id AS providerId,
      COUNT(*) AS runs,
      COALESCE(SUM(${LEDGER_EFFECTIVE_INPUT_SQL}), 0) AS inputTokens,
      COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
      COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd,
      COALESCE(SUM(u.duration_ms), 0) AS totalDurationMs
      FROM usage_ledger u
      LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
      WHERE u.created_at >= ? AND u.created_at <= ? AND u.provider_id IS NOT NULL AND TRIM(u.provider_id) != ''
      GROUP BY u.provider_id
      ORDER BY estimatedCostUsd DESC, (inputTokens + outputTokens) DESC, runs DESC`).all(since, now) as {
      providerId: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number; totalDurationMs: number;
    }[];

    const agentRows = this.db.prepare(`SELECT
      u.agent_id AS agentId,
      COUNT(*) AS runs,
      COALESCE(SUM(${LEDGER_EFFECTIVE_INPUT_SQL}), 0) AS inputTokens,
      COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
      COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd,
      COALESCE(SUM(u.duration_ms), 0) AS totalDurationMs
      FROM usage_ledger u
      LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
      WHERE u.created_at >= ? AND u.created_at <= ? AND u.agent_id IS NOT NULL AND TRIM(u.agent_id) != ''
      GROUP BY u.agent_id
      ORDER BY estimatedCostUsd DESC, (inputTokens + outputTokens) DESC, runs DESC`).all(since, now) as {
      agentId: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number; totalDurationMs: number;
    }[];

    let projectRows: {
      projectId: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number;
    }[] = [];
    try {
      projectRows = this.db.prepare(`SELECT
        COALESCE(bt.project_id, '__unassigned__') AS projectId,
        COUNT(*) AS runs,
        COALESCE(SUM(${LEDGER_EFFECTIVE_INPUT_SQL}), 0) AS inputTokens,
        COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
        COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd
        FROM usage_ledger u
        LEFT JOIN runtime_providers rp ON rp.id = u.provider_id
        LEFT JOIN background_tasks bt ON bt.id = u.root_task_id
        WHERE u.created_at >= ? AND u.created_at <= ?
        GROUP BY projectId
        ORDER BY estimatedCostUsd DESC, (inputTokens + outputTokens) DESC, runs DESC`).all(since, now) as typeof projectRows;
    } catch {
      projectRows = [];
    }

    return {
      days: clampedDays,
      since,
      totals: {
        runs: Number(totalRow?.runs ?? 0),
        inputTokens: Number(totalRow?.inputTokens ?? 0),
        ...(totalRow?.cachedInputTokens != null ? {
          cachedInputTokens: totalRow.cachedInputTokens,
          ...(totalRow.cacheReadInputTokens != null && totalRow.cacheReadInputTokens > 0
            ? { cacheReadInputTokens: Number(totalRow.cacheReadInputTokens) } : {}),
          cacheReadReportedRuns: totalRow.cacheReadReportedRuns,
        } : {}),
        ...(totalRow?.cacheWriteTokens != null ? {
          cacheWriteTokens: totalRow.cacheWriteTokens,
          cacheWriteReportedRuns: totalRow.cacheWriteReportedRuns,
        } : {}),
        outputTokens: Number(totalRow?.outputTokens ?? 0),
        estimatedCostUsd: Number(totalRow?.estimatedCostUsd ?? 0),
        totalDurationMs: Number(totalRow?.totalDurationMs ?? 0),
        zeroTokenToolRuns,
      },
      byDay: dayRows.map((r) => ({
        date: String(r.date),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
      })),
      byHour,
      byProvider: providerRows.map((r) => ({
        providerId: String(r.providerId),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
        totalDurationMs: Number(r.totalDurationMs ?? 0),
      })),
      byAgent: agentRows.map((r) => ({
        agentId: String(r.agentId),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
        totalDurationMs: Number(r.totalDurationMs ?? 0),
      })),
      byProject: projectRows.map((r) => ({
        projectId: String(r.projectId),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
      })),
    };
  }

  getWorkspaceSettingJson<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    if (!row?.value_json) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setWorkspaceSettingJson(key: string, value: unknown, at = Date.now()): void {
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(value), at);
  }

  listLocalRuntimeOverrides(): Record<string, {
    runtimeProviderId?: string;
    runtimeOverride?: Record<string, unknown>;
    fallbackFromSyncedProviderId?: string;
    autoFallback?: boolean;
    updatedAt: number;
  }> {
    const raw = this.getWorkspaceSettingJson<Record<string, {
      runtimeProviderId?: string;
      runtimeOverride?: Record<string, unknown>;
      fallbackFromSyncedProviderId?: string;
      autoFallback?: boolean;
      updatedAt?: number;
    }>>("local_runtime_overrides");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, {
      runtimeProviderId?: string;
      runtimeOverride?: Record<string, unknown>;
      fallbackFromSyncedProviderId?: string;
      autoFallback?: boolean;
      updatedAt: number;
    }> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!k.trim() || !v || typeof v !== "object" || Array.isArray(v)) continue;
      out[k.trim()] = {
        ...(typeof v.runtimeProviderId === "string" && v.runtimeProviderId.trim() ? { runtimeProviderId: v.runtimeProviderId.trim() } : {}),
        ...(v.runtimeOverride && typeof v.runtimeOverride === "object" && !Array.isArray(v.runtimeOverride)
          ? { runtimeOverride: v.runtimeOverride }
          : {}),
        ...(typeof v.fallbackFromSyncedProviderId === "string" && v.fallbackFromSyncedProviderId.trim()
          ? { fallbackFromSyncedProviderId: v.fallbackFromSyncedProviderId.trim() }
          : {}),
        ...(v.autoFallback ? { autoFallback: true } : {}),
        updatedAt: Number(v.updatedAt) || 0,
      };
    }
    return out;
  }

  getLocalRuntimeOverride(targetKey: string) {
    const clean = targetKey.trim();
    if (!clean) return undefined;
    return this.listLocalRuntimeOverrides()[clean];
  }

  setLocalRuntimeOverride(
    targetKey: string,
    entry: {
      runtimeProviderId?: string | null;
      runtimeOverride?: Record<string, unknown> | null;
      fallbackFromSyncedProviderId?: string | null;
      autoFallback?: boolean;
    } | null,
    at = Date.now(),
  ): void {
    const clean = targetKey.trim();
    if (!clean) return;
    const all = this.listLocalRuntimeOverrides();
    if (!entry || (!entry.runtimeProviderId?.trim() && (!entry.runtimeOverride || Object.keys(entry.runtimeOverride).length === 0))) {
      if (clean in all) {
        delete all[clean];
        this.setWorkspaceSettingJson("local_runtime_overrides", all, at);
      }
      return;
    }
    all[clean] = {
      ...(entry.runtimeProviderId?.trim() ? { runtimeProviderId: entry.runtimeProviderId.trim() } : {}),
      ...(entry.runtimeOverride && Object.keys(entry.runtimeOverride).length > 0 ? { runtimeOverride: entry.runtimeOverride } : {}),
      ...(entry.fallbackFromSyncedProviderId?.trim() ? { fallbackFromSyncedProviderId: entry.fallbackFromSyncedProviderId.trim() } : {}),
      ...(entry.autoFallback ? { autoFallback: true } : {}),
      updatedAt: at,
    };
    this.setWorkspaceSettingJson("local_runtime_overrides", all, at);
  }

  deleteWorkspaceSetting(key: string): void {
    this.db.prepare("DELETE FROM agent_workspace_settings WHERE key = ?").run(key);
  }

  listWorkingRoutines(filter?: {
    orgId?: string | null;
    projectId?: string | null;
    status?: WorkingRoutineStatus;
    includePaused?: boolean;
    limit?: number;
  }): WorkingRoutine[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    const orgId = filter?.orgId ?? this.getActiveOrganizationId();
    if (orgId) {
      clauses.push("org_id = ?");
      params.push(orgId);
    }
    if (filter?.projectId === null) {
      clauses.push("project_id IS NULL");
    } else if (typeof filter?.projectId === "string" && filter.projectId.trim()) {
      clauses.push("project_id = ?");
      params.push(filter.projectId.trim());
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    } else if (filter?.includePaused === false) {
      clauses.push("status != 'paused'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(200, filter?.limit ?? 60));
    params.push(cap);
    const rows = this.db.prepare(
      `SELECT data_json FROM working_routines ${where} ORDER BY CASE WHEN status = 'active' THEN 0 WHEN status = 'learning' THEN 1 ELSE 2 END, confidence DESC, updated_at DESC LIMIT ?`,
    ).all(...params) as Array<{ data_json: string }>;
    const out: WorkingRoutine[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.data_json) as WorkingRoutine;
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.steps)) {
          out.push(parsed);
        }
      } catch { /* ignore malformed row */ }
    }
    return out;
  }

  getWorkingRoutine(id: string): WorkingRoutine | undefined {
    const row = this.db.prepare("SELECT data_json FROM working_routines WHERE id = ?")
      .get(id) as { data_json: string } | undefined;
    if (!row?.data_json) return undefined;
    try {
      return JSON.parse(row.data_json) as WorkingRoutine;
    } catch {
      return undefined;
    }
  }

  upsertWorkingRoutine(
    input: Omit<Partial<WorkingRoutine>, "steps"> & { orgId?: string | null; title: string; steps: readonly unknown[] },
    opts?: { explicitUserAuthorized?: boolean; now?: number },
  ): WorkingRoutine | null {
    const orgId = input.orgId?.trim() || this.getActiveOrganizationId() || "org:default";
    const existing = input.id ? this.getWorkingRoutine(input.id) : undefined;
    const normalized = normalizeWorkingRoutineInput(
      { ...input, orgId },
      { existing, now: opts?.now, explicitUserAuthorized: opts?.explicitUserAuthorized },
    );
    if (!normalized) return null;
    this.db.prepare(`INSERT INTO working_routines (
      id, org_id, project_id, title, status, confidence, data_json, last_matched_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      org_id = excluded.org_id,
      project_id = excluded.project_id,
      title = excluded.title,
      status = excluded.status,
      confidence = excluded.confidence,
      data_json = excluded.data_json,
      last_matched_at = COALESCE(excluded.last_matched_at, working_routines.last_matched_at),
      updated_at = excluded.updated_at`).run(
      normalized.id,
      normalized.orgId,
      normalized.projectId ?? null,
      normalized.title,
      normalized.status,
      normalized.confidence,
      JSON.stringify(normalized),
      normalized.lastMatchedAt ?? null,
      normalized.createdAt,
      normalized.updatedAt,
    );
    return normalized;
  }

  touchWorkingRoutineMatched(id: string, at = Date.now()): void {
    const existing = this.getWorkingRoutine(id);
    if (!existing) return;
    const next: WorkingRoutine = { ...existing, lastMatchedAt: at };
    this.db.prepare("UPDATE working_routines SET last_matched_at = ?, data_json = ? WHERE id = ?")
      .run(at, JSON.stringify(next), id);
  }

  deleteWorkingRoutine(id: string): boolean {
    const res = this.db.prepare("DELETE FROM working_routines WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }
}

interface McpServerRow {
  id: string;
  name: string;
  transport: McpServerTransport;
  command: string | null;
  args_json: string;
  url: string | null;
  env_json?: string;
  headers_json?: string;
  env_keys_json: string;
  require_approval_on_write: number;
  enabled: number;
  status: string;
  last_synced_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

function mcpServerFromRow(row: McpServerRow): McpServerRecord {
  const env = normalizeStringRecord(parseJson<unknown>(row.env_json ?? "{}", {}), "MCP 环境变量");
  const headers = normalizeStringRecord(parseJson<unknown>(row.headers_json ?? "{}", {}), "MCP 请求头");
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    ...(row.command ? { command: row.command } : {}),
    args: safeJsonStringArray(row.args_json),
    ...(row.url ? { url: row.url } : {}),
    ...(env ? { env } : {}),
    ...(headers ? { headers } : {}),
    envKeys: safeJsonStringArray(row.env_keys_json),
    requireApprovalOnWrite: row.require_approval_on_write !== 0,
    enabled: row.enabled !== 0,
    status: row.status,
    ...(row.last_synced_at !== null ? { lastSyncedAt: row.last_synced_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface QuickActionRow {
  id: string;
  project_id?: string | null;
  title: string;
  description: string;
  kind: QuickActionKind;
  slash_slug?: string | null;
  default_mode?: QuickActionRunMode | null;
  channel_id: string | null;
  prompt_template: string | null;
  auto_send: number;
  extension_id: string | null;
  open_in_window: number;
  transform: QuickActionTransform | null;
  show_in_launcher: number;
  show_in_context: number;
  accepts_input: QuickActionAcceptsInput;
  accept_extensions_json?: string | null;
  match_apps_json?: string | null;
  match_url_patterns_json?: string | null;
  pinned: number;
  sort_order: number;
  is_builtin: number;
  created_at: number;
  updated_at: number;
}

function quickActionFromRow(row: QuickActionRow): QuickAction {
  const acceptExtensions = normalizeQuickActionExtensions(parseJson<unknown>(row.accept_extensions_json ?? "[]", []));
  const matchApps = normalizeMatchRulesList(parseJson<unknown>(row.match_apps_json ?? "[]", []), 80, 24);
  const matchUrlPatterns = normalizeMatchRulesList(parseJson<unknown>(row.match_url_patterns_json ?? "[]", []), 200, 24);
  return {
    id: row.id,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    title: row.title,
    description: row.description,
    kind: row.kind,
    ...(row.slash_slug ? { slashSlug: row.slash_slug } : {}),
    defaultMode: row.default_mode === "task" ? "task" : "chat",
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(row.prompt_template ? { promptTemplate: row.prompt_template } : {}),
    autoSend: row.auto_send !== 0,
    ...(row.extension_id ? { extensionId: row.extension_id } : {}),
    openInWindow: row.open_in_window !== 0,
    ...(row.transform ? { transform: row.transform } : {}),
    showInLauncher: row.show_in_launcher !== 0,
    showInContext: row.show_in_context !== 0,
    acceptsInput: row.accepts_input,
    ...(acceptExtensions.length > 0 ? { acceptExtensions } : {}),
    ...(matchApps.length > 0 ? { matchApps } : {}),
    ...(matchUrlPatterns.length > 0 ? { matchUrlPatterns } : {}),
    pinned: row.pinned !== 0,
    sortOrder: row.sort_order,
    isBuiltin: row.is_builtin !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ToolRegistryRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  source_kind: ToolSourceKind;
  version: string;
  scope_mode?: string | null;
  project_id?: string | null;
  author_agent_id: string | null;
  source_ref: string | null;
  package_dir: string | null;
  has_custom_view: number;
  keywords_json?: string | null;
  triggers_json?: string | null;
  default_window_size_json?: string | null;
  input_schema_json: string;
  output_schema_json: string;
  permissions_json: string;
  context_rules_json: string | null;
  show_in_launcher: number;
  enabled: number;
  human_run_count: number;
  agent_run_count: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

function safeJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function safeJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toolRegistryFromRow(row: ToolRegistryRow): ToolRegistryRecord {
  let contextRules: AgentContextRules | undefined;
  if (row.context_rules_json) {
    try {
      contextRules = normalizeContextRules(JSON.parse(row.context_rules_json));
    } catch { /* ignore */ }
  }
  const inputSchema = safeJsonRecord(row.input_schema_json);
  const materialInput = parseMaterialInput(inputSchema["x-keyline-material-input"]);
  delete inputSchema["x-keyline-material-input"];
  const recommendation = parseToolRecommendation(inputSchema["x-keyline-recommendation"]);
  delete inputSchema["x-keyline-recommendation"];
  const keywords = safeJsonStringArray(row.keywords_json);
  const triggers = safeJsonStringArray(row.triggers_json).filter((t): t is MicroToolTriggerIntent =>
    (MICRO_TOOL_TRIGGER_INTENTS as readonly string[]).includes(t),
  );
  let defaultWindowSize: { width: number; height: number } | undefined;
  if (row.default_window_size_json) {
    try {
      const parsed = JSON.parse(row.default_window_size_json) as { width?: number; height?: number };
      if (typeof parsed?.width === "number" && typeof parsed?.height === "number") {
        defaultWindowSize = { width: parsed.width, height: parsed.height };
      }
    } catch { /* ignore */ }
  }
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    sourceKind: row.source_kind,
    version: row.version,
    scopeMode: "global",
    ...(row.author_agent_id ? { authorAgentId: row.author_agent_id } : {}),
    ...(row.source_ref ? { sourceRef: row.source_ref } : {}),
    ...(row.package_dir ? { packageDir: row.package_dir } : {}),
    hasCustomView: row.has_custom_view !== 0,
    ...(keywords.length > 0 ? { keywords } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(defaultWindowSize ? { defaultWindowSize } : {}),
    inputSchema,
    ...(materialInput ? { materialInput } : {}),
    ...(recommendation ? { recommendation } : {}),
    outputSchema: safeJsonRecord(row.output_schema_json),
    permissions: safeJsonStringArray(row.permissions_json),
    ...(contextRules ? { contextRules } : {}),
    showInLauncher: row.show_in_launcher !== 0,
    enabled: row.enabled !== 0,
    humanRunCount: Number(row.human_run_count ?? 0),
    agentRunCount: Number(row.agent_run_count ?? 0),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface MatterDocumentRow {
  id: string;
  org_id?: string | null;
  channel_id: string | null;
  root_task_id: string | null;
  doc_key: string;
  title: string;
  kind: MatterDocumentKind;
  format: MatterDocumentFormat;
  content: string;
  status: MatterDocumentStatus;
  author_type: "user" | "agent" | "system";
  author_agent_id: string | null;
  source_run_id: string | null;
  current_revision: number;
  created_at: number;
  updated_at: number;
}

interface MatterDocumentRevisionRow {
  id: string;
  document_id: string;
  revision: number;
  content: string;
  summary: string;
  author_type: "user" | "agent" | "system";
  author_agent_id: string | null;
  created_at: number;
}

function normalizeDocumentStatusForKind(
  _kind: MatterDocumentKind,
  status: MatterDocumentStatus,
): MatterDocumentStatus {
  return status === "archived" ? "archived" : "draft";
}

function matterDocumentFromRow(row: MatterDocumentRow): MatterDocument {
  return {
    id: row.id,
    ...(row.org_id ? { orgId: row.org_id } : {}),
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
    docKey: row.doc_key,
    title: row.title,
    kind: row.kind,
    format: row.format,
    content: row.content,
    status: normalizeDocumentStatusForKind(row.kind, row.status),
    authorType: row.author_type,
    ...(row.author_agent_id ? { authorAgentId: row.author_agent_id } : {}),
    ...(row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
    currentRevision: Number(row.current_revision ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
