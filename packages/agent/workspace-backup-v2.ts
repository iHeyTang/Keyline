import { exportPluginPreferences, importPluginPreferences, type PluginPreferences } from "./plugins/capability-preferences.ts";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { AgentStore } from "./store.ts";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import {
  applyPreservedUnknownFieldsToWorkspacePayload,
  captureUnknownFieldsFromWorkspacePayload,
} from "./sync-compat.ts";
import { assertAppVersionCompatible } from "./version-compat.ts";
import {
  createZipArchiveAsync,
  extractZipArchive,
  extractZipArchiveAsync,
  isZipBuffer,
  sha256Hex,
  type ZipReadEntry,
  type ZipWriteEntry,
} from "./ktool-zip.ts";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  ensureToolSourcesRoot,
  importMicroToolPackage,
  MICRO_TOOL_DATA_DIR_NAME,
  MICRO_TOOL_PACKAGES_DIR_NAME,
  resolveToolDataDir,
} from "./micro-tool-runner.ts";
import {
  ensureProjectWikiScaffold,
  resolveProjectWikiRoot,
  slugifyProjectName,
} from "./project-wiki.ts";
import type {
  AgentProfile,
  FolderWatcher,
  ReasoningEffortLevel,
  GitHubWatcher,
  McpServerRecord,
  MemoryKind,
  Organization,
  QuickAction,
  TaskProject,
  TaskSchedule,
  ToolRegistryRecord,
} from "./protocol.ts";
import { DEFAULT_AGENT_ID, normalizeReasoningEffort } from "./protocol.ts";
import { buildSkillMarkdown, validateCrossPlatformSkillRelPath } from "./skills.ts";

export function buildSyncedAgentRuntimeOverride(
  remote: {
    runtimeModel?: unknown;
    runtimeReasoningEffort?: unknown;
  },
  existingOverride?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = existingOverride ? { ...existingOverride } : {};
  const model = typeof remote.runtimeModel === "string" && remote.runtimeModel.trim()
    ? remote.runtimeModel.trim()
    : undefined;
  const reasoningEffort = normalizeReasoningEffort(remote.runtimeReasoningEffort);

  if (model) {
    next.model = model;
  } else {
    delete next.model;
  }
  delete next.modelMode;
  delete next.autoBias;
  if (reasoningEffort) next.reasoningEffort = reasoningEffort;
  else delete next.reasoningEffort;

  return Object.keys(next).length > 0 ? next : undefined;
}
import type {
  ConnectorOutboundPolicy,
  ConnectorPlatform,
  ConnectorMode,
  PartnerBinding,
  PlatformEndpoint,
} from "./connectors/types.ts";
import {
  inspectWorkspaceBackup,
  restoreWorkspaceBackup,
  type WorkspaceBackupRestoreResult,
  type WorkspaceBackupSummary,
} from "./workspace-backup.ts";
import {
  buildFieldDiffs,
  canonicalAgentProjection,
  canonicalPrimaryPartnerProjection,
  canonicalMcpServerProjection,
  canonicalMemoryProjection,
  canonicalMicroToolProjection,
  canonicalPlaybookProjection,
  canonicalProjectProjection,
  canonicalSkillProjection,
  evaluateThreeWayMerge,
  hashCanonicalObject,
  logicalKeyForAgent,
  logicalKeyForMcpServer,
  logicalKeyForMemory,
  logicalKeyForMicroTool,
  logicalKeyForPlaybook,
  logicalKeyForProject,
  logicalKeyForSkill,
  logicalKeyForWikiFile,
  mergeBrowserLibraryPayloads,
  type SyncConflictEntityType,
  type SyncConflictRecord,
  type SyncThreeWayContext,
} from "./sync-conflicts.ts";

export type BackupConflictMode = "merge_new" | "overwrite" | "skip";

export interface BackupSecretEntry {
  kind: "connector" | "mcp" | "tool_secret";
  key: string;
  toolSlug?: string;
  projectScope?: string;
  secretKey?: string;
  value: string;
}

export interface BackupSecretVaultCallbacks {
  collectSecrets?: () => Promise<BackupSecretEntry[]>;
  restoreSecrets?: (entries: BackupSecretEntry[]) => Promise<number>;
}

export interface BackupV2Counts {
  organizations: number;
  projects: number;
  agents: number;
  memories: number;
  wikiFiles: number;
  skills: number;
  mcpServers: number;
  playbooks: number;
  schedules: number;
  watchers: number;
  githubWatchers: number;
  connectors: number;
  microTools: number;
  microToolDataFiles: number;
  browserBookmarks: number;
  encryptedSecrets: number;
}

export interface FullBackupManifestV2 {
  schemaVersion: 2;
  app: "keyline";
  appVersion?: string;
  minAppVersion?: string;
  exportedAt: number;
  sourceHomeDir: string;
  redactedSecrets: boolean;
  hasEncryptedSecrets: boolean;
  counts: BackupV2Counts;
  checksums: Record<string, string>;
}

export interface FullBackupInspection {
  schemaVersion: number;
  format: "zip_v2" | "json_v1";
  exportedAt: number;
  redactedSecrets: boolean;
  hasEncryptedSecrets: boolean;
  requiresPassphrase: boolean;
  sourceHomeDir?: string;
  counts: BackupV2Counts;
}

export interface FullBackupRestoreResult {
  format: "zip_v2" | "json_v1";
  conflictMode: BackupConflictMode;
  restored: BackupV2Counts;
  updated: BackupV2Counts;
  skipped: number;
  warnings: string[];
}

interface EncryptedSecretsEnvelopeV1 {
  format: "keyline-secrets-v1";
  kdf: "scrypt";
  cipher: "aes-256-gcm";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  count: number;
}


interface BackupV2WorkspacePayload {
  pluginPreferences?: PluginPreferences;
  organizations: Array<Pick<Organization, "id" | "name" | "slug" | "workspaceDir">>;
  projects: Array<{
    id: string;
    orgId?: string;
    spaceKey?: string;
    name: string;
    slug?: string;
    description: string;
    icon?: string;
    color: string;
    contextScopeMode?: TaskProject["contextScopeMode"];
    linkedProjectIds?: string[];
    linkedChannelIds?: string[];
    runtimeProviderId?: string;
    runtimeOverride?: Record<string, unknown>;
    /** Legacy compatibility field from older backups; ignored on export. */
    defaultAgentId?: string;
    defaultCwd?: string;
    wikiDir?: string;
    instructions?: string;
    referencePaths?: string[];
    contextUrls?: string[];
    skillIds?: string[];
  }>;
  agents: Array<{
    id: string;
    orgId?: string;
    canonicalId?: string;
    identityRevision?: number;
    isUnboundDefault?: boolean;
    name: string;
    slug?: string;
    description?: string;
    systemPrompt: string;
    runtimeProviderId?: string;
    fallbackRuntimeProviderIds?: string[];
    runtimeModel?: string;
    runtimeReasoningEffort?: ReasoningEffortLevel;
    defaultCwd?: string;
    workspacePolicy?: AgentProfile["workspacePolicy"];
    executionSafetyMode?: AgentProfile["executionSafetyMode"];
    memoryMode?: AgentProfile["memoryMode"];
    mcpPolicy?: AgentProfile["mcpPolicy"];
    avatar?: AgentProfile["avatar"];
    skillIds?: string[];
    extensionIds?: string[];
  }>;
  memories: Array<{
    scope: string;
    key: string;
    value: string;
    kind?: MemoryKind;
    source: string;
    recordedAt: number;
  }>;
  skills: Array<{
    id: string;
    name: string;
    description: string;
    instructions: string;
    enabled: boolean;
    projectId?: string;
    spaceKey?: string;
    hasPackageFiles: boolean;
    upstream?: {
      kind: "github" | "git" | "skillhub";
      repoUrl: string;
      repoSlug?: string;
      ref: string;
      subpath: string;
    };
  }>;
  mcpServers: Array<{
    id: string;
    name: string;
    transport: McpServerRecord["transport"];
    command?: string;
    args: string[];
    url?: string;
    envKeys: string[];
    requireApprovalOnWrite: boolean;
    enabled: boolean;
  }>;
  playbooks: Array<
    Pick<
      QuickAction,
      | "id"
      | "title"
      | "description"
      | "kind"
      | "slashSlug"
      | "defaultMode"
      | "promptTemplate"
      | "autoSend"
      | "showInLauncher"
      | "showInContext"
      | "acceptsInput"
      | "pinned"
      | "projectId"
    >
  >;
  schedules: Array<
    Pick<
      TaskSchedule,
      | "id"
      | "orgId"
      | "projectId"
      | "title"
      | "text"
      | "startsAt"
      | "timeZone"
      | "cadence"
      | "playbookId"
      | "toolId"
      | "toolInputJson"
      | "toolGateMode"
      | "onlyNotifyOnChange"
      | "setupRequired" | "useSavedPrompt" | "variableValues"
      | "enabled"
    >
  >;
  watchers: Array<
    Pick<
      FolderWatcher,
      | "id"
      | "orgId"
      | "projectId"
      | "title"
      | "folderPath"
      | "extensions"
      | "recursive"
      | "globPattern"
      | "promptTemplate"
      | "playbookId"
      | "toolId"
      | "toolGateMode"
      | "enabled"
    >
  >;
  githubWatchers: Array<
    Pick<
      GitHubWatcher,
      | "id"
      | "orgId"
      | "projectId"
      | "title"
      | "endpointId"
      | "repo"
      | "events"
      | "labelFilter"
      | "ignoreSelf"
      | "pollIntervalSec"
      | "replyMode"
      | "promptTemplate"
      | "enabled"
    >
  >;
  connectors: {
    endpoints: Array<{
      id: string;
      platform: ConnectorPlatform;
      identityKind: PlatformEndpoint["identityKind"];
      label: string;
      enabled: boolean;
      externalAppId?: string;
      config: Record<string, unknown>;
    }>;
    bindings: Array<{
      id: string;
      agentId: string;
      endpointId: string;
      enabled: boolean;
      modes: ConnectorMode[];
      outboundPolicy: ConnectorOutboundPolicy;
      scope: PartnerBinding["scope"];
      relayPolicy: PartnerBinding["relayPolicy"];
      triagePolicy: PartnerBinding["triagePolicy"];
    }>;
  };
  microTools: Array<{
    id: string;
    slug: string;
    title: string;
    description: string;
    version: string;
    sourceKind: ToolRegistryRecord["sourceKind"];
    scopeMode?: ToolRegistryRecord["scopeMode"];
    projectId?: string;
    permissions: string[];
    inputSchema?: Record<string, unknown>;
    showInLauncher: boolean;
    enabled: boolean;
    hasPackageFiles: boolean;
  }>;
  browserLibrary?: Record<string, unknown> | null;
}

const SECRET_KEY_RE = /(?:key|token|secret|password|passwd|auth|cookie|credential|bearer|private)/i;
const IGNORED_TREE_NAMES = new Set([
  ".git",
  ".DS_Store",
  "__pycache__",
  ".pytest_cache",
  ".venv",
  "venv",
  "node_modules",
  "Thumbs.db",
]);
const MAX_TOOL_DATA_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_SINGLE_PACKED_FILE_BYTES = 4 * 1024 * 1024;

export function emptyBackupV2Counts(): BackupV2Counts {
  return {
    organizations: 0,
    projects: 0,
    agents: 0,
    memories: 0,
    wikiFiles: 0,
    skills: 0,
    mcpServers: 0,
    playbooks: 0,
    schedules: 0,
    watchers: 0,
    githubWatchers: 0,
    connectors: 0,
    microTools: 0,
    microToolDataFiles: 0,
    browserBookmarks: 0,
    encryptedSecrets: 0,
  };
}

export function normalizeHomePath(rawPath?: string | null, home = homedir()): string | undefined {
  if (!rawPath || !rawPath.trim()) return undefined;
  const trimmed = rawPath.trim();
  const cleanHome = home.replace(/[\\/]+$/, "");
  if (!cleanHome) return trimmed;
  if (trimmed === cleanHome) return "~";
  if (trimmed.startsWith(`${cleanHome}/`) || trimmed.startsWith(`${cleanHome}\\`)) {
    return `~/${trimmed.slice(cleanHome.length + 1).replace(/\\/g, "/")}`;
  }
  return trimmed;
}

export function expandHomePath(rawPath?: string | null, home = homedir()): string | undefined {
  if (!rawPath || !rawPath.trim()) return undefined;
  const trimmed = rawPath.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(home, ...trimmed.slice(2).split(/[\\/]+/).filter(Boolean));
  }
  return trimmed;
}

function sanitizeObject(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  if (Array.isArray(input)) return input.map((item) => sanitizeObject(item));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = sanitizeObject(v);
  }
  return out;
}

export function encryptSecretsPayload(entries: BackupSecretEntry[], passphrase: string): EncryptedSecretsEnvelopeV1 {
  const cleanPass = passphrase.trim();
  if (cleanPass.length < 6) {
    throw new Error("加密口令长度至少需要 6 个字符。");
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(cleanPass, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify({ entries }), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: "keyline-secrets-v1",
    kdf: "scrypt",
    cipher: "aes-256-gcm",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
    count: entries.length,
  };
}

export function decryptSecretsPayload(envelope: EncryptedSecretsEnvelopeV1, passphrase: string): BackupSecretEntry[] {
  const cleanPass = passphrase.trim();
  if (!cleanPass) {
    throw new Error("该备份包含加密凭据，请提供解密口令。");
  }
  if (envelope.format !== "keyline-secrets-v1" || envelope.cipher !== "aes-256-gcm") {
    throw new Error("不支持的加密凭据格式。");
  }
  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const key = scryptSync(cleanPass, salt, 32, { N: 16384, r: 8, p: 1 });
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString("utf8")) as { entries?: BackupSecretEntry[] };
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    throw new Error("凭据解密失败：口令不正确或备份数据已损坏。");
  }
}

function collectDirectoryFiles(
  rootDir: string,
  archivePrefix: string,
  entries: ZipWriteEntry[],
  opts?: { maxTotalBytes?: number; maxDepth?: number },
): { count: number; bytes: number } {
  if (!existsSync(rootDir)) return { count: 0, bytes: 0 };
  const maxTotal = opts?.maxTotalBytes ?? MAX_TOOL_DATA_TOTAL_BYTES;
  const maxDepth = opts?.maxDepth ?? 6;
  let count = 0;
  let totalBytes = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let items: string[];
    try {
      items = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of items) {
      if (IGNORED_TREE_NAMES.has(name) || name.endsWith(".ktool")) continue;
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full, depth + 1);
      } else if (lst.isFile()) {
        if (lst.size > MAX_SINGLE_PACKED_FILE_BYTES) continue;
        if (totalBytes + lst.size > maxTotal) continue;
        const rel = relative(rootDir, full).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..")) continue;
        const data = readFileSync(full);
        entries.push({
          name: `${archivePrefix}/${rel}`,
          data,
          mode: lst.mode & 0o777,
        });
        count += 1;
        totalBytes += data.length;
      }
    }
  };

  walk(rootDir, 0);
  return { count, bytes: totalBytes };
}

function safeJoinSubpath(rootDir: string, relPath: string): string | null {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.includes("\0")) return null;
  const segs = clean.split("/").filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) return null;
  const absRoot = resolve(rootDir);
  const target = resolve(absRoot, ...segs);
  if (target !== absRoot && !target.startsWith(absRoot + sep)) return null;
  return target;
}

export interface FullBackupExportOptions {
  includeToolData?: boolean;
  browserLibrary?: Record<string, unknown> | null;
  passphrase?: string;
  secretCallbacks?: BackupSecretVaultCallbacks;
}

export interface WorkspaceBackupV2IdMaps {
  orgs: Map<string, string>;
  projects: Map<string, string>;
  agents: Map<string, string>;
  endpoints: Map<string, string>;
}

export interface WorkspaceBackupV2RestoreSyncOptions {
  preserveLocalPaths?: boolean;
  disableIncomingAutomations?: boolean;
  wikiConflictDeviceName?: string;
  previousRemoteFileHashes?: Record<string, string>;
  threeWay?: SyncThreeWayContext;
  onIdMaps?: (maps: WorkspaceBackupV2IdMaps) => void;
}

export async function collectWorkspaceBackupV2Entries(
  store: AgentStore,
  options: FullBackupExportOptions = {},
): Promise<{
  manifest: FullBackupManifestV2;
  workspace: BackupV2WorkspacePayload;
  entries: ZipWriteEntry[];
}> {
  const exportedAt = Date.now();
  const home = homedir();
  const counts = emptyBackupV2Counts();
  const entries: ZipWriteEntry[] = [];

  // 1. Organizations
  const orgsRaw = store.workspace.listOrganizations();
  const orgById = new Map(orgsRaw.map((o) => [o.id, o]));
  const organizations = orgsRaw.map((o) => ({
    id: o.id,
    name: o.name,
    slug: o.slug,
    ...(o.workspaceDir ? { workspaceDir: normalizeHomePath(o.workspaceDir, home) } : {}),
  }));
  counts.organizations = organizations.length;

  // 2. Projects + Wiki trees
  const seenProj = new Set<string>();
  const allProjects: TaskProject[] = [];
  for (const org of orgsRaw) {
    for (const p of store.workspace.listProjects(false, org.id)) {
      if (!seenProj.has(p.id)) {
        seenProj.add(p.id);
        allProjects.push(p);
      }
    }
  }
  for (const p of store.workspace.listProjects(false)) {
    if (!seenProj.has(p.id)) {
      seenProj.add(p.id);
      allProjects.push(p);
    }
  }
  const projects = allProjects.map((p) => {
    const slug = p.slug?.trim() || slugifyProjectName(p.name, p.id);
    const orgWorkspaceDir = (p.orgId ? orgById.get(p.orgId)?.workspaceDir : undefined)
      ?? orgsRaw[0]?.workspaceDir
      ?? join(store.dataDir, "workspace");
    const wikiRoot = resolveProjectWikiRoot(orgWorkspaceDir, { ...p, slug });
    if (existsSync(wikiRoot.path)) {
      const added = collectDirectoryFiles(wikiRoot.path, `wiki/${slug}`, entries, {
        maxTotalBytes: 12 * 1024 * 1024,
        maxDepth: 6,
      });
      counts.wikiFiles += added.count;
    }
    try {
      const revLog = store.wikiVersions.exportRevisionLog(p.id, 100);
      if (revLog.length > 0) {
        const ndjson = revLog.map((row) => JSON.stringify(row)).join("\n");
        const gz = gzipSync(Buffer.from(ndjson, "utf8"));
        if (gz.byteLength <= 2 * 1024 * 1024) {
          entries.push({ name: `wiki-history/${slug}.ndjson.gz`, data: gz });
        }
      }
    } catch {
      // Best-effort revision log export
    }
    return {
      id: p.id,
      ...(p.orgId ? { orgId: p.orgId } : {}),
      ...(p.spaceKey ? { spaceKey: p.spaceKey } : {}),
      name: p.name,
      slug,
      description: p.description,
      ...(p.icon ? { icon: p.icon } : {}),
      color: p.color,
      ...(p.contextScopeMode ? { contextScopeMode: p.contextScopeMode } : {}),
      ...(p.linkedProjectIds?.length ? { linkedProjectIds: [...p.linkedProjectIds] } : {}),
      ...(p.linkedChannelIds?.length ? { linkedChannelIds: [...p.linkedChannelIds] } : {}),
      ...(p.runtimeProviderId ? { runtimeProviderId: p.runtimeProviderId } : {}),
      ...(p.runtimeOverride ? { runtimeOverride: sanitizeObject(p.runtimeOverride) as Record<string, unknown> } : {}),
      ...(p.defaultCwd ? { defaultCwd: normalizeHomePath(p.defaultCwd, home) } : {}),
      ...(p.wikiDir ? { wikiDir: normalizeHomePath(p.wikiDir, home) } : {}),
      ...(p.instructions ? { instructions: p.instructions } : {}),
      ...(p.referencePaths?.length
        ? { referencePaths: p.referencePaths.map((rp) => normalizeHomePath(rp, home) ?? rp) }
        : {}),
      ...(p.contextUrls?.length ? { contextUrls: [...p.contextUrls] } : {}),
      ...(p.skillIds?.length ? { skillIds: [...p.skillIds] } : {}),
    };
  });
  counts.projects = projects.length;

  // 3. Agents (full fields including mcpPolicy, memoryMode, avatar, skills, extensions, externalMcpIds)
  const seenAgent = new Set<string>();
  const allAgents: AgentProfile[] = [];
  for (const org of orgsRaw) {
    for (const a of store.workspace.listAgents(false, org.id)) {
      if (!seenAgent.has(a.id)) {
        seenAgent.add(a.id);
        allAgents.push(a);
      }
    }
  }
  for (const a of store.workspace.listAgents(false)) {
    if (!seenAgent.has(a.id)) {
      seenAgent.add(a.id);
      allAgents.push(a);
    }
  }
  const agents = allAgents.filter((a) => !a.archived).map((a) => {
    const cleanOverride = sanitizeObject(a.runtimeOverride) as {
      model?: string;
      reasoningEffort?: string;
    } | undefined;
    const runtimeModel = typeof cleanOverride?.model === "string" && cleanOverride.model.trim()
      ? cleanOverride.model.trim()
      : undefined;
    const runtimeReasoningEffort = normalizeReasoningEffort(cleanOverride?.reasoningEffort ?? a.reasoningEffort);
    return {
      id: a.id,
      ...(a.orgId ? { orgId: a.orgId } : {}),
      ...(a.canonicalId ? { canonicalId: a.canonicalId } : {}),
      ...(typeof a.identityRevision === "number" ? { identityRevision: a.identityRevision } : {}),
      ...(a.isUnboundDefault && store.workspace.getPrimaryPartnerIdentitySummary(a.orgId)?.isUnboundDefault
        ? { isUnboundDefault: true } : {}),
      name: a.name,
      ...(a.slug ? { slug: a.slug } : {}),
      ...(a.description ? { description: a.description } : {}),
      systemPrompt: a.systemPrompt,
      ...(a.runtimeProviderId ? { runtimeProviderId: a.runtimeProviderId } : {}),
      ...(runtimeModel ? { runtimeModel } : {}),
      ...(runtimeReasoningEffort ? { runtimeReasoningEffort } : {}),
      ...(a.defaultCwd ? { defaultCwd: normalizeHomePath(a.defaultCwd, home) } : {}),
      ...(a.workspacePolicy ? { workspacePolicy: a.workspacePolicy } : {}),
      ...(a.executionSafetyMode ? { executionSafetyMode: a.executionSafetyMode } : {}),
      ...(a.memoryMode ? { memoryMode: a.memoryMode } : {}),
      ...(a.mcpPolicy ? { mcpPolicy: { ...a.mcpPolicy } } : {}),
      ...(a.avatar ? { avatar: sanitizeObject(a.avatar) as AgentProfile["avatar"] } : {}),
      ...(a.skillIds?.length ? { skillIds: [...a.skillIds] } : {}),
      ...(a.extensionIds?.length ? { extensionIds: [...a.extensionIds] } : {}),
    };
  });
  counts.agents = agents.length;

  // 4. Unified Long-Term Memories (credential-filtered; explicitly exclude machine-local `device:*` memories)
  const rawMemories = store.memory.list();
  const memories = rawMemories
    .filter((m) =>
      m.key.trim()
      && m.value.trim()
      && !m.scope.trim().toLowerCase().startsWith("device:")
      && !CREDENTIAL_IN_MEMORY.test(`${m.key}\n${m.value}`),
    )
    .map((m) => ({
      scope: m.scope,
      key: m.key,
      value: m.value,
      kind: m.kind,
      source: m.source,
      recordedAt: m.updatedAt,
    }));
  counts.memories = memories.length;

  // 5. Non-builtin Skills + multi-file skill packages
  // Only export skills that are Global or owned by an active (exported) Space so we never emit
  // unresolvable `spaceKey` references for archived Spaces omitted from `workspace.projects`.
  const exportedProjectSpaceKeyById = new Map(
    allProjects.map((p) => [p.id, p.spaceKey?.trim().toLowerCase() || undefined] as const),
  );
  const upstreamMap = store.skills.listUpstreamSources();
  const skills = store.skills
    .list()
    .filter((s) => s.source !== "builtin" && (!s.projectId || exportedProjectSpaceKeyById.has(s.projectId)))
    .map((s) => {
      const skillDir = store.skills.skillDirPath(s.id);
      let hasPackageFiles = false;
      if (skillDir && existsSync(skillDir)) {
        const added = collectDirectoryFiles(skillDir, `skills/${s.id}`, entries, {
          maxTotalBytes: 8 * 1024 * 1024,
          maxDepth: 5,
        });
        hasPackageFiles = added.count > 0;
      }
      const up = upstreamMap.get(s.id);
      const ownerSpaceKey = s.projectId ? exportedProjectSpaceKeyById.get(s.projectId) : undefined;
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        instructions: s.instructions,
        enabled: s.enabled,
        ...(s.projectId ? { projectId: s.projectId } : {}),
        ...(ownerSpaceKey ? { spaceKey: ownerSpaceKey } : {}),
        hasPackageFiles,
        ...(up
          ? {
              upstream: {
                kind: up.kind,
                repoUrl: up.repoUrl,
                ...(up.repoSlug ? { repoSlug: up.repoSlug } : {}),
                ref: up.ref,
                subpath: up.subpath,
              },
            }
          : {}),
      };
    });
  counts.skills = skills.length;

  // 6. External MCP Servers (sanitized; secret values never written)
  const mcpServers = store.workspace.listMcpServers(false).map((m) => ({
    id: m.id,
    name: m.name,
    transport: m.transport,
    ...(m.command ? { command: m.command } : {}),
    args: [...m.args],
    ...(m.url ? { url: m.url } : {}),
    envKeys: [...m.envKeys],
    requireApprovalOnWrite: m.requireApprovalOnWrite,
    enabled: m.enabled,
  }));
  counts.mcpServers = mcpServers.length;

  // 7. Playbooks (QuickActions)
  const playbooks = store.workspace
    .listQuickActions()
    .filter((q) => !q.isBuiltin)
    .map((q) => ({
      id: q.id,
      title: q.title,
      description: q.description,
      kind: q.kind,
      ...(q.slashSlug ? { slashSlug: q.slashSlug } : {}),
      ...(q.defaultMode ? { defaultMode: q.defaultMode } : {}),
      ...(q.promptTemplate ? { promptTemplate: q.promptTemplate } : {}),
      autoSend: q.autoSend,
      showInLauncher: q.showInLauncher,
      showInContext: q.showInContext,
      acceptsInput: q.acceptsInput,
      pinned: q.pinned,
      ...(q.projectId ? { projectId: q.projectId } : {}),
    }));
  counts.playbooks = playbooks.length;

  // 8. Schedules, Folder Watchers, GitHub Watchers
  const schedules = store.background.schedules().map((s) => ({
    id: s.id,
    ...(s.orgId ? { orgId: s.orgId } : {}),
    ...(s.projectId ? { projectId: s.projectId } : {}),
    title: s.title,
    text: s.text,
    startsAt: s.startsAt,
    timeZone: s.timeZone,
    cadence: s.cadence,
    ...(s.playbookId ? { playbookId: s.playbookId } : {}),
    ...(s.toolId ? { toolId: s.toolId } : {}),
    ...(s.toolInputJson ? { toolInputJson: s.toolInputJson } : {}),
    ...(s.toolGateMode ? { toolGateMode: s.toolGateMode } : {}),
    ...(s.onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
    ...(s.setupRequired?.length ? { setupRequired: s.setupRequired } : {}),
    ...(s.useSavedPrompt ? { useSavedPrompt: true } : {}),
    ...(s.variableValues ? { variableValues: s.variableValues } : {}),
    enabled: s.enabled,
  }));
  counts.schedules = schedules.length;

  const watchers = store.background.listWatchers().map((w) => ({
    id: w.id,
    ...(w.orgId ? { orgId: w.orgId } : {}),
    ...(w.projectId ? { projectId: w.projectId } : {}),
    title: w.title,
    folderPath: normalizeHomePath(w.folderPath, home) ?? w.folderPath,
    extensions: [...w.extensions],
    ...(w.recursive ? { recursive: true } : {}),
    ...(w.globPattern ? { globPattern: w.globPattern } : {}),
    promptTemplate: w.promptTemplate,
    ...(w.playbookId ? { playbookId: w.playbookId } : {}),
    ...(w.toolId ? { toolId: w.toolId } : {}),
    ...(w.toolGateMode ? { toolGateMode: w.toolGateMode } : {}),
    enabled: w.enabled,
  }));
  counts.watchers = watchers.length;

  const githubWatchers = store.background.listGitHubWatchers().map((g) => ({
    id: g.id,
    ...(g.orgId ? { orgId: g.orgId } : {}),
    ...(g.projectId ? { projectId: g.projectId } : {}),
    title: g.title,
    endpointId: g.endpointId,
    repo: g.repo,
    events: [...g.events],
    labelFilter: [...g.labelFilter],
    ignoreSelf: g.ignoreSelf,
    pollIntervalSec: g.pollIntervalSec,
    replyMode: g.replyMode,
    promptTemplate: g.promptTemplate,
    enabled: g.enabled,
  }));
  counts.githubWatchers = githubWatchers.length;

  // 9. Connectors (endpoints & partner bindings metadata — zero secrets)
  const rawEndpoints = store.connectors.listEndpoints();
  const endpoints = rawEndpoints.map((ep) => ({
    id: ep.id,
    platform: ep.platform,
    identityKind: ep.identityKind,
    label: ep.label,
    enabled: ep.enabled,
    ...(ep.externalAppId ? { externalAppId: ep.externalAppId } : {}),
    config: (sanitizeObject(ep.config) as Record<string, unknown>) ?? {},
  }));
  const bindings: BackupV2WorkspacePayload["connectors"]["bindings"] = [];
  for (const ep of rawEndpoints) {
    for (const b of store.connectors.listBindingsForEndpoint(ep.id)) {
      bindings.push({
        id: b.id,
        agentId: b.agentId,
        endpointId: b.endpointId,
        enabled: b.enabled,
        modes: [...b.modes],
        outboundPolicy: b.outboundPolicy,
        scope: b.scope,
        relayPolicy: b.relayPolicy,
        triagePolicy: b.triagePolicy,
      });
    }
  }
  counts.connectors = endpoints.length;

  // 10. Multi-file Micro-tools (.ktool v2 packages + optional tool data)
  const microTools: BackupV2WorkspacePayload["microTools"] = [];
  let remainingToolDataBytes = MAX_TOOL_DATA_TOTAL_BYTES;
  for (const tool of store.workspace.listTools()) {
    if (tool.sourceKind === "builtin") continue;
    let hasPackageFiles = false;
    const pkgDir = tool.packageDir && existsSync(tool.packageDir)
      ? tool.packageDir
      : join(store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME, tool.slug);
    if (existsSync(pkgDir)) {
      const added = collectDirectoryFiles(pkgDir, `micro-tools/${tool.slug}`, entries, {
        maxTotalBytes: 12 * 1024 * 1024,
        maxDepth: 5,
      });
      hasPackageFiles = added.count > 0;
    }
    if (options.includeToolData && remainingToolDataBytes > 0) {
      const dataDir = resolveToolDataDir(store.dataDir, tool.slug);
      if (existsSync(dataDir)) {
        const addedData = collectDirectoryFiles(dataDir, `micro-tools-data/${tool.slug}`, entries, {
          maxTotalBytes: remainingToolDataBytes,
          maxDepth: 4,
        });
        remainingToolDataBytes = Math.max(0, remainingToolDataBytes - addedData.bytes);
        counts.microToolDataFiles += addedData.count;
      }
    }
    microTools.push({
      id: tool.id,
      slug: tool.slug,
      title: tool.title,
      description: tool.description,
      version: tool.version,
      sourceKind: tool.sourceKind,
      permissions: [...tool.permissions],
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
      showInLauncher: tool.showInLauncher,
      enabled: tool.enabled,
      hasPackageFiles,
    });
  }
  counts.microTools = microTools.length;

  // 11. Browser Library (passed in or saved in workspace settings)
  const browserLibrary = options.browserLibrary
    ?? store.workspace.getWorkspaceSettingJson<Record<string, unknown>>("browser_library_backup")
    ?? null;
  if (browserLibrary && Array.isArray((browserLibrary as { bookmarks?: unknown[] }).bookmarks)) {
    counts.browserBookmarks = ((browserLibrary as { bookmarks?: unknown[] }).bookmarks ?? []).length;
  }

  const workspace: BackupV2WorkspacePayload = {
    pluginPreferences: exportPluginPreferences(store, agents.map(a => a.id)),
    organizations,
    projects,
    agents,
    memories,
    skills,
    mcpServers,
    playbooks,
    schedules,
    watchers,
    githubWatchers,
    connectors: { endpoints, bindings },
    microTools,
    ...(browserLibrary ? { browserLibrary } : {}),
  };

  // Preserve any unknown fields captured from newer Keyline peers during multi-device sync.
  applyPreservedUnknownFieldsToWorkspacePayload(
    (store as unknown as { db: import("node:sqlite").DatabaseSync }).db,
    workspace as unknown as Record<string, unknown>,
  );

  const workspaceJsonBuf = Buffer.from(JSON.stringify(workspace, null, 2), "utf8");
  entries.push({ name: "workspace.json", data: workspaceJsonBuf });

  // 12. Optional passphrase-encrypted credentials vault
  let hasEncryptedSecrets = false;
  if (options.passphrase?.trim() && options.secretCallbacks?.collectSecrets) {
    const collected = await options.secretCallbacks.collectSecrets();
    if (collected.length > 0) {
      const envelope = encryptSecretsPayload(collected, options.passphrase);
      entries.push({
        name: "secrets.enc.json",
        data: Buffer.from(JSON.stringify(envelope, null, 2), "utf8"),
      });
      hasEncryptedSecrets = true;
      counts.encryptedSecrets = collected.length;
    }
  }

  // Compute SHA-256 checksums for every file in the archive
  const checksums: Record<string, string> = {};
  for (const e of entries) {
    checksums[e.name] = sha256Hex(e.data);
  }

  const manifest: FullBackupManifestV2 = {
    schemaVersion: 2,
    app: "keyline",
    appVersion: KEYLINE_APP_VERSION,
    exportedAt,
    sourceHomeDir: home,
    redactedSecrets: !hasEncryptedSecrets,
    hasEncryptedSecrets,
    counts,
    checksums,
  };

  return {
    manifest,
    workspace,
    entries,
  };
}

export async function exportFullWorkspaceBackupArchive(
  store: AgentStore,
  options: FullBackupExportOptions = {},
): Promise<{
  filename: string;
  archive: Buffer;
  base64: string;
  manifest: FullBackupManifestV2;
  workspace: BackupV2WorkspacePayload;
}> {
  const { manifest, workspace, entries } = await collectWorkspaceBackupV2Entries(store, options);
  const exportedAt = manifest.exportedAt;

  const orderedEntries: ZipWriteEntry[] = [
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") },
    ...entries,
  ];
  const archive = await createZipArchiveAsync(orderedEntries);

  const d = new Date(exportedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const filename = `keyline-backup-${stamp}.keyline-backup`;

  return {
    filename,
    archive,
    base64: archive.toString("base64"),
    manifest,
    workspace,
  };
}

function decodeArchiveInput(input: { base64?: string; buffer?: Buffer; json?: string }): {
  kind: "zip_v2" | "json_v1";
  zipBuffer?: Buffer;
  rawJson?: string;
} {
  if (input.buffer) {
    if (isZipBuffer(input.buffer)) return { kind: "zip_v2", zipBuffer: input.buffer };
    return { kind: "json_v1", rawJson: input.buffer.toString("utf8") };
  }
  if (input.base64) {
    const buf = Buffer.from(input.base64, "base64");
    if (isZipBuffer(buf)) return { kind: "zip_v2", zipBuffer: buf };
    return { kind: "json_v1", rawJson: buf.toString("utf8") };
  }
  if (input.json) {
    return { kind: "json_v1", rawJson: input.json };
  }
  throw new Error("未提供有效的备份数据。");
}

const BACKUP_V2_ZIP_LIMITS = {
  maxFiles: 4000,
  maxTotalBytes: 96 * 1024 * 1024,
  maxSingleFileBytes: 16 * 1024 * 1024,
} as const;

function decodeParsedZipBackupEntries(extracted: ZipReadEntry[]): {
  manifest: FullBackupManifestV2;
  workspace: BackupV2WorkspacePayload;
  fileMap: Map<string, Buffer>;
  secretsEnvelope?: EncryptedSecretsEnvelopeV1;
} {
  const fileMap = new Map<string, Buffer>();
  for (const item of extracted) {
    fileMap.set(item.name, item.data);
  }
  const manifestBuf = fileMap.get("manifest.json");
  const workspaceBuf = fileMap.get("workspace.json");
  if (!manifestBuf || !workspaceBuf) {
    throw new Error("备份归档缺少 manifest.json 或 workspace.json。");
  }
  const manifest = JSON.parse(manifestBuf.toString("utf8")) as FullBackupManifestV2;
  if (manifest.app !== "keyline") {
    throw new Error("不支持的 Keyline 备份归档格式。");
  }
  if (typeof manifest.schemaVersion === "number" && manifest.schemaVersion > 2) {
    throw new Error(
      `该备份归档由更新版 Keyline 生成（备份格式 v${manifest.schemaVersion}，当前最高支持 v2），请先升级 Keyline 后再恢复。`,
    );
  }
  if (manifest.schemaVersion !== 2) {
    throw new Error("不支持的 Keyline 备份归档版本。");
  }
  assertAppVersionCompatible({
    minAppVersion: manifest.minAppVersion,
    itemLabel: "工作区备份归档",
  });
  // Verify SHA-256 checksums for integrity
  for (const [name, expectedHash] of Object.entries(manifest.checksums ?? {})) {
    const content = fileMap.get(name);
    if (!content) throw new Error(`备份归档缺少文件：${name}`);
    const actualHash = sha256Hex(content);
    if (actualHash !== expectedHash) {
      throw new Error(`备份文件校验和不一致：${name}`);
    }
  }
  const workspace = JSON.parse(workspaceBuf.toString("utf8")) as BackupV2WorkspacePayload;
  let secretsEnvelope: EncryptedSecretsEnvelopeV1 | undefined;
  const secBuf = fileMap.get("secrets.enc.json");
  if (secBuf) {
    secretsEnvelope = JSON.parse(secBuf.toString("utf8")) as EncryptedSecretsEnvelopeV1;
  }
  return { manifest, workspace, fileMap, secretsEnvelope };
}

function parseZipBackupV2(zipBuffer: Buffer) {
  return decodeParsedZipBackupEntries(extractZipArchive(zipBuffer, BACKUP_V2_ZIP_LIMITS));
}

async function parseZipBackupV2Async(zipBuffer: Buffer) {
  return decodeParsedZipBackupEntries(await extractZipArchiveAsync(zipBuffer, BACKUP_V2_ZIP_LIMITS));
}

function v1SummaryToV2Counts(summary: WorkspaceBackupSummary): BackupV2Counts {
  return {
    ...emptyBackupV2Counts(),
    organizations: summary.counts.organizations,
    projects: summary.counts.projects,
    agents: summary.counts.agents,
    playbooks: summary.counts.playbooks,
    schedules: summary.counts.schedules,
    watchers: summary.counts.watchers,
    microTools: summary.counts.microTools,
  };
}

export function inspectFullWorkspaceBackupArchive(
  input: { base64?: string; buffer?: Buffer; json?: string },
): FullBackupInspection {
  const decoded = decodeArchiveInput(input);
  if (decoded.kind === "json_v1") {
    const v1 = inspectWorkspaceBackup(decoded.rawJson!);
    return {
      schemaVersion: v1.schemaVersion,
      format: "json_v1",
      exportedAt: v1.exportedAt,
      redactedSecrets: v1.redactedSecrets,
      hasEncryptedSecrets: false,
      requiresPassphrase: false,
      counts: v1SummaryToV2Counts(v1),
    };
  }
  const { manifest, secretsEnvelope } = parseZipBackupV2(decoded.zipBuffer!);
  return {
    schemaVersion: manifest.schemaVersion,
    format: "zip_v2",
    exportedAt: manifest.exportedAt,
    redactedSecrets: manifest.redactedSecrets,
    hasEncryptedSecrets: Boolean(manifest.hasEncryptedSecrets || secretsEnvelope),
    requiresPassphrase: Boolean(secretsEnvelope),
    sourceHomeDir: manifest.sourceHomeDir,
    counts: { ...emptyBackupV2Counts(), ...manifest.counts },
  };
}

export async function restoreWorkspaceBackupV2FromFileMap(
  store: AgentStore,
  input: {
    fileMap: Map<string, Buffer>;
    conflictMode?: BackupConflictMode;
    passphrase?: string;
    secretCallbacks?: BackupSecretVaultCallbacks;
    syncOptions?: WorkspaceBackupV2RestoreSyncOptions;
  },
): Promise<FullBackupRestoreResult> {
  const workspaceBuf = input.fileMap.get("workspace.json");
  if (!workspaceBuf) {
    throw new Error("同步数据缺少 workspace.json。");
  }
  const workspace = JSON.parse(workspaceBuf.toString("utf8")) as BackupV2WorkspacePayload;
  let secretsEnvelope: EncryptedSecretsEnvelopeV1 | undefined;
  const secretsBuf = input.fileMap.get("secrets.enc.json");
  if (secretsBuf) {
    try {
      const parsed = JSON.parse(secretsBuf.toString("utf8")) as EncryptedSecretsEnvelopeV1;
      if (parsed && parsed.format === "keyline-secrets-v1") {
        secretsEnvelope = parsed;
      }
    } catch { /* ignore malformed secrets file */ }
  }
  return restoreParsedWorkspaceBackupV2(store, {
    workspace,
    fileMap: input.fileMap,
    secretsEnvelope,
    conflictMode: input.conflictMode ?? "merge_new",
    passphrase: input.passphrase,
    secretCallbacks: input.secretCallbacks,
    syncOptions: input.syncOptions,
  });
}

export async function restoreFullWorkspaceBackupArchive(
  store: AgentStore,
  input: {
    base64?: string;
    buffer?: Buffer;
    json?: string;
    conflictMode?: BackupConflictMode;
    passphrase?: string;
    secretCallbacks?: BackupSecretVaultCallbacks;
    syncOptions?: WorkspaceBackupV2RestoreSyncOptions;
  },
): Promise<FullBackupRestoreResult> {
  const conflictMode: BackupConflictMode = input.conflictMode ?? "merge_new";
  const decoded = decodeArchiveInput(input);

  if (decoded.kind === "json_v1") {
    const v1: WorkspaceBackupRestoreResult = restoreWorkspaceBackup(store, decoded.rawJson!, input.syncOptions);
    return {
      format: "json_v1",
      conflictMode,
      restored: {
        ...emptyBackupV2Counts(),
        organizations: v1.restored.organizations,
        projects: v1.restored.projects,
        agents: v1.restored.agents,
        playbooks: v1.restored.playbooks,
        schedules: v1.restored.schedules,
        watchers: v1.restored.watchers,
        microTools: v1.restored.microTools,
      },
      updated: emptyBackupV2Counts(),
      skipped: v1.skipped,
      warnings: [],
    };
  }

  const { workspace, fileMap, secretsEnvelope } = await parseZipBackupV2Async(decoded.zipBuffer!);
  return restoreParsedWorkspaceBackupV2(store, {
    workspace,
    fileMap,
    secretsEnvelope,
    conflictMode,
    passphrase: input.passphrase,
    secretCallbacks: input.secretCallbacks,
    syncOptions: input.syncOptions,
  });
}

async function restoreParsedWorkspaceBackupV2(
  store: AgentStore,
  input: {
    workspace: BackupV2WorkspacePayload;
    fileMap: Map<string, Buffer>;
    secretsEnvelope?: EncryptedSecretsEnvelopeV1;
    conflictMode: BackupConflictMode;
    passphrase?: string;
    secretCallbacks?: BackupSecretVaultCallbacks;
    syncOptions?: WorkspaceBackupV2RestoreSyncOptions;
  },
): Promise<FullBackupRestoreResult> {
  const { workspace, fileMap, secretsEnvelope, conflictMode, syncOptions } = input;
  const preserveLocalPaths = Boolean(syncOptions?.preserveLocalPaths);
  const disableIncomingAutomations = Boolean(syncOptions?.disableIncomingAutomations);
  const wikiConflictDeviceName = syncOptions?.wikiConflictDeviceName?.trim() || undefined;
  const threeWay = syncOptions?.threeWay;
  const nowTs = Date.now();
  if (syncOptions) {
    // Capture any unknown future-version fields before applying known fields to local SQLite.
    captureUnknownFieldsFromWorkspacePayload(
      (store as unknown as { db: import("node:sqlite").DatabaseSync }).db,
      workspace as unknown as Record<string, unknown>,
      nowTs,
    );
  }
  const restored = emptyBackupV2Counts();
  const updated = emptyBackupV2Counts();
  const warnings: string[] = [];
  let skipped = 0;
  const home = homedir();

  const collectLocalDirFileHashes = (dirPath: string): Record<string, string> | undefined => {
    if (!dirPath || !existsSync(dirPath)) return undefined;
    const tempEntries: ZipWriteEntry[] = [];
    collectDirectoryFiles(dirPath, "", tempEntries, { maxTotalBytes: 12 * 1024 * 1024, maxDepth: 5 });
    if (tempEntries.length === 0) return undefined;
    const map: Record<string, string> = {};
    for (const e of tempEntries) {
      map[e.name.replace(/^\/+/, "")] = sha256Hex(e.data);
    }
    return map;
  };

  const collectRemotePrefixFileHashes = (prefix: string): Record<string, string> | undefined => {
    const map: Record<string, string> = {};
    let count = 0;
    for (const [entryName, data] of fileMap.entries()) {
      if (!entryName.startsWith(prefix)) continue;
      map[entryName.slice(prefix.length)] = sha256Hex(data);
      count += 1;
    }
    return count > 0 ? map : undefined;
  };

  const encodeRemotePrefixFiles = (prefix: string, maxTotalBytes = 2 * 1024 * 1024): Record<string, string> | undefined => {
    const out: Record<string, string> = {};
    let total = 0;
    let count = 0;
    for (const [entryName, data] of fileMap.entries()) {
      if (!entryName.startsWith(prefix)) continue;
      if (total + data.length > maxTotalBytes) continue;
      out[entryName.slice(prefix.length)] = data.toString("base64");
      total += data.length;
      count += 1;
    }
    return count > 0 ? out : undefined;
  };

  const findKeyedEntry = <T>(
    map: Record<string, T> | undefined,
    primaryKey: string,
    legacyKeys?: readonly string[],
  ): { key: string; value: T } | undefined => {
    if (!map) return undefined;
    if (Object.prototype.hasOwnProperty.call(map, primaryKey) && map[primaryKey] !== undefined) {
      return { key: primaryKey, value: map[primaryKey]! };
    }
    for (const fb of legacyKeys ?? []) {
      if (fb && fb !== primaryKey && Object.prototype.hasOwnProperty.call(map, fb) && map[fb] !== undefined) {
        return { key: fb, value: map[fb]! };
      }
    }
    return undefined;
  };

  const collectSelfPushedHashes = (
    primaryKey: string,
    legacyKeys?: readonly string[],
  ): string[] | undefined => {
    if (!threeWay) return undefined;
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const k of [primaryKey, ...(legacyKeys ?? [])]) {
      if (!k) continue;
      for (const h of threeWay.selfPushedHashes[k] ?? []) {
        if (!seen.has(h)) {
          seen.add(h);
          merged.push(h);
        }
      }
    }
    return merged.length > 0 ? merged : undefined;
  };

  const decideThreeWayForMatch = (params: {
    entityType: SyncConflictEntityType;
    entityId: string;
    logicalKey: string;
    legacyLogicalKeys?: string[];
    entityName: string;
    localProj: Record<string, unknown>;
    legacyLocalProj?: Record<string, unknown>;
    remoteProj: Record<string, unknown>;
    legacyRemoteProj?: Record<string, unknown>;
    remotePayload: Record<string, unknown>;
    remoteFiles?: Record<string, string>;
    canKeepBoth: boolean;
    requireConfirmation?: boolean;
  }): "apply" | "skip" => {
    if (!threeWay) {
      return conflictMode === "overwrite" ? "apply" : "skip";
    }
    const localHash = hashCanonicalObject(params.localProj);
    const remoteHash = hashCanonicalObject(params.remoteProj);
    const markConverged = (baselineHash: string) => {
      threeWay.baselines[params.logicalKey] = baselineHash;
      threeWay.convergedLogicalKeys.add(params.logicalKey);
      for (const legacyKey of params.legacyLogicalKeys ?? []) {
        if (legacyKey) threeWay.convergedLogicalKeys.add(legacyKey);
      }
    };
    if (conflictMode === "overwrite" && !params.requireConfirmation) {
      markConverged(remoteHash);
      return "apply";
    }
    const resolutionEntry = findKeyedEntry(threeWay.resolutions, params.logicalKey, params.legacyLogicalKeys);
    const baseEntry = findKeyedEntry(threeWay.baselines, params.logicalKey, params.legacyLogicalKeys);
    let baseHash = baseEntry?.value;
    // Smooth pre-v40 -> v40 baseline migration: if baseline came from a legacy name key whose hash
    // matches an unmodified legacy projection (before spaceKey/skillIds were added), promote baseHash
    // symmetrically so neither remote-only nor local-only edits trigger false conflicts, while
    // callers omit legacy*Proj whenever skillIds was added so new skill bindings are never silently lost.
    if (baseEntry && baseEntry.key !== params.logicalKey) {
      if (params.legacyLocalProj && hashCanonicalObject(params.legacyLocalProj) === baseEntry.value) {
        baseHash = localHash;
      } else if (params.legacyRemoteProj && hashCanonicalObject(params.legacyRemoteProj) === baseEntry.value) {
        baseHash = remoteHash;
      }
    }
    const decision = params.requireConfirmation && !resolutionEntry
      ? "conflict"
      : evaluateThreeWayMerge({
      localHash,
      remoteHash,
      baseHash,
      selfPushedHashes: collectSelfPushedHashes(params.logicalKey, params.legacyLogicalKeys),
      resolution: resolutionEntry?.value,
    });
    if (decision === "identical") {
      markConverged(localHash);
      return "skip";
    }
    if (decision === "fast_forward_remote") {
      markConverged(remoteHash);
      return "apply";
    }
    if (decision === "keep_local") {
      const resolution = resolutionEntry?.value;
      if (resolution && resolution.winningHash === localHash && resolution.supersededHashes.includes(remoteHash)) {
        threeWay.convergedLogicalKeys.add(params.logicalKey);
        for (const legacyKey of params.legacyLogicalKeys ?? []) {
          if (legacyKey) threeWay.convergedLogicalKeys.add(legacyKey);
        }
      }
      return "skip";
    }
    // True divergent conflict — preserve local & record structured conflict for user resolution
    const diffs = buildFieldDiffs(params.localProj, params.remoteProj);
    threeWay.detectedConflicts.push({
      id: `conflict:${params.entityType}:${sha256Hex(Buffer.from(`${params.logicalKey}::${threeWay.sourceDeviceId}`, "utf8")).slice(0, 16)}`,
      entityType: params.entityType,
      entityId: params.entityId,
      logicalKey: params.logicalKey,
      entityName: params.entityName,
      sourceDeviceId: threeWay.sourceDeviceId,
      sourceDeviceName: threeWay.sourceDeviceName,
      detectedAt: nowTs,
      ...(baseHash ? { baseHash } : {}),
      localHash,
      remoteHash,
      diffs,
      canKeepBoth: params.canKeepBoth,
      remotePayload: params.remotePayload,
      ...(params.remoteFiles ? { remoteFiles: params.remoteFiles } : {}),
    });
    return "skip";
  };

  const recordBaselineForNew = (logicalKey: string, remoteProj: Record<string, unknown>) => {
    if (!threeWay) return;
    threeWay.baselines[logicalKey] = hashCanonicalObject(remoteProj);
    threeWay.convergedLogicalKeys.add(logicalKey);
  };

  const isForeignOsPath = (rawPath: string): boolean => {
    const trimmed = rawPath.trim();
    if (!trimmed) return false;
    if (process.platform === "win32") {
      return trimmed.startsWith("/") && !trimmed.startsWith("//");
    }
    return /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  };

  const resolveRestoredPath = (rawPath: string | undefined, existingLocalPath?: string): string | undefined => {
    if (preserveLocalPaths && existingLocalPath?.trim()) {
      return existingLocalPath;
    }
    const trimmedRaw = rawPath?.trim();
    if (!trimmedRaw || isForeignOsPath(trimmedRaw)) {
      return undefined;
    }
    const expanded = expandHomePath(trimmedRaw, home);
    if (!expanded || isForeignOsPath(expanded)) return undefined;
    if (preserveLocalPaths && !existsSync(expanded)) {
      return undefined;
    }
    return expanded;
  };

  const ensureSyncedProviderForLocalDevice = (
    requestedProviderId?: string,
  ): { providerId?: string; locallyAvailable: boolean } => {
    const cleanId = requestedProviderId?.trim();
    if (!cleanId) return { providerId: undefined, locallyAvailable: true };
    const found = existingProviders.find((p) => p.id === cleanId);
    if (found) {
      const isPlaceholder = found.config?.syncedPlaceholder === true;
      return { providerId: found.id, locallyAvailable: Boolean(found.available && !isPlaceholder) };
    }
    if (!syncOptions) {
      return { providerId: undefined, locallyAvailable: false };
    }
    try {
      const lower = cleanId.toLowerCase();
      const presetGuess = (
        ["claude", "codex", "grok", "agy", "dsh", "copilot", "opencode", "qwen", "kimi", "aider"] as const
      ).find((p) => lower === p || lower.includes(p));
      const placeholder = store.workspace.upsertProvider({
        id: cleanId,
        name: presetGuess ? presetGuess.toUpperCase() : cleanId,
        kind: "cli_process",
        command: presetGuess || cleanId,
        ...(presetGuess ? { preset: presetGuess } : {}),
        available: false,
        config: { syncedPlaceholder: true },
      });
      existingProviders.push(placeholder);
      return { providerId: placeholder.id, locallyAvailable: false };
    } catch {
      return { providerId: undefined, locallyAvailable: false };
    }
  };

  const pickLocalFallbackProviderId = (): string => {
    const keyline = existingProviders.find((p) => p.id === "rt:keyline" && p.available);
    if (keyline) return keyline.id;
    const firstAvailable = existingProviders.find((p) => p.available && p.config?.syncedPlaceholder !== true);
    return firstAvailable?.id ?? "rt:keyline";
  };

  const syncLocalRuntimeFallbackOverride = (
    overrideKey: string,
    providerId: string | undefined,
    locallyAvailable: boolean,
  ): void => {
    if (!syncOptions || !providerId) return;
    const currentOverride = store.workspace.getLocalRuntimeOverride(overrideKey);
    if (!locallyAvailable) {
      // Only auto-manage fallback when user has not set a manual local override
      if (!currentOverride || currentOverride.autoFallback) {
        store.workspace.setLocalRuntimeOverride(overrideKey, {
          runtimeProviderId: pickLocalFallbackProviderId(),
          fallbackFromSyncedProviderId: providerId,
          autoFallback: true,
        }, nowTs);
      }
    } else if (currentOverride?.autoFallback) {
      store.workspace.setLocalRuntimeOverride(overrideKey, null, nowTs);
    }
  };

  // Verify passphrase up front if encrypted secrets exist and passphrase was provided
  let decryptedSecrets: BackupSecretEntry[] = [];
  if (secretsEnvelope) {
    if (input.passphrase?.trim()) {
      decryptedSecrets = decryptSecretsPayload(secretsEnvelope, input.passphrase);
    } else {
      warnings.push(`备份包含 ${secretsEnvelope.count} 项加密凭据，未填写解密口令，已跳过凭据恢复。`);
    }
  }

  // 1. Organizations
  const existingOrgs = store.workspace.listOrganizations();
  const orgIdMap = new Map<string, string>();
  let activeOrgId = store.workspace.getActiveOrganizationId() ?? existingOrgs[0]?.id;
  for (const org of workspace.organizations ?? []) {
    const match = existingOrgs.find((o) => o.id === org.id || o.name === org.name);
    if (match) {
      orgIdMap.set(org.id, match.id);
      if (!activeOrgId) activeOrgId = match.id;
      skipped += 1;
      continue;
    }
    try {
      const created = store.workspace.upsertOrganization({ name: org.name });
      orgIdMap.set(org.id, created.id);
      if (!activeOrgId) activeOrgId = created.id;
      restored.organizations += 1;
    } catch {
      skipped += 1;
    }
  }
  const mapOrgId = (oldOrgId?: string) => (oldOrgId ? (orgIdMap.get(oldOrgId) ?? activeOrgId) : activeOrgId);
  const allTargetOrgs = store.workspace.listOrganizations();
  const targetOrgById = new Map(allTargetOrgs.map((o) => [o.id, o]));

  // 2. Skills (including multi-file skill directories)
  const existingSkills = new Map(store.skills.list().map((s) => [s.id, s]));
  const localProjectsAtStart = store.workspace.listProjects(true);
  const localProjectSpaceKeyById = new Map(
    localProjectsAtStart.map((p) => [p.id, p.spaceKey?.trim().toLowerCase() || undefined] as const),
  );
  const availableSpaceKeys = new Set<string>();
  const availableProjectIds = new Set<string>();
  for (const p of localProjectsAtStart) {
    availableProjectIds.add(p.id);
    const key = p.spaceKey?.trim().toLowerCase();
    if (key) availableSpaceKeys.add(key);
  }
  for (const p of workspace.projects ?? []) {
    if (p.id) availableProjectIds.add(p.id);
    const key = typeof p.spaceKey === "string" && p.spaceKey.trim() ? p.spaceKey.trim().toLowerCase() : "";
    if (key) availableSpaceKeys.add(key);
  }
  const pendingSkillProjectBindings: Array<{
    skillId: string;
    logicalKey: string;
    existedBefore: boolean;
    remoteProjectId?: string;
    remoteSpaceKey?: string;
  }> = [];
  for (const sk of workspace.skills ?? []) {
    const exists = existingSkills.get(sk.id);
    const prefix = `skills/${sk.id}/`;
    const remotePkgHashes = collectRemotePrefixFileHashes(prefix);
    const remoteSpaceKey = typeof sk.spaceKey === "string" && sk.spaceKey.trim()
      ? sk.spaceKey.trim().toLowerCase()
      : undefined;
    const remoteProjectId = typeof sk.projectId === "string" && sk.projectId.trim()
      ? sk.projectId.trim()
      : undefined;
    const isRemotelySpaceOwned = Boolean(remoteSpaceKey || remoteProjectId);
    // Never silently promote an unresolvable Space-owned skill to Global or poison 3-way sync baselines.
    if (isRemotelySpaceOwned) {
      const spaceKeyResolvable = Boolean(remoteSpaceKey && availableSpaceKeys.has(remoteSpaceKey));
      const projIdResolvable = Boolean(!remoteSpaceKey && remoteProjectId && availableProjectIds.has(remoteProjectId));
      if (!spaceKeyResolvable && !projIdResolvable) {
        warnings.push(`跳过空间技能「${sk.name || sk.id}」：所属空间（${remoteSpaceKey || remoteProjectId}）在当前设备与同步清单中均不存在。`);
        skipped += 1;
        continue;
      }
    }
    const remoteSkillProj = canonicalSkillProjection({
      id: sk.id,
      name: sk.name,
      description: sk.description,
      instructions: sk.instructions,
      enabled: sk.enabled,
      ...(remoteSpaceKey ? { spaceKey: remoteSpaceKey } : {}),
      packageFileHashes: remotePkgHashes,
    });
    const skillLogicalKey = logicalKeyForSkill(sk.id);
    if (exists) {
      const localSkillDir = store.skills.skillsDir ? join(store.skills.skillsDir, exists.id) : "";
      const localSpaceKey = exists.projectId ? localProjectSpaceKeyById.get(exists.projectId) : undefined;
      const localSkillProj = canonicalSkillProjection({
        id: exists.id,
        name: exists.name,
        description: exists.description,
        instructions: exists.instructions,
        enabled: exists.enabled,
        ...(localSpaceKey ? { spaceKey: localSpaceKey } : {}),
        packageFileHashes: collectLocalDirFileHashes(localSkillDir),
      });
      const action = decideThreeWayForMatch({
        entityType: "skill",
        entityId: exists.id,
        logicalKey: skillLogicalKey,
        entityName: sk.name || sk.id,
        localProj: localSkillProj,
        remoteProj: remoteSkillProj,
        remotePayload: sk as unknown as Record<string, unknown>,
        remoteFiles: encodeRemotePrefixFiles(prefix),
        canKeepBoth: false,
      });
      if (action === "skip") {
        skipped += 1;
        continue;
      }
    }
    try {
      const pkgFiles = [...fileMap.entries()].filter(([k]) => k.startsWith(prefix));
      if (pkgFiles.length > 0 && store.skills.skillsDir) {
        const destDir = join(store.skills.skillsDir, sk.id);
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        for (const [entryName, data] of pkgFiles) {
          const rel = entryName.slice(prefix.length);
          const pathErr = validateCrossPlatformSkillRelPath(rel);
          if (pathErr) {
            warnings.push(`跳过技能「${sk.id}」中的跨平台非法路径文件：${rel}`);
            continue;
          }
          const target = safeJoinSubpath(destDir, rel);
          if (!target) continue;
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, data, { mode: 0o600 });
        }
        store.skills.reloadFromDisk();
      } else {
        const md = buildSkillMarkdown({
          id: sk.id,
          name: sk.name,
          description: sk.description,
          instructions: sk.instructions,
        });
        store.skills.import(md, Boolean(exists));
      }
      if (sk.upstream) {
        try {
          store.skills.setUpstreamSource(sk.id, {
            kind: sk.upstream.kind,
            repoUrl: sk.upstream.repoUrl,
            repoSlug: sk.upstream.repoSlug,
            ref: sk.upstream.ref,
            subpath: sk.upstream.subpath,
            installedTreeSha: "backup-restore",
            installedCommitSha: "backup-restore",
            installedContentHash: sha256Hex(Buffer.from(sk.instructions, "utf8")),
          });
        } catch { /* non-fatal upstream metadata */ }
      }
      try {
        store.skills.setEnabled(sk.id, sk.enabled);
      } catch { /* ignore */ }
      pendingSkillProjectBindings.push({
        skillId: sk.id,
        logicalKey: skillLogicalKey,
        existedBefore: Boolean(exists),
        ...(remoteProjectId ? { remoteProjectId } : {}),
        ...(remoteSpaceKey ? { remoteSpaceKey } : {}),
      });
      if (!exists) recordBaselineForNew(skillLogicalKey, remoteSkillProj);
      if (exists) updated.skills += 1;
      else restored.skills += 1;
    } catch {
      skipped += 1;
    }
  }

  // 3. External MCP Servers
  const existingMcp = new Map(store.workspace.listMcpServers(false).map((m) => [m.id, m]));
  for (const server of workspace.mcpServers ?? []) {
    const match = existingMcp.get(server.id)
      ?? [...existingMcp.values()].find((m) => m.name === server.name);
    const mcpLogicalKey = logicalKeyForMcpServer(server.name);
    const remoteMcpProj = canonicalMcpServerProjection(server);
    if (match) {
      const action = decideThreeWayForMatch({
        entityType: "mcp_server",
        entityId: match.id,
        logicalKey: mcpLogicalKey,
        entityName: server.name,
        localProj: canonicalMcpServerProjection(match),
        remoteProj: remoteMcpProj,
        remotePayload: server as unknown as Record<string, unknown>,
        canKeepBoth: true,
      });
      if (action === "skip") {
        skipped += 1;
        continue;
      }
    }
    try {
      store.workspace.upsertMcpServer({
        ...(match ? { id: match.id } : { id: server.id }),
        name: server.name,
        transport: server.transport,
        ...(server.command ? { command: server.command } : {}),
        args: server.args,
        ...(server.url ? { url: server.url } : {}),
        requireApprovalOnWrite: server.requireApprovalOnWrite,
        enabled: server.enabled,
      });
      if (!match) recordBaselineForNew(mcpLogicalKey, remoteMcpProj);
      if (match) updated.mcpServers += 1;
      else restored.mcpServers += 1;
    } catch {
      skipped += 1;
    }
  }

  // 4. Agents (single-partner per org: fold legacy multi-partner backups onto the org's unique partner)
  const existingAgents: AgentProfile[] = [];
  for (const o of allTargetOrgs) existingAgents.push(...store.workspace.listAgents(true, o.id));
  const existingProviders = store.workspace.listProviders();
  const agentIdMap = new Map<string, string>();
  const primaryByOrg = new Map<string, AgentProfile>();
  for (const a of existingAgents) {
    if (a.orgId && !primaryByOrg.has(a.orgId)) primaryByOrg.set(a.orgId, a);
  }
  const restoredPrimaryOrgIds = new Set<string>();
  const incomingAgentsById = new Map((workspace.agents ?? []).map((a) => [a.id, a]));

  for (const agent of workspace.agents ?? []) {
    // The unscoped fallback is already seeded by AgentStore, never clone it into a personal chat.
    if (syncOptions && !agent.orgId && agent.id === DEFAULT_AGENT_ID) {
      agentIdMap.set(agent.id, DEFAULT_AGENT_ID);
      skipped += 1;
      continue;
    }
    const targetOrg = mapOrgId(agent.orgId);
    const orgKey = targetOrg ?? "__default__";
    const match = (targetOrg ? primaryByOrg.get(targetOrg) : undefined)
      ?? existingAgents.find(
        (a) => a.id === agent.id || (a.name === agent.name && (!targetOrg || a.orgId === targetOrg)),
      );
    // If a legacy multi-partner backup has additional specialists for an org that already restored a partner,
    // fold their skills & extensions onto that org's unique partner instead of creating a second partner.
    if (restoredPrimaryOrgIds.has(orgKey) && match) {
      agentIdMap.set(agent.id, match.id);
      const mergedSkills = [...new Set([...(match.skillIds ?? []), ...(agent.skillIds ?? [])])];
      const mergedExtensions = [...new Set([...(match.extensionIds ?? []), ...(agent.extensionIds ?? [])])];
      if (
        mergedSkills.length > (match.skillIds?.length ?? 0)
        || mergedExtensions.length > (match.extensionIds?.length ?? 0)
      ) {
        try {
          const updatedPrimary = store.workspace.upsertAgent({
            id: match.id,
            orgId: match.orgId,
            name: match.name,
            systemPrompt: match.systemPrompt,
            ...(mergedSkills.length ? { skillIds: mergedSkills } : {}),
            ...(mergedExtensions.length ? { extensionIds: mergedExtensions } : {}),
          });
          if (targetOrg) primaryByOrg.set(targetOrg, updatedPrimary);
        } catch { /* ignore */ }
      }
      skipped += 1;
      continue;
    }
    const isPrimary = Boolean(targetOrg && agent.orgId);
    const organizationName = workspace.organizations.length > 1
      ? workspace.organizations.find((org) => org.id === agent.orgId)?.name
      : undefined;
    const agentLogicalKey = logicalKeyForAgent(agent.name, { isPrimary, organizationName });
    const projectAgent = isPrimary ? canonicalPrimaryPartnerProjection : canonicalAgentProjection;
    const remoteAgentProj = projectAgent(agent);
    // Protect customized local primary partner from being overwritten by a remote unbound default shell.
    if (match && !match.isUnboundDefault && agent.isUnboundDefault) {
      agentIdMap.set(agent.id, match.id);
      restoredPrimaryOrgIds.add(orgKey);
      skipped += 1;
      continue;
    }
    const localIdentity = match && store.workspace.getPrimaryPartnerIdentitySummary(targetOrg);
    const silentAdoptIntoUnboundLocal = Boolean(
      localIdentity && localIdentity.agentId === match?.id && localIdentity.isUnboundDefault
      && agent.canonicalId && !agent.isUnboundDefault,
    );
    const divergedPrimary = match && localIdentity && localIdentity.agentId === match.id
      && localIdentity.canonicalId !== agent.canonicalId;
    if (syncOptions && divergedPrimary && !silentAdoptIntoUnboundLocal && !agent.canonicalId) {
      agentIdMap.set(agent.id, match.id);
      restoredPrimaryOrgIds.add(orgKey);
      skipped += 1;
      continue;
    }
    if (match && !silentAdoptIntoUnboundLocal) {
      const action = syncOptions && divergedPrimary && !threeWay
        ? "skip"
        : decideThreeWayForMatch({
          entityType: "agent",
          requireConfirmation: Boolean(syncOptions && divergedPrimary),
          entityId: match.id,
          logicalKey: agentLogicalKey,
          entityName: agent.name,
          localProj: projectAgent(match),
          remoteProj: remoteAgentProj,
          remotePayload: agent as unknown as Record<string, unknown>,
          canKeepBoth: false,
        });
      if (action === "skip") {
        agentIdMap.set(agent.id, match.id);
        restoredPrimaryOrgIds.add(orgKey);
        skipped += 1;
        continue;
      }
    }
    try {
      const adoptIdentity = match && agent.canonicalId && (silentAdoptIntoUnboundLocal || (syncOptions && isPrimary));
      const saved = adoptIdentity && match
        ? store.workspace.adoptPrimaryPartnerIdentity({
          orgId: targetOrg,
          onlyIfUnbound: silentAdoptIntoUnboundLocal,
          canonicalId: agent.canonicalId!,
          ...(typeof agent.identityRevision === "number" ? { identityRevision: agent.identityRevision } : {}),
          name: agent.name,
          description: agent.description ?? match.description,
          ...(agent.avatar ? { avatar: agent.avatar } : {}),
          systemPrompt: agent.systemPrompt,
        })
        : (() => {
          const providerCheck = ensureSyncedProviderForLocalDevice(agent.runtimeProviderId);
          const validProviderId = providerCheck.providerId;
          const resolvedAgentCwd = resolveRestoredPath(agent.defaultCwd, match?.defaultCwd);
          const syncedOverride = buildSyncedAgentRuntimeOverride(agent, match?.runtimeOverride);
          const upserted = store.workspace.upsertAgent({
            ...(match ? { id: match.id } : {}),
            ...(targetOrg ? { orgId: targetOrg } : {}),
            ...(agent.canonicalId ? { canonicalId: agent.canonicalId } : {}),
            ...(typeof agent.identityRevision === "number" ? { identityRevision: agent.identityRevision } : {}),
            isUnboundDefault: Boolean(agent.isUnboundDefault),
            name: agent.name,
            ...(agent.description ? { description: agent.description } : {}),
            systemPrompt: agent.systemPrompt,
            ...(validProviderId ? { runtimeProviderId: validProviderId } : {}),
            ...(syncedOverride ? { runtimeOverride: syncedOverride } : {}),
            ...(resolvedAgentCwd ? { defaultCwd: resolvedAgentCwd } : {}),
            ...(agent.workspacePolicy ? { workspacePolicy: agent.workspacePolicy } : {}),
            ...(agent.executionSafetyMode ? { executionSafetyMode: agent.executionSafetyMode } : {}),
            ...(agent.memoryMode ? { memoryMode: agent.memoryMode } : {}),
            ...(agent.mcpPolicy ? { mcpPolicy: agent.mcpPolicy } : {}),
            ...(agent.avatar ? { avatar: agent.avatar } : {}),
            ...(agent.skillIds?.length ? { skillIds: agent.skillIds } : {}),
            ...(agent.extensionIds?.length ? { extensionIds: agent.extensionIds } : {}),
          });
          syncLocalRuntimeFallbackOverride(`agent:${upserted.id}`, validProviderId, providerCheck.locallyAvailable);
          return upserted;
        })();
      agentIdMap.set(agent.id, saved.id);
      if (targetOrg) primaryByOrg.set(targetOrg, saved);
      restoredPrimaryOrgIds.add(orgKey);
      if (!match || silentAdoptIntoUnboundLocal) recordBaselineForNew(agentLogicalKey, remoteAgentProj);
      if (match) updated.agents += 1;
      else restored.agents += 1;
    } catch {
      skipped += 1;
    }
  }
  const mapAgentId = (oldAgentId?: string) => (oldAgentId ? agentIdMap.get(oldAgentId) : undefined);

  // 5. Projects + Wiki documents
  const existingProjects: TaskProject[] = [];
  for (const o of allTargetOrgs) existingProjects.push(...store.workspace.listProjects(true, o.id));
  const projectIdMap = new Map<string, string>();

  for (const proj of workspace.projects ?? []) {
    const targetOrg = mapOrgId(proj.orgId);
    const incomingSpaceKey = proj.spaceKey?.trim().toLowerCase() || undefined;
    const match = (incomingSpaceKey
      ? existingProjects.find((p) => p.spaceKey?.trim().toLowerCase() === incomingSpaceKey && (!targetOrg || p.orgId === targetOrg))
        ?? existingProjects.find((p) => p.spaceKey?.trim().toLowerCase() === incomingSpaceKey)
      : undefined)
      ?? existingProjects.find((p) => p.id === proj.id)
      ?? existingProjects.find((p) => p.name === proj.name && (!targetOrg || p.orgId === targetOrg));
    const effectiveSpaceKey = incomingSpaceKey || match?.spaceKey?.trim().toLowerCase() || undefined;
    const projLogicalKey = logicalKeyForProject(proj.name, effectiveSpaceKey);
    const legacyProjKeys = [...new Set([
      logicalKeyForProject(proj.name),
      ...(match && match.name !== proj.name ? [logicalKeyForProject(match.name)] : []),
    ])].filter((k) => k !== projLogicalKey);
    const remoteProjProj = canonicalProjectProjection({
      ...proj,
      ...(effectiveSpaceKey ? { spaceKey: effectiveSpaceKey } : {}),
    });
    let targetProject: TaskProject | undefined = match;
    let shouldApplyProject = !match;
    if (match) {
      const localProjProj = canonicalProjectProjection({
        ...match,
        ...(effectiveSpaceKey ? { spaceKey: effectiveSpaceKey } : {}),
      });
      const legacyLocalProj = !(match.skillIds?.length)
        ? canonicalProjectProjection({
            name: match.name,
            description: match.description,
            color: match.color,
            instructions: match.instructions,
            contextUrls: match.contextUrls,
          })
        : undefined;
      const legacyRemoteProj = !(proj.skillIds?.length)
        ? canonicalProjectProjection({
            name: proj.name,
            description: proj.description,
            color: proj.color,
            instructions: proj.instructions,
            contextUrls: proj.contextUrls,
          })
        : undefined;
      shouldApplyProject = decideThreeWayForMatch({
        entityType: "project",
        entityId: match.id,
        logicalKey: projLogicalKey,
        legacyLogicalKeys: legacyProjKeys,
        entityName: proj.name,
        localProj: localProjProj,
        legacyLocalProj,
        remoteProj: remoteProjProj,
        legacyRemoteProj,
        remotePayload: proj as unknown as Record<string, unknown>,
        canKeepBoth: true,
      }) === "apply";
    }
    if (shouldApplyProject) {
      try {
        const localBinding = match?.spaceKey
          ? store.workspace.getSpaceDeviceBinding(match.spaceKey)
          : undefined;
        const existingLocalCwd = localBinding?.localCwd ?? match?.defaultCwd;
        const existingLocalWikiDir = localBinding?.localWikiDir ?? match?.wikiDir;
        const existingLocalRefPaths = localBinding?.localReferencePaths ?? match?.referencePaths;

        const resolvedProjCwd = match && preserveLocalPaths
          ? existingLocalCwd
          : resolveRestoredPath(proj.defaultCwd, existingLocalCwd);
        const resolvedWikiDir = match && preserveLocalPaths
          ? existingLocalWikiDir
          : resolveRestoredPath(proj.wikiDir, existingLocalWikiDir);
        const resolvedRefPaths = match && preserveLocalPaths
          ? existingLocalRefPaths
          : proj.referencePaths?.length
            ? proj.referencePaths
              .filter((rp) => typeof rp === "string" && rp.trim().length > 0 && !isForeignOsPath(rp))
              .map((rp) => expandHomePath(rp, home) ?? rp)
              .filter((rp) => !isForeignOsPath(rp) && (!preserveLocalPaths || existsSync(rp)))
            : undefined;
        const legacyDefaultAgent = proj.defaultAgentId ? incomingAgentsById.get(proj.defaultAgentId) : undefined;
        const spaceRuntimeProviderId = proj.runtimeProviderId ?? legacyDefaultAgent?.runtimeProviderId;
        const spaceProviderCheck = ensureSyncedProviderForLocalDevice(spaceRuntimeProviderId);
        const validSpaceProviderId = spaceProviderCheck.providerId;
        const spaceRuntimeOverride = proj.runtimeOverride
          ?? (legacyDefaultAgent?.runtimeModel ? { model: legacyDefaultAgent.runtimeModel } : undefined);
        const nextSkillIds = proj.skillIds !== undefined
          ? proj.skillIds
          : (incomingSpaceKey ? [] : match?.skillIds);

        targetProject = store.workspace.upsertProject({
          ...(match ? { id: match.id } : {}),
          ...(targetOrg ? { orgId: targetOrg } : {}),
          ...(effectiveSpaceKey ? { spaceKey: effectiveSpaceKey } : {}),
          name: proj.name,
          description: proj.description,
          ...(proj.icon ? { icon: proj.icon } : {}),
          color: proj.color,
          ...(proj.contextScopeMode ? { contextScopeMode: proj.contextScopeMode } : {}),
          ...(proj.linkedChannelIds?.length ? { linkedChannelIds: proj.linkedChannelIds } : {}),
          ...(validSpaceProviderId ? { runtimeProviderId: validSpaceProviderId } : {}),
          ...(spaceRuntimeOverride ? { runtimeOverride: spaceRuntimeOverride } : {}),
          ...(resolvedProjCwd ? { defaultCwd: resolvedProjCwd } : {}),
          ...(resolvedWikiDir ? { wikiDir: resolvedWikiDir } : {}),
          ...(proj.instructions ? { instructions: proj.instructions } : {}),
          ...(resolvedRefPaths?.length ? { referencePaths: resolvedRefPaths } : {}),
          ...(proj.contextUrls?.length ? { contextUrls: proj.contextUrls } : {}),
          ...(nextSkillIds !== undefined ? { skillIds: nextSkillIds } : {}),
        });
        if (targetProject.spaceKey && validSpaceProviderId) {
          syncLocalRuntimeFallbackOverride(
            `space:${targetProject.spaceKey}`,
            validSpaceProviderId,
            spaceProviderCheck.locallyAvailable,
          );
        }
        if (!match) recordBaselineForNew(projLogicalKey, remoteProjProj);
        if (match) updated.projects += 1;
        else restored.projects += 1;
      } catch {
        skipped += 1;
      }
    } else {
      skipped += 1;
    }

    if (targetProject) {
      projectIdMap.set(proj.id, targetProject.id);
      const slug = proj.slug?.trim() || slugifyProjectName(proj.name, proj.id);
      const prefix = `wiki/${slug}/`;
      const wikiEntries = [...fileMap.entries()].filter(([k]) => k.startsWith(prefix));
      if (wikiEntries.length > 0) {
        const orgWsDir = (targetProject.orgId ? targetOrgById.get(targetProject.orgId)?.workspaceDir : undefined)
          ?? allTargetOrgs[0]?.workspaceDir
          ?? join(store.dataDir, "workspace");
        const isNewlyCreatedProject = !match;
        ensureProjectWikiScaffold(orgWsDir, targetProject);
        const wikiRoot = resolveProjectWikiRoot(orgWsDir, targetProject);
        const wikiSpaceKey = targetProject.spaceKey?.trim() || effectiveSpaceKey;
        for (const [entryName, data] of wikiEntries) {
          const rel = entryName.slice(prefix.length);
          const target = safeJoinSubpath(wikiRoot.path, rel);
          if (!target) continue;
          const wikiLogicalKey = logicalKeyForWikiFile(targetProject.name, rel, wikiSpaceKey);
          const legacyWikiKeys = [...new Set([
            logicalKeyForWikiFile(targetProject.name, rel),
            ...(proj.name !== targetProject.name ? [logicalKeyForWikiFile(proj.name, rel)] : []),
            ...(match && match.name !== targetProject.name ? [logicalKeyForWikiFile(match.name, rel)] : []),
          ])].filter((k) => k !== wikiLogicalKey);
          const remoteFileHash = sha256Hex(data);
          const fileExists = existsSync(target);
          let localBytes: Buffer | null = null;
          if (fileExists) {
            try {
              localBytes = readFileSync(target);
              if (!isNewlyCreatedProject && localBytes.equals(data)) {
                if (threeWay) {
                  threeWay.baselines[wikiLogicalKey] = remoteFileHash;
                  threeWay.convergedLogicalKeys.add(wikiLogicalKey);
                  for (const lk of legacyWikiKeys) threeWay.convergedLogicalKeys.add(lk);
                }
                continue;
              }
            } catch { /* ignore */ }
          }
          const localFileHash = localBytes ? sha256Hex(localBytes) : undefined;
          // Three-way fast-forward check: prefer new spaceKey baseline, fall back to legacy name baseline
          const prevRemoteHash = syncOptions?.previousRemoteFileHashes?.[entryName]
            ?? findKeyedEntry(threeWay?.baselines, wikiLogicalKey, legacyWikiKeys)?.value;
          const wikiResolution = findKeyedEntry(threeWay?.resolutions, wikiLogicalKey, legacyWikiKeys)?.value;
          const wikiDecision = fileExists && !isNewlyCreatedProject && localFileHash
            ? evaluateThreeWayMerge({
                localHash: localFileHash,
                remoteHash: remoteFileHash,
                baseHash: prevRemoteHash,
                selfPushedHashes: collectSelfPushedHashes(wikiLogicalKey, legacyWikiKeys),
                resolution: wikiResolution,
              })
            : "fast_forward_remote";
          const canFastForward = wikiDecision === "fast_forward_remote";
          if (fileExists && !isNewlyCreatedProject && wikiDecision === "keep_local" && conflictMode !== "overwrite") {
            if (threeWay) {
              if (wikiResolution && wikiResolution.winningHash === localFileHash && wikiResolution.supersededHashes.includes(remoteFileHash)) {
                threeWay.convergedLogicalKeys.add(wikiLogicalKey);
                for (const lk of legacyWikiKeys) threeWay.convergedLogicalKeys.add(lk);
              }
            }
            continue;
          }
          if (fileExists && !isNewlyCreatedProject && !canFastForward && conflictMode !== "overwrite") {
            if (wikiConflictDeviceName) {
              const safeTag = wikiConflictDeviceName.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "_").slice(0, 24) || "peer";
              const dotIdx = target.lastIndexOf(".");
              const conflictTarget = dotIdx > target.lastIndexOf(sep)
                ? `${target.slice(0, dotIdx)}.conflict-${safeTag}${target.slice(dotIdx)}`
                : `${target}.conflict-${safeTag}`;
              let sameConflict = false;
              try {
                sameConflict = existsSync(conflictTarget) && readFileSync(conflictTarget).equals(data);
              } catch { /* ignore */ }
              if (!sameConflict) {
                mkdirSync(dirname(conflictTarget), { recursive: true, mode: 0o700 });
                writeFileSync(conflictTarget, data, { mode: 0o600 });
                updated.wikiFiles += 1;
              }
              if (threeWay && localBytes && localFileHash) {
                const localText = localBytes.toString("utf8");
                const remoteText = data.toString("utf8");
                threeWay.detectedConflicts.push({
                  id: `conflict:wiki_file:${sha256Hex(Buffer.from(`${wikiLogicalKey}::${threeWay.sourceDeviceId}`, "utf8")).slice(0, 16)}`,
                  entityType: "wiki_file",
                  entityId: rel,
                  logicalKey: wikiLogicalKey,
                  entityName: `${targetProject.name} · ${rel}`,
                  sourceDeviceId: threeWay.sourceDeviceId,
                  sourceDeviceName: threeWay.sourceDeviceName,
                  detectedAt: nowTs,
                  ...(prevRemoteHash ? { baseHash: prevRemoteHash } : {}),
                  localHash: localFileHash,
                  remoteHash: remoteFileHash,
                  diffs: buildFieldDiffs({ content: localText }, { content: remoteText }),
                  canKeepBoth: true,
                  remotePayload: {
                    projectId: targetProject.id,
                    ...(targetProject.spaceKey ? { spaceKey: targetProject.spaceKey } : {}),
                    projectName: targetProject.name,
                    relPath: rel,
                    content: remoteText,
                  },
                  wikiLocalPath: target,
                  wikiConflictPath: conflictTarget,
                });
              }
            }
            continue;
          }
          try {
            store.wikiVersions.recordSyncedFileBytes({
              orgWorkspaceDir: orgWsDir,
              project: targetProject,
              relativePath: rel,
              data,
              sourceDeviceId: threeWay?.sourceDeviceId,
              sourceDeviceName: threeWay?.sourceDeviceName ?? wikiConflictDeviceName,
            });
          } catch {
            mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
            writeFileSync(target, data, { mode: 0o600 });
          }
          if (threeWay) {
            threeWay.baselines[wikiLogicalKey] = remoteFileHash;
            threeWay.convergedLogicalKeys.add(wikiLogicalKey);
            for (const lk of legacyWikiKeys) threeWay.convergedLogicalKeys.add(lk);
          }
          if (fileExists && !isNewlyCreatedProject) updated.wikiFiles += 1;
          else restored.wikiFiles += 1;
        }
      }
      const histBlob = fileMap.get(`wiki-history/${slug}.ndjson.gz`);
      if (histBlob) {
        try {
          const text = gunzipSync(histBlob).toString("utf8");
          const parsedEntries = text
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => JSON.parse(line));
          store.wikiVersions.importRevisionLog(targetProject.id, parsedEntries);
        } catch {
          // Best-effort revision log import
        }
      }
    }
  }

  // Remap cross-space linkedProjectIds now that all Spaces exist
  for (const proj of workspace.projects ?? []) {
    if (!proj.linkedProjectIds?.length) continue;
    const mappedSelfId = projectIdMap.get(proj.id);
    if (!mappedSelfId) continue;
    const mappedLinks = [...new Set(
      proj.linkedProjectIds
        .map((id) => projectIdMap.get(id) ?? id)
        .filter((id) => id !== mappedSelfId && Boolean(store.workspace.findProject(id))),
    )];
    if (mappedLinks.length > 0) {
      try {
        const current = store.workspace.findProject(mappedSelfId);
        if (current) {
          store.workspace.upsertProject({
            id: current.id,
            orgId: current.orgId,
            name: current.name,
            linkedProjectIds: mappedLinks,
          });
        }
      } catch { /* ignore */ }
    }
  }

  // 5b. Bind Space-owned skills after projects have been restored (resolve by cross-device spaceKey first, fallback projectIdMap)
  if (pendingSkillProjectBindings.length > 0) {
    const refreshedProjects = store.workspace.listProjects(true);
    const projectBySpaceKey = new Map<string, TaskProject>();
    for (const p of refreshedProjects) {
      const key = p.spaceKey?.trim().toLowerCase();
      if (key && !projectBySpaceKey.has(key)) {
        projectBySpaceKey.set(key, p);
      }
    }
    for (const binding of pendingSkillProjectBindings) {
      try {
        const isRemotelySpaceOwned = Boolean(binding.remoteSpaceKey || binding.remoteProjectId);
        let targetProjectId: string | null = null;
        if (binding.remoteSpaceKey) {
          targetProjectId = projectBySpaceKey.get(binding.remoteSpaceKey)?.id ?? null;
        }
        if (!targetProjectId && binding.remoteProjectId) {
          const mapped = projectIdMap.get(binding.remoteProjectId);
          if (mapped && store.workspace.findProject(mapped)) {
            targetProjectId = mapped;
          } else if (store.workspace.findProject(binding.remoteProjectId)) {
            targetProjectId = binding.remoteProjectId;
          }
        }
        if (isRemotelySpaceOwned && !targetProjectId) {
          // Target Space failed/skipped restore in Step 5: never leak into Global or advance baseline.
          if (threeWay) {
            delete threeWay.baselines[binding.logicalKey];
            threeWay.convergedLogicalKeys.delete(binding.logicalKey);
          }
          if (!binding.existedBefore) {
            try { store.skills.remove(binding.skillId); } catch { /* ignore */ }
          }
          warnings.push(`空间技能「${binding.skillId}」的目标空间未完成恢复，已取消提升为全局技能。`);
          continue;
        }
        store.skills.setProject(binding.skillId, targetProjectId);
        // Unconditionally scrub stale legacy `task_projects.skill_ids_json` (including when moving back to Global!)
        store.workspace.scrubLegacyProjectSkillId(binding.skillId);
      } catch { /* non-fatal skill project binding */ }
    }
  }

  // 6. Unified Long-Term Memories (legacy agent:* memories migrate verbatim into global; never import device:* memories)
  const existingMemories = store.memory.list();
  const existingMemMap = new Map(existingMemories.map((m) => [`${m.scope}::${m.key.toLowerCase()}`, m]));
  for (const mem of workspace.memories ?? []) {
    if (!mem.key?.trim() || !mem.value?.trim()) continue;
    if (typeof mem.scope === "string" && mem.scope.trim().toLowerCase().startsWith("device:")) {
      skipped += 1;
      continue;
    }
    if (CREDENTIAL_IN_MEMORY.test(`${mem.key}\n${mem.value}`)) continue;
    let targetScope = mem.scope;
    if (targetScope.startsWith("agent:")) {
      targetScope = "global";
    } else if (targetScope.startsWith("project:")) {
      const oldId = targetScope.slice("project:".length);
      const mapped = projectIdMap.get(oldId);
      if (mapped) targetScope = `project:${mapped}`;
    }
    const sig = `${targetScope}::${mem.key.toLowerCase()}`;
    const existingMem = existingMemMap.get(sig);
    const memLogicalKey = logicalKeyForMemory(targetScope, mem.key);
    const remoteMemProj = canonicalMemoryProjection({ scope: targetScope, key: mem.key, value: mem.value });
    if (existingMem) {
      const action = decideThreeWayForMatch({
        entityType: "memory",
        entityId: sig,
        logicalKey: memLogicalKey,
        entityName: `${mem.key}（${targetScope}）`,
        localProj: canonicalMemoryProjection({ scope: targetScope, key: existingMem.key, value: existingMem.value }),
        remoteProj: remoteMemProj,
        remotePayload: { ...mem, scope: targetScope } as unknown as Record<string, unknown>,
        canKeepBoth: true,
      });
      if (action === "skip") {
        skipped += 1;
        continue;
      }
    }
    try {
      store.memoryUpdate(targetScope, mem.key, mem.value, mem.source || "backup_restore");
      existingMemMap.set(sig, {
        ...(existingMem ?? {
          scope: targetScope,
          key: mem.key,
          kind: mem.kind ?? "fact",
          source: mem.source || "backup_restore",
          updatedAt: mem.recordedAt || nowTs,
        }),
        value: mem.value,
        updatedAt: nowTs,
      });
      if (!existingMem) recordBaselineForNew(memLogicalKey, remoteMemProj);
      if (existingMem) updated.memories += 1;
      else restored.memories += 1;
    } catch {
      skipped += 1;
    }
  }

  // 7. Playbooks
  const existingPlaybooks = store.workspace.listQuickActions();
  const playbookIdMap = new Map<string, string>();
  for (const pb of workspace.playbooks ?? []) {
    const match = existingPlaybooks.find(
      (q) => q.id === pb.id || (pb.slashSlug && q.slashSlug && q.slashSlug === pb.slashSlug),
    );
    const pbLogicalKey = logicalKeyForPlaybook(pb.slashSlug, pb.title);
    const remotePbProj = canonicalPlaybookProjection(pb);
    if (match) {
      const action = decideThreeWayForMatch({
        entityType: "playbook",
        entityId: match.id,
        logicalKey: pbLogicalKey,
        entityName: pb.title || pb.slashSlug || match.id,
        localProj: canonicalPlaybookProjection(match),
        remoteProj: remotePbProj,
        remotePayload: pb as unknown as Record<string, unknown>,
        canKeepBoth: true,
      });
      if (action === "skip") {
        playbookIdMap.set(pb.id, match.id);
        skipped += 1;
        continue;
      }
    }
    try {
      const saved = store.workspace.upsertQuickAction({
        ...(match ? { id: match.id } : {}),
        title: pb.title,
        description: pb.description,
        kind: pb.kind,
        slashSlug: pb.slashSlug,
        defaultMode: pb.defaultMode,
        promptTemplate: pb.promptTemplate,
        autoSend: pb.autoSend,
        showInLauncher: pb.showInLauncher,
        showInContext: pb.showInContext,
        acceptsInput: pb.acceptsInput,
        pinned: pb.pinned,
        ...(pb.projectId && projectIdMap.get(pb.projectId) ? { projectId: projectIdMap.get(pb.projectId) } : {}),
      });
      playbookIdMap.set(pb.id, saved.id);
      if (!match) recordBaselineForNew(pbLogicalKey, remotePbProj);
      if (match) updated.playbooks += 1;
      else restored.playbooks += 1;
    } catch {
      skipped += 1;
    }
  }

  // 8. Multi-file Micro-tools (.ktool v2 packages + optional tool data)
  const existingTools = store.workspace.listTools();
  const rootToolsDir = join(store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME);
  const rootSourcesDir = ensureToolSourcesRoot(store.dataDir);
  for (const tool of workspace.microTools ?? []) {
    const existing = existingTools.find((t) => t.slug === tool.slug);
    const pkgPrefix = `micro-tools/${tool.slug}/`;
    const pkgFiles = [...fileMap.entries()].filter(([k]) => k.startsWith(pkgPrefix));
    if (pkgFiles.length === 0) {
      skipped += 1;
      continue;
    }
    const toolLogicalKey = logicalKeyForMicroTool(tool.slug);
    const remoteToolProj = canonicalMicroToolProjection({
      slug: tool.slug,
      title: tool.title,
      description: tool.description,
      version: tool.version,
      scopeMode: tool.scopeMode,
      permissions: tool.permissions,
      showInLauncher: tool.showInLauncher,
      enabled: tool.enabled,
      packageFileHashes: collectRemotePrefixFileHashes(pkgPrefix),
    });
    if (existing) {
      const localPkgDir = existing.packageDir && existsSync(existing.packageDir)
        ? existing.packageDir
        : join(rootToolsDir, existing.slug);
      const localToolProj = canonicalMicroToolProjection({
        slug: existing.slug,
        title: existing.title,
        description: existing.description,
        version: existing.version,
        scopeMode: existing.scopeMode,
        permissions: existing.permissions,
        showInLauncher: existing.showInLauncher,
        enabled: existing.enabled,
        packageFileHashes: collectLocalDirFileHashes(localPkgDir),
      });
      const action = decideThreeWayForMatch({
        entityType: "micro_tool",
        entityId: existing.slug,
        logicalKey: toolLogicalKey,
        entityName: tool.title || tool.slug,
        localProj: localToolProj,
        remoteProj: remoteToolProj,
        remotePayload: tool as unknown as Record<string, unknown>,
        remoteFiles: encodeRemotePrefixFiles(pkgPrefix),
        canKeepBoth: false,
      });
      if (action === "skip") {
        skipped += 1;
        continue;
      }
    }
    try {
      const sourceDir = join(rootSourcesDir, tool.slug);
      mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
      for (const [entryName, data] of pkgFiles) {
        const rel = entryName.slice(pkgPrefix.length);
        const target = safeJoinSubpath(sourceDir, rel);
        if (!target) continue;
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, data, { mode: 0o600 });
      }
      const imported = importMicroToolPackage(
        sourceDir,
        rootToolsDir,
        tool.sourceKind === "agent_authored" ? "agent_authored" : "community_package",
      );
      store.workspace.upsertTool({
        ...imported,
        showInLauncher: tool.showInLauncher,
        enabled: tool.enabled,
      });
      if (!existing) recordBaselineForNew(toolLogicalKey, remoteToolProj);
      if (existing) updated.microTools += 1;
      else restored.microTools += 1;

      // Optional micro-tool data restore
      const dataPrefix = `micro-tools-data/${tool.slug}/`;
      const dataFiles = [...fileMap.entries()].filter(([k]) => k.startsWith(dataPrefix));
      if (dataFiles.length > 0) {
        const destDataDir = resolveToolDataDir(store.dataDir, tool.slug);
        mkdirSync(destDataDir, { recursive: true, mode: 0o700 });
        for (const [entryName, data] of dataFiles) {
          const rel = entryName.slice(dataPrefix.length);
          const target = safeJoinSubpath(destDataDir, rel);
          if (!target) continue;
          if (existsSync(target) && conflictMode !== "overwrite") continue;
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, data, { mode: 0o600 });
          restored.microToolDataFiles += 1;
        }
      }
    } catch (err) {
      warnings.push(`恢复小工具「${tool.slug}」失败：${err instanceof Error ? err.message : String(err)}`);
      skipped += 1;
    }
  }

  // 9. Connectors (endpoints & bindings metadata; endpoints restored disabled if no secrets restored)
  const existingEndpoints = store.connectors.listEndpoints();
  const endpointIdMap = new Map<string, string>();
  for (const ep of workspace.connectors?.endpoints ?? []) {
    const match = existingEndpoints.find((e) => e.id === ep.id || (e.platform === ep.platform && e.label === ep.label));
    if (match && conflictMode !== "overwrite") {
      endpointIdMap.set(ep.id, match.id);
      skipped += 1;
      continue;
    }
    try {
      const saved = store.connectors.upsertEndpoint({
        ...(match ? { endpointId: match.id } : {}),
        platform: ep.platform,
        identityKind: ep.identityKind,
        label: ep.label,
        enabled: disableIncomingAutomations
          ? (match ? match.enabled : false)
          : (decryptedSecrets.length > 0 ? ep.enabled : false),
        ...(ep.externalAppId ? { externalAppId: ep.externalAppId } : {}),
        config: ep.config,
      });
      endpointIdMap.set(ep.id, saved.id);
      if (match) updated.connectors += 1;
      else restored.connectors += 1;
    } catch {
      skipped += 1;
    }
  }
  for (const b of workspace.connectors?.bindings ?? []) {
    const mappedAgent = mapAgentId(b.agentId);
    const mappedEndpoint = endpointIdMap.get(b.endpointId);
    if (!mappedAgent || !mappedEndpoint) continue;
    const ep = store.connectors.getEndpoint(mappedEndpoint);
    if (!ep) continue;
    try {
      store.connectors.upsertPartnerConnector({
        agentId: mappedAgent,
        endpointId: mappedEndpoint,
        platform: ep.platform,
        label: ep.label,
        enabled: disableIncomingAutomations ? false : (decryptedSecrets.length > 0 ? b.enabled : false),
        modes: b.modes,
        outboundPolicy: b.outboundPolicy,
        scope: b.scope,
        relayPolicy: b.relayPolicy,
        triagePolicy: b.triagePolicy,
        transferFromOtherAgent: false,
      });
    } catch { /* binding may already exist on another agent */ }
  }

  // 10. Schedules
  const existingSchedules = store.background.schedules();
  for (const sched of workspace.schedules ?? []) {
    if (existingSchedules.some((s) => s.title === sched.title && s.cadence === sched.cadence)) {
      skipped += 1;
      continue;
    }
    try {
      const created = store.createSchedule({
        requestId: `backup-v2-restore:${sched.id}:${Date.now()}`,
        ...(mapOrgId(sched.orgId) ? { orgId: mapOrgId(sched.orgId) } : {}),
        ...(sched.projectId && projectIdMap.get(sched.projectId) ? { projectId: projectIdMap.get(sched.projectId) } : {}),
        title: sched.title,
        text: sched.text,
        startsAt: Math.max(sched.startsAt, Date.now() + 3600_000),
        timeZone: sched.timeZone,
        cadence: sched.cadence,
        ...(sched.playbookId && playbookIdMap.get(sched.playbookId) ? { playbookId: playbookIdMap.get(sched.playbookId) } : {}),
        ...(sched.toolId ? { toolId: sched.toolId } : {}),
        ...(sched.toolInputJson ? { toolInputJson: sched.toolInputJson } : {}),
        ...(sched.toolGateMode ? { toolGateMode: sched.toolGateMode } : {}),
        ...(sched.onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
        ...(sched.setupRequired?.length ? { setupRequired: sched.setupRequired } : {}),
        ...(sched.useSavedPrompt ? { useSavedPrompt: true } : {}),
        ...(sched.variableValues ? { variableValues: sched.variableValues } : {}),
      });
      if (disableIncomingAutomations || !sched.enabled) store.background.setScheduleEnabled(created.id, false, Date.now());
      restored.schedules += 1;
    } catch {
      skipped += 1;
    }
  }

  // 11. Folder Watchers (with home path expansion)
  const existingWatchers = store.background.listWatchers();
  for (const watcher of workspace.watchers ?? []) {
    const resolvedFolder = expandHomePath(watcher.folderPath, home) ?? watcher.folderPath;
    if (existingWatchers.some((w) => w.title === watcher.title && w.folderPath === resolvedFolder)) {
      skipped += 1;
      continue;
    }
    try {
      const created = store.background.createWatcher({
        ...(mapOrgId(watcher.orgId) ? { orgId: mapOrgId(watcher.orgId) } : {}),
        ...(watcher.projectId && projectIdMap.get(watcher.projectId) ? { projectId: projectIdMap.get(watcher.projectId) } : {}),
        title: watcher.title,
        folderPath: resolvedFolder,
        extensions: watcher.extensions,
        recursive: watcher.recursive,
        globPattern: watcher.globPattern,
        promptTemplate: watcher.promptTemplate,
        ...(watcher.playbookId && playbookIdMap.get(watcher.playbookId) ? { playbookId: playbookIdMap.get(watcher.playbookId) } : {}),
        ...(watcher.toolId ? { toolId: watcher.toolId } : {}),
        ...(watcher.toolGateMode ? { toolGateMode: watcher.toolGateMode } : {}),
      }, Date.now());
      if (disableIncomingAutomations || !watcher.enabled) store.background.setWatcherEnabled(created.id, false, Date.now());
      restored.watchers += 1;
    } catch {
      skipped += 1;
    }
  }

  // 12. GitHub Watchers
  const existingGhWatchers = store.background.listGitHubWatchers();
  for (const gh of workspace.githubWatchers ?? []) {
    const mappedEp = endpointIdMap.get(gh.endpointId);
    if (!mappedEp) {
      skipped += 1;
      continue;
    }
    if (existingGhWatchers.some((w) => w.repo === gh.repo && w.endpointId === mappedEp)) {
      skipped += 1;
      continue;
    }
    try {
      const created = store.background.createGitHubWatcher({
        ...(mapOrgId(gh.orgId) ? { orgId: mapOrgId(gh.orgId) } : {}),
        ...(gh.projectId && projectIdMap.get(gh.projectId) ? { projectId: projectIdMap.get(gh.projectId) } : {}),
        title: gh.title,
        endpointId: mappedEp,
        repo: gh.repo,
        events: gh.events,
        labelFilter: gh.labelFilter,
        ignoreSelf: gh.ignoreSelf,
        pollIntervalSec: gh.pollIntervalSec,
        replyMode: gh.replyMode,
        promptTemplate: gh.promptTemplate,
      }, Date.now());
      if (disableIncomingAutomations || !gh.enabled) store.background.setGitHubWatcherEnabled(created.id, false, Date.now());
      restored.githubWatchers += 1;
    } catch {
      skipped += 1;
    }
  }

  // 13. Browser Library (lossless union merge for bookmarks, quickSites, history, and prefs)
  if (workspace.browserLibrary) {
    const existingBrowserLibrary = store.workspace.getWorkspaceSettingJson<Record<string, unknown>>("browser_library_backup");
    const mergedBrowserLibrary = mergeBrowserLibraryPayloads(
      existingBrowserLibrary,
      workspace.browserLibrary,
      conflictMode === "overwrite" ? "overwrite" : "merge",
    );
    if (mergedBrowserLibrary) {
      store.workspace.setWorkspaceSettingJson("browser_library_backup", mergedBrowserLibrary);
      const bookmarks = (mergedBrowserLibrary as { bookmarks?: unknown[] }).bookmarks;
      restored.browserBookmarks = Array.isArray(bookmarks) ? bookmarks.length : 0;
    }
  }

  // 14. Decrypted credentials restore via host keychain callback
  if (decryptedSecrets.length > 0 && input.secretCallbacks?.restoreSecrets) {
    try {
      restored.encryptedSecrets = await input.secretCallbacks.restoreSecrets(decryptedSecrets);
    } catch (err) {
      const storeLabel = process.platform === "darwin" ? "系统钥匙串" : "系统凭据库";
      warnings.push(`部分凭据写回${storeLabel}失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (workspace.pluginPreferences) {
    const count = importPluginPreferences(store,workspace.pluginPreferences,agentIdMap);
    if (count) warnings.push("备份中的插件授权已保留为待确认记录，需在本机核对账号并重新授权。");
  }

  syncOptions?.onIdMaps?.({
    orgs: orgIdMap,
    projects: projectIdMap,
    agents: agentIdMap,
    endpoints: endpointIdMap,
  });

  return {
    format: "zip_v2",
    conflictMode,
    restored,
    updated,
    skipped,
    warnings,
  };
}
