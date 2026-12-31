import { sha256Hex } from "./ktool-zip.ts";

export type SyncConflictEntityType =
  | "agent"
  | "project"
  | "memory"
  | "playbook"
  | "mcp_server"
  | "skill"
  | "micro_tool"
  | "wiki_file";

export interface SyncConflictFieldDiff {
  field: string;
  label: string;
  localPreview: string;
  remotePreview: string;
}

export interface SyncConflictRecord {
  id: string;
  entityType: SyncConflictEntityType;
  /** Local entity ID (or canonical key like `scope::key` for memory, slug for skill/tool, relative path for wiki_file). */
  entityId: string;
  /** Logical match key used for causal resolution propagation across devices (independent of per-device UUID). */
  logicalKey: string;
  entityName: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  detectedAt: number;
  baseHash?: string;
  localHash: string;
  remoteHash: string;
  diffs: SyncConflictFieldDiff[];
  canKeepBoth: boolean;
  /** Sanitized incoming payload snapshot used if the user chooses "采用远端" or "两边都保留". */
  remotePayload: Record<string, unknown>;
  /** Extra file blobs (base64) for multi-file skill / micro-tool conflicts. */
  remoteFiles?: Record<string, string>;
  /** For wiki_file conflicts: absolute path of local original file and generated .conflict-* file. */
  wikiLocalPath?: string;
  wikiConflictPath?: string;
}

export interface SyncConflictResolutionRecord {
  logicalKey: string;
  entityType: SyncConflictEntityType;
  supersededHashes: string[];
  winningHash: string;
  resolvedAt: number;
  resolvedByDeviceId: string;
}

export type SyncThreeWayDecision =
  | "identical"
  | "fast_forward_remote"
  | "keep_local"
  | "conflict";

export interface SyncThreeWayContext {
  sourceDeviceId: string;
  sourceDeviceName: string;
  /** Entity baseline hashes last agreed upon for this sync scope, keyed by `logicalKey`. */
  baselines: Record<string, string>;
  /** Hashes previously pushed by THIS device for each `logicalKey`, preventing false echo conflicts. */
  selfPushedHashes: Record<string, string[]>;
  /** Causal resolutions merged from local & peer devices, keyed by `logicalKey`. */
  resolutions: Record<string, SyncConflictResolutionRecord>;
  /** Mutable collector populated during restore for newly detected conflicts. */
  detectedConflicts: SyncConflictRecord[];
  /** Mutable collector populated during restore for entities whose local & remote converged. */
  convergedLogicalKeys: Set<string>;
}

/**
 * Deterministic canonical JSON serialization (recursively sorts object keys and omits undefined)
 * so identical logical entities always yield the exact same SHA-256 fingerprint across devices.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJsonStringify(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(record[k])}`).join(",")}}`;
}

export function hashCanonicalObject(value: unknown): string {
  return sha256Hex(Buffer.from(canonicalJsonStringify(value), "utf8"));
}

function normStr(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function normStrArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return [...new Set(val.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim()))].sort();
}

export function logicalKeyForAgent(
  name: string,
  opts?: { isPrimary?: boolean; organizationName?: string },
): string {
  if (opts?.isPrimary) {
    const scope = opts.organizationName?.trim().toLowerCase();
    return scope ? `agent::primary:${scope}` : "agent::primary";
  }
  return `agent::name:${name.trim().toLowerCase()}`;
}

export function logicalKeyForProject(name: string, spaceKey?: string): string {
  const cleanSpaceKey = typeof spaceKey === "string" ? spaceKey.trim().toLowerCase() : "";
  if (cleanSpaceKey) {
    return `project::space:${cleanSpaceKey}`;
  }
  return `project::name:${name.trim().toLowerCase()}`;
}

export function logicalKeyForMemory(scope: string, key: string): string {
  return `memory::${scope.trim().toLowerCase()}::${key.trim().toLowerCase()}`;
}

export function logicalKeyForPlaybook(slashSlug: string | undefined, title: string): string {
  const cleanSlug = slashSlug?.trim().toLowerCase();
  return cleanSlug ? `playbook::slug:${cleanSlug}` : `playbook::title:${title.trim().toLowerCase()}`;
}

export function logicalKeyForMcpServer(name: string): string {
  return `mcp_server::name:${name.trim().toLowerCase()}`;
}

export function logicalKeyForSkill(skillId: string): string {
  return `skill::id:${skillId.trim().toLowerCase()}`;
}

export function logicalKeyForMicroTool(slug: string): string {
  return `micro_tool::slug:${slug.trim().toLowerCase()}`;
}

export function logicalKeyForWikiFile(projectName: string, relPath: string, spaceKey?: string): string {
  const normRel = relPath.replace(/\\/g, "/");
  const cleanSpaceKey = typeof spaceKey === "string" ? spaceKey.trim().toLowerCase() : "";
  if (cleanSpaceKey) {
    return `wiki_file::space:${cleanSpaceKey}::${normRel}`;
  }
  return `wiki_file::${projectName.trim().toLowerCase()}::${normRel}`;
}

// ---------------------------------------------------------------------------
// Per-entity canonical projections (machine-local paths & UUIDs excluded!)
// ---------------------------------------------------------------------------

export function canonicalPrimaryPartnerProjection(agent: {
  canonicalId?: string;
  name?: string;
  description?: string;
  systemPrompt?: string;
  avatar?: unknown;
}): Record<string, unknown> {
  return {
    canonicalId: normStr(agent.canonicalId),
    name: normStr(agent.name),
    description: normStr(agent.description),
    systemPrompt: normStr(agent.systemPrompt),
    avatar: agent.avatar ?? null,
  };
}

export function canonicalAgentProjection(agent: {
  name?: string;
  roleTitle?: string;
  description?: string;
  systemPrompt?: string;
  runtimeProviderId?: string;
  runtimeModel?: string;
  runtimeReasoningEffort?: string;
  runtimeOverride?: {
    model?: string;
    reasoningEffort?: string;
  };
  workspacePolicy?: unknown;
  executionSafetyMode?: string;
  memoryMode?: string;
  mcpPolicy?: unknown;
  avatar?: unknown;
  contextRules?: unknown;
  skillIds?: string[];
  extensionIds?: string[];
  monthlyBudgetUsd?: number;
}): Record<string, unknown> {
  const runtimeReasoningEffort = normStr(agent.runtimeReasoningEffort ?? agent.runtimeOverride?.reasoningEffort);
  return {
    name: normStr(agent.name),
    roleTitle: normStr(agent.roleTitle),
    description: normStr(agent.description),
    systemPrompt: normStr(agent.systemPrompt),
    runtimeProviderId: normStr(agent.runtimeProviderId),
    runtimeModel: normStr(agent.runtimeModel ?? agent.runtimeOverride?.model),
    ...(runtimeReasoningEffort ? { runtimeReasoningEffort } : {}),
    workspacePolicy: agent.workspacePolicy ?? null,
    executionSafetyMode: normStr(agent.executionSafetyMode),
    memoryMode: normStr(agent.memoryMode),
    mcpPolicy: agent.mcpPolicy ?? null,
    avatar: agent.avatar ?? null,
    contextRules: agent.contextRules ?? null,
    skillIds: normStrArray(agent.skillIds),
    extensionIds: normStrArray(agent.extensionIds),
    monthlyBudgetUsd: typeof agent.monthlyBudgetUsd === "number" ? agent.monthlyBudgetUsd : null,
  };
}

export function canonicalProjectProjection(proj: {
  spaceKey?: string;
  name?: string;
  description?: string;
  color?: string;
  instructions?: string;
  contextUrls?: string[];
  skillIds?: string[];
}): Record<string, unknown> {
  const spaceKey = normStr(proj.spaceKey).toLowerCase();
  const skillIds = normStrArray(proj.skillIds);
  return {
    ...(spaceKey ? { spaceKey } : {}),
    name: normStr(proj.name),
    description: normStr(proj.description),
    color: normStr(proj.color),
    instructions: normStr(proj.instructions),
    contextUrls: normStrArray(proj.contextUrls),
    ...(skillIds.length > 0 ? { skillIds } : {}),
  };
}

export function canonicalMemoryProjection(mem: {
  scope?: string;
  key?: string;
  value?: string;
}): Record<string, unknown> {
  return {
    scope: normStr(mem.scope).toLowerCase(),
    key: normStr(mem.key),
    value: normStr(mem.value),
  };
}

export function canonicalPlaybookProjection(pb: {
  title?: string;
  description?: string;
  kind?: string;
  slashSlug?: string;
  defaultMode?: string;
  promptTemplate?: string;
  autoSend?: boolean;
  showInLauncher?: boolean;
  showInContext?: boolean;
  acceptsInput?: string;
  pinned?: boolean;
}): Record<string, unknown> {
  return {
    title: normStr(pb.title),
    description: normStr(pb.description),
    kind: normStr(pb.kind),
    slashSlug: normStr(pb.slashSlug),
    defaultMode: normStr(pb.defaultMode),
    promptTemplate: normStr(pb.promptTemplate),
    autoSend: Boolean(pb.autoSend),
    showInLauncher: Boolean(pb.showInLauncher),
    showInContext: Boolean(pb.showInContext),
    acceptsInput: normStr(pb.acceptsInput),
    pinned: Boolean(pb.pinned),
  };
}

export function canonicalMcpServerProjection(server: {
  name?: string;
  transport?: string;
  command?: string;
  args?: string[];
  url?: string;
  requireApprovalOnWrite?: boolean;
  enabled?: boolean;
}): Record<string, unknown> {
  return {
    name: normStr(server.name),
    transport: normStr(server.transport),
    command: normStr(server.command),
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    url: normStr(server.url),
    requireApprovalOnWrite: Boolean(server.requireApprovalOnWrite),
    enabled: Boolean(server.enabled),
  };
}

export function canonicalSkillProjection(skill: {
  id?: string;
  name?: string;
  description?: string;
  instructions?: string;
  enabled?: boolean;
  spaceKey?: string | null;
  packageFileHashes?: Record<string, string>;
}): Record<string, unknown> {
  const cleanSpaceKey = normStr(skill.spaceKey).toLowerCase();
  return {
    id: normStr(skill.id),
    name: normStr(skill.name),
    description: normStr(skill.description),
    instructions: normStr(skill.instructions),
    enabled: Boolean(skill.enabled),
    ...(cleanSpaceKey ? { spaceKey: cleanSpaceKey } : {}),
    ...(skill.packageFileHashes ? { packageFileHashes: skill.packageFileHashes } : {}),
  };
}

export function canonicalMicroToolProjection(tool: {
  slug?: string;
  title?: string;
  description?: string;
  version?: string;
  scopeMode?: string;
  permissions?: string[];
  showInLauncher?: boolean;
  enabled?: boolean;
  packageFileHashes?: Record<string, string>;
}): Record<string, unknown> {
  return {
    slug: normStr(tool.slug),
    title: normStr(tool.title),
    description: normStr(tool.description),
    version: normStr(tool.version),
    scopeMode: "global",
    permissions: normStrArray(tool.permissions),
    showInLauncher: Boolean(tool.showInLauncher),
    enabled: Boolean(tool.enabled),
    ...(tool.packageFileHashes ? { packageFileHashes: tool.packageFileHashes } : {}),
  };
}

/**
 * Pure three-way merge evaluator with causal resolution support.
 *
 * - Identical hashes -> `identical`
 * - Remote explicitly superseded our current `localHash` (causal resolution) -> `fast_forward_remote`
 * - Local already explicitly superseded `remoteHash` -> `keep_local`
 * - `localHash === baseHash` (only remote edited) -> `fast_forward_remote`
 * - `remoteHash === baseHash` (only local edited) -> `keep_local`
 * - Both diverged from `baseHash` (or first-time join with no `baseHash` and different contents) -> `conflict`
 */
export function evaluateThreeWayMerge(params: {
  localHash: string;
  remoteHash: string;
  baseHash?: string;
  selfPushedHashes?: string[];
  resolution?: SyncConflictResolutionRecord;
}): SyncThreeWayDecision {
  const { localHash, remoteHash, baseHash, selfPushedHashes, resolution } = params;
  if (localHash === remoteHash) return "identical";

  if (resolution) {
    // Peer (or previous resolution) explicitly resolved a conflict where our current localHash was superseded
    if (resolution.winningHash === remoteHash && resolution.supersededHashes.includes(localHash)) {
      return "fast_forward_remote";
    }
    // We already explicitly chose to keep our current localHash over this exact remoteHash
    if (resolution.winningHash === localHash && resolution.supersededHashes.includes(remoteHash)) {
      return "keep_local";
    }
  }

  if (baseHash && localHash === baseHash && remoteHash !== baseHash) {
    return "fast_forward_remote";
  }
  if (baseHash && remoteHash === baseHash && localHash !== baseHash) {
    return "keep_local";
  }
  // If remote is echoing back an older revision that THIS device itself previously pushed,
  // our current localHash is strictly a newer descendant -> keep local without false conflict!
  if (selfPushedHashes && selfPushedHashes.includes(remoteHash)) {
    return "keep_local";
  }
  return "conflict";
}

function previewValue(val: unknown, maxLen = 220): string {
  if (val === null || val === undefined || val === "") return "（空）";
  if (typeof val === "boolean") return val ? "开启" : "关闭";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") {
    const clean = val.trim();
    if (!clean) return "（空）";
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return "（无）";
    const joined = val.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("、");
    return joined.length > maxLen ? `${joined.slice(0, maxLen)}…` : joined;
  }
  const s = JSON.stringify(val);
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

const FIELD_LABELS: Record<string, string> = {
  name: "名称",
  title: "标题",
  roleTitle: "职位头衔",
  description: "简介",
  systemPrompt: "系统提示词",
  runtimeProviderId: "绑定引擎",
  runtimeModel: "模型设置",
  executionSafetyMode: "执行安全等级",
  memoryMode: "记忆模式",
  skillIds: "绑定技能",
  extensionIds: "绑定扩展",
  monthlyBudgetUsd: "月度预算",
  color: "颜色标签",
  spaceKey: "空间稳定键",
  instructions: "项目指令 / 说明",
  contextUrls: "参考链接",
  value: "记忆内容",
  slashSlug: "斜杠指令",
  promptTemplate: "剧本提示词模板",
  defaultMode: "默认执行模式",
  autoSend: "自动发送",
  pinned: "置顶",
  transport: "传输方式",
  command: "执行命令",
  args: "启动参数",
  url: "服务地址",
  requireApprovalOnWrite: "写入需审批",
  enabled: "启用状态",
  version: "版本号",
  permissions: "权限声明",
  packageFileHashes: "代码文件内容",
  content: "文件内容",
};

export function buildFieldDiffs(
  localProj: Record<string, unknown>,
  remoteProj: Record<string, unknown>,
  maxFields = 8,
): SyncConflictFieldDiff[] {
  const keys = Array.from(new Set([...Object.keys(localProj), ...Object.keys(remoteProj)]));
  const diffs: SyncConflictFieldDiff[] = [];
  for (const field of keys) {
    const a = canonicalJsonStringify(localProj[field]);
    const b = canonicalJsonStringify(remoteProj[field]);
    if (a === b) continue;
    diffs.push({
      field,
      label: FIELD_LABELS[field] ?? field,
      localPreview: previewValue(localProj[field]),
      remotePreview: previewValue(remoteProj[field]),
    });
    if (diffs.length >= maxFields) break;
  }
  return diffs;
}

/**
 * Lossless union merge for BrowserLibraryState (`bookmarks`, `quickSites`, `history`, `prefs`)
 * so two devices with independent bookmarks/sites never overwrite each other on sync.
 */
export function mergeBrowserLibraryPayloads(
  localRaw: Record<string, unknown> | null | undefined,
  incomingRaw: Record<string, unknown> | null | undefined,
  mode: "merge" | "overwrite" = "merge",
): Record<string, unknown> | null {
  if (!incomingRaw && !localRaw) return null;
  if (!localRaw || mode === "overwrite") return incomingRaw ? { ...incomingRaw } : null;
  if (!incomingRaw) return { ...localRaw };

  const normalizeUrl = (raw: unknown): string => {
    if (typeof raw !== "string") return "";
    return raw.trim().replace(/\/+$/, "").toLowerCase();
  };

  // 1. Bookmarks: union by normalized URL (fallback id)
  const localBookmarks = Array.isArray(localRaw.bookmarks) ? (localRaw.bookmarks as Array<Record<string, unknown>>) : [];
  const incomingBookmarks = Array.isArray(incomingRaw.bookmarks) ? (incomingRaw.bookmarks as Array<Record<string, unknown>>) : [];
  const bookmarkByKey = new Map<string, Record<string, unknown>>();
  for (const bm of localBookmarks) {
    const k = normalizeUrl(bm?.url) || String(bm?.id ?? "");
    if (!k) continue;
    bookmarkByKey.set(k, { ...bm });
  }
  for (const bm of incomingBookmarks) {
    const k = normalizeUrl(bm?.url) || String(bm?.id ?? "");
    if (!k) continue;
    const prev = bookmarkByKey.get(k);
    if (!prev) {
      bookmarkByKey.set(k, { ...bm });
    } else {
      const prevAdded = Number(prev.addedAt) || 0;
      const nextAdded = Number(bm.addedAt) || 0;
      const prevFolder = Array.isArray(prev.folderPath) ? prev.folderPath : [];
      const nextFolder = Array.isArray(bm.folderPath) ? bm.folderPath : [];
      bookmarkByKey.set(k, {
        ...prev,
        ...(nextAdded > prevAdded && typeof bm.title === "string" && bm.title.trim() ? { title: bm.title } : {}),
        ...(prevFolder.length === 0 && nextFolder.length > 0 ? { folderPath: nextFolder } : {}),
        addedAt: Math.max(prevAdded, nextAdded),
      });
    }
  }

  // 2. Quick sites: union by normalized URL (fallback id)
  const localSites = Array.isArray(localRaw.quickSites) ? (localRaw.quickSites as Array<Record<string, unknown>>) : [];
  const incomingSites = Array.isArray(incomingRaw.quickSites) ? (incomingRaw.quickSites as Array<Record<string, unknown>>) : [];
  const siteByKey = new Map<string, Record<string, unknown>>();
  for (const site of [...localSites, ...incomingSites]) {
    const k = normalizeUrl(site?.url) || String(site?.id ?? "");
    if (!k || siteByKey.has(k)) continue;
    siteByKey.set(k, { ...site });
  }

  // 3. History: union by normalized URL, keeping latest visit & highest count, capped at 500
  const localHistory = Array.isArray(localRaw.history) ? (localRaw.history as Array<Record<string, unknown>>) : [];
  const incomingHistory = Array.isArray(incomingRaw.history) ? (incomingRaw.history as Array<Record<string, unknown>>) : [];
  const historyByUrl = new Map<string, Record<string, unknown>>();
  for (const item of [...localHistory, ...incomingHistory]) {
    const k = normalizeUrl(item?.url);
    if (!k) continue;
    const prev = historyByUrl.get(k);
    if (!prev) {
      historyByUrl.set(k, { ...item });
    } else {
      historyByUrl.set(k, {
        ...prev,
        title: (Number(item.lastVisitAt) || 0) >= (Number(prev.lastVisitAt) || 0) && item.title ? item.title : prev.title,
        visitCount: Math.max(Number(prev.visitCount) || 0, Number(item.visitCount) || 0),
        lastVisitAt: Math.max(Number(prev.lastVisitAt) || 0, Number(item.lastVisitAt) || 0),
      });
    }
  }
  const mergedHistory = [...historyByUrl.values()]
    .sort((a, b) => (Number(b.lastVisitAt) || 0) - (Number(a.lastVisitAt) || 0))
    .slice(0, 500);

  // 4. Prefs: preserve local preferences when present, fill missing keys from incoming
  const localPrefs = localRaw.prefs && typeof localRaw.prefs === "object" ? (localRaw.prefs as Record<string, unknown>) : {};
  const incomingPrefs = incomingRaw.prefs && typeof incomingRaw.prefs === "object" ? (incomingRaw.prefs as Record<string, unknown>) : {};

  return {
    ...incomingRaw,
    ...localRaw,
    quickSites: [...siteByKey.values()],
    quickSitesCustomized: Boolean(localRaw.quickSitesCustomized || incomingRaw.quickSitesCustomized),
    bookmarks: [...bookmarkByKey.values()],
    history: mergedHistory,
    prefs: { ...incomingPrefs, ...localPrefs },
  };
}
