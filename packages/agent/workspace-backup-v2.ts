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
import type { AgentStore } from "./store.ts";
import {
  createZipArchiveAsync,
  extractZipArchive,
  extractZipArchiveAsync,
  isZipBuffer,
  sha256Hex,
  type ZipReadEntry,
  type ZipWriteEntry,
} from "./kltool-zip.ts";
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
  GitHubWatcher,
  McpServerRecord,
  MemoryKind,
  Organization,
  QuickAction,
  TaskProject,
  TaskSchedule,
  ToolRegistryRecord,
} from "./protocol.ts";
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
  organizations: Array<Pick<Organization, "id" | "name" | "slug" | "workspaceDir">>;
  projects: Array<{
    id: string;
    orgId?: string;
    name: string;
    slug?: string;
    description: string;
    color: string;
    defaultAgentId?: string;
    defaultCwd?: string;
    wikiDir?: string;
    instructions?: string;
    referencePaths?: string[];
    contextUrls?: string[];
  }>;
  agents: Array<{
    id: string;
    orgId?: string;
    name: string;
    slug?: string;
    roleTitle?: string;
    description?: string;
    systemPrompt: string;
    runtimeProviderId?: string;
    fallbackRuntimeProviderIds?: string[];
    runtimeModel?: string;
    defaultCwd?: string;
    workspacePolicy?: AgentProfile["workspacePolicy"];
    executionSafetyMode?: AgentProfile["executionSafetyMode"];
    memoryMode?: AgentProfile["memoryMode"];
    mcpPolicy?: AgentProfile["mcpPolicy"];
    avatar?: AgentProfile["avatar"];
    contextRules?: AgentProfile["contextRules"];
    skillIds?: string[];
    extensionIds?: string[];
    monthlyBudgetUsd?: number;
    isSecretary?: boolean;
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
      | "agentId"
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
      | "targetAgentId"
      | "playbookId"
      | "toolId"
      | "toolInputJson"
      | "toolGateMode"
      | "onlyNotifyOnChange"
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
      | "targetAgentId"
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
      | "targetAgentId"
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
      if (IGNORED_TREE_NAMES.has(name) || name.endsWith(".kltool")) continue;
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
    return {
      id: p.id,
      ...(p.orgId ? { orgId: p.orgId } : {}),
      name: p.name,
      slug,
      description: p.description,
      color: p.color,
      ...(p.defaultAgentId ? { defaultAgentId: p.defaultAgentId } : {}),
      ...(p.defaultCwd ? { defaultCwd: normalizeHomePath(p.defaultCwd, home) } : {}),
      ...(p.wikiDir ? { wikiDir: normalizeHomePath(p.wikiDir, home) } : {}),
      ...(p.instructions ? { instructions: p.instructions } : {}),
      ...(p.referencePaths?.length
        ? { referencePaths: p.referencePaths.map((rp) => normalizeHomePath(rp, home) ?? rp) }
        : {}),
      ...(p.contextUrls?.length ? { contextUrls: [...p.contextUrls] } : {}),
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
    const cleanOverride = sanitizeObject(a.runtimeOverride) as { model?: string } | undefined;
    return {
      id: a.id,
      ...(a.orgId ? { orgId: a.orgId } : {}),
      name: a.name,
      ...(a.slug ? { slug: a.slug } : {}),
      ...(a.roleTitle ? { roleTitle: a.roleTitle } : {}),
      ...(a.description ? { description: a.description } : {}),
      systemPrompt: a.systemPrompt,
      ...(a.runtimeProviderId ? { runtimeProviderId: a.runtimeProviderId } : {}),
      ...(a.fallbackRuntimeProviderIds?.length
        ? { fallbackRuntimeProviderIds: [...a.fallbackRuntimeProviderIds] }
        : {}),
      ...(typeof cleanOverride?.model === "string" && cleanOverride.model.trim()
        ? { runtimeModel: cleanOverride.model.trim() }
        : {}),
      ...(a.defaultCwd ? { defaultCwd: normalizeHomePath(a.defaultCwd, home) } : {}),
      ...(a.workspacePolicy ? { workspacePolicy: a.workspacePolicy } : {}),
      ...(a.executionSafetyMode ? { executionSafetyMode: a.executionSafetyMode } : {}),
      ...(a.memoryMode ? { memoryMode: a.memoryMode } : {}),
      ...(a.mcpPolicy ? { mcpPolicy: { ...a.mcpPolicy } } : {}),
      ...(a.avatar ? { avatar: sanitizeObject(a.avatar) as AgentProfile["avatar"] } : {}),
      ...(a.contextRules ? { contextRules: sanitizeObject(a.contextRules) as AgentProfile["contextRules"] } : {}),
      ...(a.skillIds?.length ? { skillIds: [...a.skillIds] } : {}),
      ...(a.extensionIds?.length ? { extensionIds: [...a.extensionIds] } : {}),
      ...(typeof a.monthlyBudgetUsd === "number" ? { monthlyBudgetUsd: a.monthlyBudgetUsd } : {}),
      ...(a.isSecretary ? { isSecretary: true } : {}),
    };
  });
  counts.agents = agents.length;

  // 4. Unified Long-Term Memories (credential-filtered)
  const rawMemories = store.memory.list();
  const memories = rawMemories
    .filter((m) => m.key.trim() && m.value.trim() && !CREDENTIAL_IN_MEMORY.test(`${m.key}\n${m.value}`))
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
  const upstreamMap = store.skills.listUpstreamSources();
  const skills = store.skills
    .list()
    .filter((s) => s.source !== "builtin")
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
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        instructions: s.instructions,
        enabled: s.enabled,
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
      ...(q.agentId ? { agentId: q.agentId } : {}),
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
    ...(s.targetAgentId ? { targetAgentId: s.targetAgentId } : {}),
    ...(s.playbookId ? { playbookId: s.playbookId } : {}),
    ...(s.toolId ? { toolId: s.toolId } : {}),
    ...(s.toolInputJson ? { toolInputJson: s.toolInputJson } : {}),
    ...(s.toolGateMode ? { toolGateMode: s.toolGateMode } : {}),
    ...(s.onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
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
    ...(w.targetAgentId ? { targetAgentId: w.targetAgentId } : {}),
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
    ...(g.targetAgentId ? { targetAgentId: g.targetAgentId } : {}),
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

  // 10. Multi-file Micro-tools (.kltool v2 packages + optional tool data)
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
      ...(tool.scopeMode ? { scopeMode: tool.scopeMode } : {}),
      ...(tool.projectId ? { projectId: tool.projectId } : {}),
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
  if (manifest.app !== "keyline" || manifest.schemaVersion !== 2) {
    throw new Error("不支持的 Keyline 备份归档版本。");
  }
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
    const v1: WorkspaceBackupRestoreResult = restoreWorkspaceBackup(store, decoded.rawJson!);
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
  const restored = emptyBackupV2Counts();
  const updated = emptyBackupV2Counts();
  const warnings: string[] = [];
  let skipped = 0;
  const home = homedir();

  const resolveRestoredPath = (rawPath: string | undefined, existingLocalPath?: string): string | undefined => {
    if (preserveLocalPaths && existingLocalPath?.trim()) {
      return existingLocalPath;
    }
    const expanded = expandHomePath(rawPath, home);
    if (!expanded) return undefined;
    if (preserveLocalPaths && !existsSync(expanded)) {
      return undefined;
    }
    return expanded;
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
  for (const sk of workspace.skills ?? []) {
    const exists = existingSkills.get(sk.id);
    if (exists && conflictMode !== "overwrite") {
      skipped += 1;
      continue;
    }
    try {
      const prefix = `skills/${sk.id}/`;
      const pkgFiles = [...fileMap.entries()].filter(([k]) => k.startsWith(prefix));
      if (pkgFiles.length > 0 && store.skills.skillsDir) {
        const destDir = join(store.skills.skillsDir, sk.id);
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        for (const [entryName, data] of pkgFiles) {
          const rel = entryName.slice(prefix.length);
          const target = safeJoinSubpath(destDir, rel);
          if (!target) continue;
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, data, { mode: 0o600 });
        }
        store.skills.reloadFromDisk();
      } else {
        const md = `---\nname: ${sk.name}\ndescription: ${sk.description}\n---\n\n${sk.instructions}\n`;
        store.skills.import(md, conflictMode === "overwrite");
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
    if (match && conflictMode !== "overwrite") {
      skipped += 1;
      continue;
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
      if (match) updated.mcpServers += 1;
      else restored.mcpServers += 1;
    } catch {
      skipped += 1;
    }
  }

  // 4. Agents (with full policy, avatar, skills, extensions, MCP ids)
  const existingAgents: AgentProfile[] = [];
  for (const o of allTargetOrgs) existingAgents.push(...store.workspace.listAgents(true, o.id));
  const existingProviders = store.workspace.listProviders();
  const agentIdMap = new Map<string, string>();

  for (const agent of workspace.agents ?? []) {
    const targetOrg = mapOrgId(agent.orgId);
    const match = existingAgents.find(
      (a) => a.id === agent.id || (a.name === agent.name && (!targetOrg || a.orgId === targetOrg)),
    );
    if (match && conflictMode !== "overwrite") {
      agentIdMap.set(agent.id, match.id);
      skipped += 1;
      continue;
    }
    try {
      let validProviderId = agent.runtimeProviderId && existingProviders.some((p) => p.id === agent.runtimeProviderId)
        ? agent.runtimeProviderId
        : undefined;
      // Declare Globally, Resolve Locally: during cross-device sync, preserve the partner's
      // declared primary engine binding via an unavailable local placeholder so Device B never
      // silently drops or downgrades the partner's cloud-declared runtime binding.
      if (!validProviderId && agent.runtimeProviderId && syncOptions) {
        try {
          const cleanId = agent.runtimeProviderId.trim();
          const lower = cleanId.toLowerCase();
          const presetGuess = (
            ["claude", "codex", "gemini", "cursor", "agy", "dsh", "copilot", "opencode", "qwen", "kimi", "aider"] as const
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
          validProviderId = placeholder.id;
        } catch {
          // If provider id is malformed, skip silently
        }
      }
      const validFallbacks = (agent.fallbackRuntimeProviderIds ?? [])
        .filter((pid) => existingProviders.some((p) => p.id === pid));
      const resolvedAgentCwd = resolveRestoredPath(agent.defaultCwd, match?.defaultCwd);
      const saved = store.workspace.upsertAgent({
        ...(match ? { id: match.id } : {}),
        ...(targetOrg ? { orgId: targetOrg } : {}),
        name: agent.name,
        ...(agent.roleTitle ? { roleTitle: agent.roleTitle } : {}),
        ...(agent.description ? { description: agent.description } : {}),
        systemPrompt: agent.systemPrompt,
        ...(validProviderId ? { runtimeProviderId: validProviderId } : {}),
        ...(validFallbacks.length ? { fallbackRuntimeProviderIds: validFallbacks } : {}),
        ...(agent.runtimeModel ? { runtimeOverride: { model: agent.runtimeModel } } : {}),
        ...(resolvedAgentCwd ? { defaultCwd: resolvedAgentCwd } : {}),
        ...(agent.workspacePolicy ? { workspacePolicy: agent.workspacePolicy } : {}),
        ...(agent.executionSafetyMode ? { executionSafetyMode: agent.executionSafetyMode } : {}),
        ...(agent.memoryMode ? { memoryMode: agent.memoryMode } : {}),
        ...(agent.mcpPolicy ? { mcpPolicy: agent.mcpPolicy } : {}),
        ...(agent.avatar ? { avatar: agent.avatar } : {}),
        ...(agent.contextRules ? { contextRules: agent.contextRules } : {}),
        ...(agent.skillIds?.length ? { skillIds: agent.skillIds } : {}),
        ...(agent.extensionIds?.length ? { extensionIds: agent.extensionIds } : {}),
        ...(typeof agent.monthlyBudgetUsd === "number" ? { monthlyBudgetUsd: agent.monthlyBudgetUsd } : {}),
      });
      agentIdMap.set(agent.id, saved.id);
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
    const match = existingProjects.find(
      (p) => p.id === proj.id || (p.name === proj.name && (!targetOrg || p.orgId === targetOrg)),
    );
    let targetProject: TaskProject | undefined = match;
    if (!match || conflictMode === "overwrite") {
      try {
        const resolvedProjCwd = resolveRestoredPath(proj.defaultCwd, match?.defaultCwd);
        const resolvedWikiDir = resolveRestoredPath(proj.wikiDir, match?.wikiDir);
        const resolvedRefPaths = preserveLocalPaths && match?.referencePaths?.length
          ? match.referencePaths
          : proj.referencePaths?.length
            ? proj.referencePaths
              .map((rp) => expandHomePath(rp, home) ?? rp)
              .filter((rp) => !preserveLocalPaths || existsSync(rp))
            : undefined;
        targetProject = store.workspace.upsertProject({
          ...(match ? { id: match.id } : {}),
          ...(targetOrg ? { orgId: targetOrg } : {}),
          name: proj.name,
          description: proj.description,
          color: proj.color,
          ...(mapAgentId(proj.defaultAgentId) ? { defaultAgentId: mapAgentId(proj.defaultAgentId) } : {}),
          ...(resolvedProjCwd ? { defaultCwd: resolvedProjCwd } : {}),
          ...(resolvedWikiDir ? { wikiDir: resolvedWikiDir } : {}),
          ...(proj.instructions ? { instructions: proj.instructions } : {}),
          ...(resolvedRefPaths?.length ? { referencePaths: resolvedRefPaths } : {}),
          ...(proj.contextUrls?.length ? { contextUrls: proj.contextUrls } : {}),
        });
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
        for (const [entryName, data] of wikiEntries) {
          const rel = entryName.slice(prefix.length);
          const target = safeJoinSubpath(wikiRoot.path, rel);
          if (!target) continue;
          const fileExists = existsSync(target);
          let localBytes: Buffer | null = null;
          if (fileExists) {
            try {
              localBytes = readFileSync(target);
              if (!isNewlyCreatedProject && localBytes.equals(data)) continue;
            } catch { /* ignore */ }
          }
          // Three-way fast-forward check: if local file still equals the previous synced remote hash,
          // only the remote device edited it -> cleanly fast-forward without creating a conflict copy!
          const prevRemoteHash = syncOptions?.previousRemoteFileHashes?.[entryName];
          const canFastForward = Boolean(
            fileExists
            && localBytes
            && prevRemoteHash
            && sha256Hex(localBytes) === prevRemoteHash,
          );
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
            }
            continue;
          }
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, data, { mode: 0o600 });
          if (fileExists && !isNewlyCreatedProject) updated.wikiFiles += 1;
          else restored.wikiFiles += 1;
        }
      }
    }
  }

  // 6. Unified Long-Term Memories (remapping agent:<oldId> -> agent:<newId>)
  const existingMemories = store.memory.list();
  const existingMemKeys = new Set(existingMemories.map((m) => `${m.scope}::${m.key.toLowerCase()}`));
  for (const mem of workspace.memories ?? []) {
    if (!mem.key?.trim() || !mem.value?.trim()) continue;
    if (CREDENTIAL_IN_MEMORY.test(`${mem.key}\n${mem.value}`)) continue;
    let targetScope = mem.scope;
    if (targetScope.startsWith("agent:")) {
      const oldId = targetScope.slice("agent:".length);
      const mapped = agentIdMap.get(oldId);
      if (mapped) targetScope = `agent:${mapped}`;
    } else if (targetScope.startsWith("project:")) {
      const oldId = targetScope.slice("project:".length);
      const mapped = projectIdMap.get(oldId);
      if (mapped) targetScope = `project:${mapped}`;
    }
    const sig = `${targetScope}::${mem.key.toLowerCase()}`;
    const alreadyExists = existingMemKeys.has(sig);
    if (alreadyExists && conflictMode !== "overwrite") {
      skipped += 1;
      continue;
    }
    try {
      store.memoryUpdate(targetScope, mem.key, mem.value, mem.source || "backup_restore");
      existingMemKeys.add(sig);
      if (alreadyExists) updated.memories += 1;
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
    if (match && conflictMode !== "overwrite") {
      playbookIdMap.set(pb.id, match.id);
      skipped += 1;
      continue;
    }
    try {
      const saved = store.workspace.upsertQuickAction({
        ...(match ? { id: match.id } : {}),
        title: pb.title,
        description: pb.description,
        kind: pb.kind,
        slashSlug: pb.slashSlug,
        defaultMode: pb.defaultMode,
        agentId: mapAgentId(pb.agentId),
        promptTemplate: pb.promptTemplate,
        autoSend: pb.autoSend,
        showInLauncher: pb.showInLauncher,
        showInContext: pb.showInContext,
        acceptsInput: pb.acceptsInput,
        pinned: pb.pinned,
        ...(pb.projectId && projectIdMap.get(pb.projectId) ? { projectId: projectIdMap.get(pb.projectId) } : {}),
      });
      playbookIdMap.set(pb.id, saved.id);
      if (match) updated.playbooks += 1;
      else restored.playbooks += 1;
    } catch {
      skipped += 1;
    }
  }

  // 8. Multi-file Micro-tools (.kltool v2 packages + optional tool data)
  const existingTools = store.workspace.listTools();
  const rootToolsDir = join(store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME);
  const rootSourcesDir = ensureToolSourcesRoot(store.dataDir);
  for (const tool of workspace.microTools ?? []) {
    const existing = existingTools.find((t) => t.slug === tool.slug);
    if (existing && conflictMode !== "overwrite") {
      skipped += 1;
      continue;
    }
    const pkgPrefix = `micro-tools/${tool.slug}/`;
    const pkgFiles = [...fileMap.entries()].filter(([k]) => k.startsWith(pkgPrefix));
    if (pkgFiles.length === 0) {
      skipped += 1;
      continue;
    }
    try {
      const sourceDir = join(rootSourcesDir, tool.slug);
      if (existsSync(sourceDir) && conflictMode === "overwrite") {
        // Keep .git if present, overwrite package files cleanly
      }
      mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
      for (const [entryName, data] of pkgFiles) {
        const rel = entryName.slice(pkgPrefix.length);
        const target = safeJoinSubpath(sourceDir, rel);
        if (!target) continue;
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, data, { mode: 0o600 });
      }
      const mappedProjectId = tool.projectId ? projectIdMap.get(tool.projectId) : undefined;
      const imported = importMicroToolPackage(
        sourceDir,
        rootToolsDir,
        tool.sourceKind === "agent_authored" ? "agent_authored" : "community_package",
      );
      store.workspace.upsertTool({
        ...imported,
        ...(tool.scopeMode ? { scopeMode: tool.scopeMode } : {}),
        ...(mappedProjectId ? { projectId: mappedProjectId } : {}),
        showInLauncher: tool.showInLauncher,
        enabled: tool.enabled,
      });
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
      warnings.push(`恢复微工具「${tool.slug}」失败：${err instanceof Error ? err.message : String(err)}`);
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
        ...(mapAgentId(sched.targetAgentId) ? { targetAgentId: mapAgentId(sched.targetAgentId) } : {}),
        ...(sched.playbookId && playbookIdMap.get(sched.playbookId) ? { playbookId: playbookIdMap.get(sched.playbookId) } : {}),
        ...(sched.toolId ? { toolId: sched.toolId } : {}),
        ...(sched.toolInputJson ? { toolInputJson: sched.toolInputJson } : {}),
        ...(sched.toolGateMode ? { toolGateMode: sched.toolGateMode } : {}),
        ...(sched.onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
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
        ...(mapAgentId(watcher.targetAgentId) ? { targetAgentId: mapAgentId(watcher.targetAgentId) } : {}),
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
        ...(mapAgentId(gh.targetAgentId) ? { targetAgentId: mapAgentId(gh.targetAgentId) } : {}),
      }, Date.now());
      if (disableIncomingAutomations || !gh.enabled) store.background.setGitHubWatcherEnabled(created.id, false, Date.now());
      restored.githubWatchers += 1;
    } catch {
      skipped += 1;
    }
  }

  // 13. Browser Library (stored into workspace setting for frontend hydration)
  if (workspace.browserLibrary) {
    store.workspace.setWorkspaceSettingJson("browser_library_backup", workspace.browserLibrary);
    const bookmarks = (workspace.browserLibrary as { bookmarks?: unknown[] }).bookmarks;
    restored.browserBookmarks = Array.isArray(bookmarks) ? bookmarks.length : 0;
  }

  // 14. Decrypted credentials restore via host keychain callback
  if (decryptedSecrets.length > 0 && input.secretCallbacks?.restoreSecrets) {
    try {
      restored.encryptedSecrets = await input.secretCallbacks.restoreSecrets(decryptedSecrets);
    } catch (err) {
      warnings.push(`部分凭据写回系统钥匙串失败：${err instanceof Error ? err.message : String(err)}`);
    }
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
