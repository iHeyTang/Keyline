import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import { normalizeMemoryName } from "./memory-scope.ts";
import type {
  AgentProfile,
  ConnectorTrustScope,
  Memory,
  RuntimeProviderRecord,
  TaskProject,
} from "./protocol.ts";
import { evaluateMemoryWriteInProjectContext } from "./memory-write-guard.ts";
import { findRuntimeCatalogEntry } from "./runtime-catalog.ts";

const memoryWordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
const COMMON_QUERY_WORDS = new Set([
  "我", "你", "的", "了", "帮我", "一下", "我的", "什么", "怎么", "可以", "请问", "现在",
  "the", "and", "for", "with", "what", "when", "where", "please", "this", "that", "your",
]);

function queryRelevanceScore(item: Memory, query: string): number {
  const cleanQuery = normalizeMemoryName(query);
  if (!cleanQuery) return 0;
  const hay = normalizeMemoryName(`${item.key.replaceAll("_", " ")} ${item.value}`);
  let score = hay.includes(cleanQuery) ? 8 : 0;
  const terms = new Set<string>();
  for (const { segment, isWordLike } of memoryWordSegmenter.segment(cleanQuery)) {
    if (isWordLike && (segment.length > 1 || /\d/.test(segment)) && !COMMON_QUERY_WORDS.has(segment)) {
      terms.add(segment);
    }
  }
  for (const term of terms) {
    if (hay.includes(term)) score += 2;
  }
  if (item.kind === "rule" || item.kind === "constraint" || item.kind === "preference") {
    score += 1;
  }
  return score;
}

export const MEMORY_UPDATES_FILENAME = "memory-updates.json";

const MAX_INJECTED_MEMORIES = 24;
const MAX_INJECTED_MEMORY_CHARS = 3_200;
function promptBudget(compact?: boolean) {
  return compact
    ? { items: 6, chars: 800 }
    : { items: MAX_INJECTED_MEMORIES, chars: MAX_INJECTED_MEMORY_CHARS };
}
const MAX_MEMORY_VALUE_CHARS = 900;
const MAX_MEMORY_KEY_CHARS = 120;
const MAX_MEMORY_UPDATES_FILE_BYTES = 64 * 1024;
const MAX_MEMORY_UPDATES_PER_RUN = 12;

export function providerSupportsKeylineMcp(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "kind" | "name" | "command"> | null,
): boolean {
  if (!provider) return false;
  if (provider.kind === "acp_local") return true;
  return findRuntimeCatalogEntry(provider)?.supportsMcp === true;
}

export function resolveReadableMemoryScopes(
  agent: Pick<AgentProfile, "id" | "memoryMode">,
  channelId: string,
  trustScope: ConnectorTrustScope = "owner",
): Set<string> {
  const allowed = new Set<string>([`agent:${agent.id}`, `channel:${channelId}`]);
  // Global memory contains cross-organization owner preferences & personal context:
  // only expose it inside owner-trusted sessions (never in group chats or non-owner external sessions).
  if (agent.memoryMode !== "private_only" && trustScope === "owner") {
    allowed.add("global");
  }
  return allowed;
}

export type WritableMemoryScopeResult =
  | { allowed: true; scope: string; downgradedFromGlobal: boolean }
  | { allowed: false; reason: string };

export function resolveWritableMemoryScope(
  agent: Pick<AgentProfile, "id" | "memoryMode" | "mcpPolicy">,
  channelId: string,
  requestedScope: unknown,
  trustScope: ConnectorTrustScope = "owner",
): WritableMemoryScopeResult {
  if (trustScope !== "owner") {
    return { allowed: false, reason: "外部非本人会话禁止修改或写入长期记忆。" };
  }
  if (!agent.mcpPolicy?.memoryWrite) {
    return { allowed: false, reason: "当前伙伴未开启长期记忆写入权限。" };
  }
  const normalized = typeof requestedScope === "string" ? requestedScope.trim().toLowerCase() : "";
  if (normalized === "channel") {
    return { allowed: true, scope: `channel:${channelId}`, downgradedFromGlobal: false };
  }
  if (normalized === "global") {
    if (agent.memoryMode === "shared_global") {
      return { allowed: true, scope: "global", downgradedFromGlobal: false };
    }
    return { allowed: true, scope: `agent:${agent.id}`, downgradedFromGlobal: true };
  }
  return { allowed: true, scope: `agent:${agent.id}`, downgradedFromGlobal: false };
}

export type ForgettableMemoryScopeResult =
  | { allowed: true; scopes: string[] }
  | { allowed: false; reason: string };

export function resolveForgettableMemoryScopes(
  agent: Pick<AgentProfile, "id" | "memoryMode" | "mcpPolicy">,
  channelId: string,
  requestedScope: unknown,
  trustScope: ConnectorTrustScope = "owner",
): ForgettableMemoryScopeResult {
  if (trustScope !== "owner") {
    return { allowed: false, reason: "外部非本人会话禁止删除长期记忆。" };
  }
  if (!agent.mcpPolicy?.memoryWrite) {
    return { allowed: false, reason: "当前伙伴未开启长期记忆写入权限。" };
  }
  const normalized = typeof requestedScope === "string" ? requestedScope.trim().toLowerCase() : "";
  if (normalized === "channel") {
    return { allowed: true, scopes: [`channel:${channelId}`] };
  }
  if (normalized === "agent") {
    return { allowed: true, scopes: [`agent:${agent.id}`] };
  }
  if (normalized === "global") {
    if (agent.memoryMode !== "shared_global") {
      return { allowed: false, reason: "当前伙伴记忆模式不允许删除全局共享记忆。" };
    }
    return { allowed: true, scopes: ["global"] };
  }
  const candidates = [`agent:${agent.id}`, `channel:${channelId}`];
  if (agent.memoryMode === "shared_global") candidates.push("global");
  return { allowed: true, scopes: candidates };
}

function compactSingleLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatScopeLabel(scope: string, agentId: string, channelId: string): string {
  if (scope === "global") return "全局共享";
  if (scope === `agent:${agentId}`) return "伙伴私有";
  if (scope === `channel:${channelId}`) return "当前频道";
  return scope;
}

export function buildUnifiedMemoryPrompt(options: {
  agent: AgentProfile;
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "kind" | "name" | "command">;
  channelId: string;
  trustScope: ConnectorTrustScope;
  memories: readonly Memory[];
  memoryUpdatesPath: string;
  query?: string;
  /**
   * When true, renders memories in deterministic scope/timestamp/key order independent of per-turn
   * `query` so session-level developer/system instructions stay byte-for-byte cache-stable.
   * Overflow query-matched memories can be injected into per-turn context via `buildTurnRelevantMemoryHint`.
   */
  stableOrder?: boolean;
  compact?: boolean;
}): string[] {
  const { agent, provider, channelId, trustScope, memories, memoryUpdatesPath, query = "", stableOrder = false } = options;
  const budget = promptBudget(options.compact);
  const canRead = agent.mcpPolicy?.memoryRead !== false;
  const canWrite = Boolean(agent.mcpPolicy?.memoryWrite) && trustScope === "owner";
  if (!canRead && !canWrite) return [];

  const supportsMcp = providerSupportsKeylineMcp(provider);
  const lines: string[] = ["【Keyline 统一长期记忆（跨引擎 / 跨渠道共享）】"];

  if (canRead) {
    const allowedScopes = resolveReadableMemoryScopes(agent, channelId, trustScope);
    const scopeRank = (scope: string) =>
      scope === "global" ? 0 : scope === `agent:${agent.id}` ? 1 : 2;
    const filtered = memories
      .filter((item) => allowedScopes.has(item.scope) && item.key.trim() && item.value.trim())
      .map((item) => ({ item, score: (!stableOrder && query) ? queryRelevanceScore(item, query) : 0 }))
      .sort((a, b) => (
        (b.score - a.score)
        || (scopeRank(a.item.scope) - scopeRank(b.item.scope))
        || (b.item.updatedAt - a.item.updatedAt)
        || a.item.key.localeCompare(b.item.key)
      ))
      .map(({ item }) => item);

    const rendered: string[] = [];
    let usedChars = 0;
    for (const item of filtered) {
      if (rendered.length >= budget.items) break;
      const scopeTag = formatScopeLabel(item.scope, agent.id, channelId);
      const entry = `- [${scopeTag}] ${compactSingleLine(item.key, 80)}: ${compactSingleLine(item.value, 220)}`;
      if (usedChars + entry.length > budget.chars) break;
      rendered.push(entry);
      usedChars += entry.length + 1;
    }

    if (rendered.length > 0) {
      lines.push("已加载的统一长期记忆（切换引擎、切换伙伴或跨飞书/钉钉/桌面渠道均共享）：");
      lines.push(...rendered);
      if (filtered.length > rendered.length && supportsMcp) {
        lines.push(`（另有 ${filtered.length - rendered.length} 条历史记忆，可按需调用 \`memory_search\` 检索。）`);
      }
    } else if (canWrite) {
      lines.push("当前尚无已保存的统一长期记忆。");
    }
  }

  if (canWrite) {
    const scopeHint = agent.memoryMode === "shared_global"
      ? "跨伙伴通用的用户偏好/全局事实用 `scope: \"global\"`，仅当前伙伴相关的经验用 `scope: \"agent\"`，仅当前会话相关的用 `scope: \"channel\"`。"
      : agent.memoryMode === "read_global_write_private"
        ? "写入会自动存入当前伙伴的私有长期记忆（`scope: \"agent\"`，跨桌面与飞书/钉钉共享），或指定 `scope: \"channel\"`。"
        : "当前伙伴为纯私有记忆模式，仅读写当前伙伴私有长期记忆（`scope: \"agent\"`）。";

    if (supportsMcp) {
      lines.push(
        "【记忆自主沉淀规则与三层边界】",
        "- **只存跨项目通用的个人偏好、沟通风格、身份背景或岗位通用方法论**，由你在本轮顺手调用 `memory_write({ action: \"save\", scope, key, value })` 提炼写入 Keyline 统一记忆（不要只写入 `~/.codex/memories/`、`~/.claude/` 等单个 CLI 的本地私有文件）。",
        "- **严禁将特定项目的仓库目录、接口路径、表结构、架构方案或业务决策写入跨项目记忆**：这类项目专属知识必须用 `project_wiki_write` 写入当前项目资料库。",
        "- **冲突仲裁铁律**：若已加载的个人记忆与当前项目资料库（最新版）冲突，**无条件以项目资料库为准**，并调用 `memory_write({ action: \"forget\", scope, key })` 清理过期/错放条目。",
        `- ${scopeHint}`,
        "- 严禁将密钥、Token、密码或一次性临时闲聊写入长期记忆；写入记忆后保持回复自然，不必刻意汇报内部工具调用细节（除非用户明确要求「记住/忘记」）。",
      );
    } else {
      lines.push(
        "【记忆自主沉淀规则（文件同步通道）】",
        `- 当用户在对话中透露可长期复用的个人偏好、常用仓库/目录路径、固定工作流、身份背景，或纠正你之前的做法时，请将精炼后的记忆变更以 UTF-8 JSON 数组写入 \`${memoryUpdatesPath}\`（不要只保存在单个 CLI 私有目录中），本轮结束后 Keyline 会自动校验并同步至统一长期记忆库。`,
        '- JSON 格式示例：`[{"op":"save","scope":"agent","key":"简短标识","value":"精炼内容"},{"op":"forget","scope":"agent","key":"过时标识"}]`（仅在确实有新增、更新或遗忘时才创建该文件）。',
        `- ${scopeHint}`,
        "- 严禁将密钥、Token、密码或一次性临时闲聊写入长期记忆。",
      );
    }
  } else if (trustScope !== "owner") {
    lines.push("- 当前为外部非本人信任域会话（含群聊与同事私聊），已自动隔离主人的全局个人记忆，仅加载当前伙伴私有记忆与当前频道记忆（只读），严禁泄露私密信息或写入/修改记忆。");
  }

  return lines;
}

/**
 * Surfaces query-relevant memories that overflowed the stable system-level memory cap so
 * per-turn relevance is preserved inside `turnContext` without mutating `developerInstructions`.
 */
export function buildTurnRelevantMemoryHint(options: {
  agent: AgentProfile;
  channelId: string;
  trustScope: ConnectorTrustScope;
  memories: readonly Memory[];
  query?: string;
  maxExtra?: number;
  compact?: boolean;
}): string | undefined {
  const budget = promptBudget(options.compact);
  const { agent, channelId, trustScope, memories, query = "", maxExtra = 6 } = options;
  if (agent.mcpPolicy?.memoryRead === false || !query.trim()) return undefined;
  const allowedScopes = resolveReadableMemoryScopes(agent, channelId, trustScope);
  const scopeRank = (scope: string) =>
    scope === "global" ? 0 : scope === `agent:${agent.id}` ? 1 : 2;
  const baseSorted = memories
    .filter((item) => allowedScopes.has(item.scope) && item.key.trim() && item.value.trim())
    .sort((a, b) => (
      (scopeRank(a.scope) - scopeRank(b.scope))
      || (b.updatedAt - a.updatedAt)
      || a.key.localeCompare(b.key)
    ));
  const includedIds = new Set<string>();
  let usedChars = 0;
  for (const item of baseSorted) {
    if (includedIds.size >= budget.items) break;
    const scopeTag = formatScopeLabel(item.scope, agent.id, channelId);
    const entry = `- [${scopeTag}] ${compactSingleLine(item.key, 80)}: ${compactSingleLine(item.value, 220)}`;
    if (usedChars + entry.length > budget.chars) break;
    includedIds.add(`${item.scope}\0${item.key}`);
    usedChars += entry.length + 1;
  }
  const overflowHits = baseSorted
    .filter((item) => !includedIds.has(`${item.scope}\0${item.key}`))
    .map((item) => ({ item, score: queryRelevanceScore(item, query) }))
    .filter(({ score }) => score >= 2)
    .sort((a, b) => (b.score - a.score) || (b.item.updatedAt - a.item.updatedAt))
    .slice(0, maxExtra);
  if (overflowHits.length === 0) return undefined;
  const lines = ["【本轮相关补充记忆】"];
  for (const { item } of overflowHits) {
    const scopeTag = formatScopeLabel(item.scope, agent.id, channelId);
    lines.push(`- [${scopeTag}] ${compactSingleLine(item.key, 80)}: ${compactSingleLine(item.value, 220)}`);
  }
  return lines.join("\n");
}

export interface MemoryUpdatesStore {
  memoryUpdate(scope: string, key: string, value: string, source: string): unknown;
  memoryDelete(scope: string, key: string): boolean;
}

export interface ApplyMemoryUpdatesResult {
  applied: number;
  forgotten: number;
  rejected: number;
}

export function applyCliMemoryUpdatesFile(options: {
  filePath: string;
  agent: AgentProfile;
  channelId: string;
  trustScope: ConnectorTrustScope;
  store: MemoryUpdatesStore;
  project?: Pick<TaskProject, "id" | "name" | "slug" | "defaultCwd" | "wikiDir">;
  orgWorkspaceDir?: string;
}): ApplyMemoryUpdatesResult {
  const { filePath, agent, channelId, trustScope, store, project, orgWorkspaceDir } = options;
  if (!existsSync(filePath)) return { applied: 0, forgotten: 0, rejected: 0 };

  let raw = "";
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_MEMORY_UPDATES_FILE_BYTES) {
      return { applied: 0, forgotten: 0, rejected: info.size > 0 ? 1 : 0 };
    }
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { applied: 0, forgotten: 0, rejected: 1 };
  } finally {
    try { unlinkSync(filePath); } catch { /* ignore */ }
  }

  if (trustScope !== "owner" || !agent.mcpPolicy?.memoryWrite) {
    return { applied: 0, forgotten: 0, rejected: 1 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { applied: 0, forgotten: 0, rejected: 1 };
  }

  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as { updates?: unknown }).updates)
      ? (parsed as { updates: unknown[] }).updates
      : null);
  if (!list) return { applied: 0, forgotten: 0, rejected: 1 };

  let applied = 0;
  let forgotten = 0;
  let rejected = 0;
  for (const entry of list.slice(0, MAX_MEMORY_UPDATES_PER_RUN)) {
    if (!entry || typeof entry !== "object") {
      rejected += 1;
      continue;
    }
    const item = entry as Record<string, unknown>;
    const op = typeof item.op === "string"
      ? item.op.trim().toLowerCase()
      : (typeof item.operation === "string" ? item.operation.trim().toLowerCase() : "save");
    const key = typeof item.key === "string" ? item.key.trim().slice(0, MAX_MEMORY_KEY_CHARS) : "";
    if (!key) {
      rejected += 1;
      continue;
    }

    if (op === "forget" || op === "delete" || op === "remove") {
      const target = resolveForgettableMemoryScopes(agent, channelId, item.scope, trustScope);
      if (!target.allowed) {
        rejected += 1;
        continue;
      }
      let removed = false;
      for (const scope of target.scopes) {
        if (store.memoryDelete(scope, key)) {
          removed = true;
          break;
        }
      }
      if (removed) forgotten += 1;
      else rejected += 1;
      continue;
    }

    if (op === "save" || op === "upsert" || op === "update") {
      const value = typeof item.value === "string" ? item.value.trim().slice(0, MAX_MEMORY_VALUE_CHARS) : "";
      if (!value || CREDENTIAL_IN_MEMORY.test(`${key}\n${value}`)) {
        rejected += 1;
        continue;
      }
      const target = resolveWritableMemoryScope(agent, channelId, item.scope, trustScope);
      if (!target.allowed) {
        rejected += 1;
        continue;
      }
      if (project) {
        const guard = evaluateMemoryWriteInProjectContext({
          project,
          orgWorkspaceDir,
          scope: target.scope,
          key,
          value,
          scopeIntent: typeof item.scopeIntent === "string" ? item.scopeIntent : undefined,
        });
        if (guard.blocked) {
          rejected += 1;
          continue;
        }
      }
      try {
        store.memoryUpdate(target.scope, key, value, `agent:${agent.id}`);
        applied += 1;
      } catch {
        rejected += 1;
      }
      continue;
    }

    rejected += 1;
  }

  return { applied, forgotten, rejected };
}
