import { matchMentionTextInBody } from "./agent-mention.ts";
import type { PartnerCapabilityProfile } from "./partner-capabilities.ts";
import { boundText, type AgentProfile } from "./protocol.ts";

export type LightTextCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

export interface TaskRoutingDecision {
  owner: AgentProfile;
  collaboratorIds: string[];
  reason: string;
  method: "explicit" | "sole" | "llm" | "heuristic";
}

export interface AgentTaskScore {
  score: number;
  matchedSignals: string[];
  directMention: boolean;
  contextRuleHits: number;
  skillHits: number;
  roleOverlap: number;
  distinctTerms: number;
  runtimeStatus?: string;
}

const GENERIC_ZH_BIGRAMS = new Set([
  "智能", "能体", "专家", "伙伴", "负责", "处理", "任务", "内容", "输出", "工作", "助手",
  "提供", "协助", "进行", "完成", "用户", "需求", "可以", "能够", "以及", "相关",
  "通过", "根据", "帮助", "支持", "问题", "结果", "建议", "个人", "日常", "独立",
  "最终", "交付", "直接", "清晰", "简洁", "结构", "通用", "全能", "专职", "团队",
  "协作", "成员", "系统", "自动", "分析", "整理", "生成", "制定", "执行", "推进",
]);

const GENERIC_EN_WORDS = new Set([
  "agent", "assistant", "task", "work", "help", "user", "team", "project", "general",
  "auto", "plan", "result", "report", "file", "files", "text", "data", "with", "from",
  "that", "this", "your", "have", "will", "should", "need", "make", "create",
]);

const PARTNER_ADMIN_PATTERNS: readonly RegExp[] = [
  // Chinese partner lifecycle: 创建/新建/招募/配置/修改/移除 伙伴/智能体/agent
  /(?:创建|新建|添加|增加|招募|招聘|组建|搭建|装配|配置|修改|更新|调整|删除|移除|归档|管理)[^。！？!\n]{0,14}(?:新的?)?(?:伙伴|智能体|新助手|专职助手|agent|bot)/iu,
  // Switching partner runtime engines / models (e.g. "把伙伴的底层引擎替换成...")
  /(?:伙伴|智能体|agent|bot)[^。！？!\n]{0,20}(?:底层引擎|执行引擎|引擎|模型|备选引擎)[^。！？!\n]{0,16}(?:替换|切换|更换|改|换|更新|修改|调整|设置)/iu,
  /(?:替换|切换|更换|改|换|更新|修改|调整|设置)[^。！？!\n]{0,16}(?:伙伴|智能体|agent|bot)[^。！？!\n]{0,16}(?:底层引擎|执行引擎|引擎|模型|备选引擎)/iu,
  // Conversational Chinese: 需要一个/建一个/来一个/配一个 ... 伙伴/智能体
  /(?:需要|想要|来|建|加|配|造|弄)(?:一?[个位名])[^。！？!\n]{0,16}(?:伙伴|智能体|agent|bot)/iu,
  // Shared skills or external MCP catalog administration
  /(?:安装|导入|添加|新建|创建|配置|管理|移除|删除)[^。！？!\n]{0,12}(?:共享技能|技能库|新技能|外部\s*mcp|mcp\s*服务)/iu,
  // English partner / agent provisioning
  /\b(?:create|add|recruit|hire|build|configure|setup|set up|update|remove|archive)\s+(?:a\s+)?(?:new\s+)?(?:partner|agent|bot|teammate)\b/i,
];

/**
 * Detects tasks whose primary intent is provisioning or administering partners,
 * shared skills, or shared MCP servers — actions gated by `mcpPolicy.partnerAdmin`.
 */
export function requiresPartnerAdmin(title: string, text: string): boolean {
  const combined = `${title}\n${text}`;
  return PARTNER_ADMIN_PATTERNS.some((pattern) => pattern.test(combined));
}

function extractTerms(source: string): { en: Set<string>; zh: Set<string> } {
  const lower = source.toLowerCase();
  const en = new Set<string>();
  for (const match of lower.matchAll(/[a-z][a-z0-9_+#.-]{1,24}/g)) {
    const token = match[0];
    if (!GENERIC_EN_WORDS.has(token)) en.add(token);
  }
  const zh = new Set<string>();
  for (const run of lower.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const chunk = run[0];
    for (let i = 0; i <= chunk.length - 2; i++) {
      const bi = chunk.slice(i, i + 2);
      if (!GENERIC_ZH_BIGRAMS.has(bi)) zh.add(bi);
    }
  }
  return { en, zh };
}

function overlapScore(
  taskTextLower: string,
  taskTerms: { en: Set<string>; zh: Set<string> },
  field: string,
  weight: number,
  seenTerms: Set<string>,
): number {
  if (!field.trim()) return 0;
  const fieldTerms = extractTerms(field);
  let score = 0;
  for (const word of fieldTerms.en) {
    if (seenTerms.has(word)) continue;
    if (taskTerms.en.has(word)) {
      seenTerms.add(word);
      score += weight;
    }
  }
  for (const bi of fieldTerms.zh) {
    if (seenTerms.has(bi)) continue;
    if (taskTerms.zh.has(bi) || taskTextLower.includes(bi)) {
      seenTerms.add(bi);
      score += weight;
    }
  }
  return score;
}

export function scoreAgentForTask(
  agent: AgentProfile,
  title: string,
  text: string,
  activeRuns = 0,
  capability?: PartnerCapabilityProfile,
): AgentTaskScore {
  const combined = `${title}\n${text}`;
  const lower = combined.toLowerCase();
  const taskTerms = extractTerms(combined);
  let score = 0;
  let directMention = false;
  let contextRuleHits = 0;
  let skillHits = 0;
  const matchedSignals: string[] = [];
  const seenTerms = new Set<string>();

  // 1. Direct @mention (by display name, pinyin, pinyin initials, or legacy slug) or exact agent name mention
  const direct = matchMentionTextInBody(agent, combined);
  if (direct) {
    score += 120;
    directMention = true;
    matchedSignals.push(direct);
  }
  const trimmedName = agent.name.trim();
  if (trimmedName.length >= 2 && lower.includes(trimmedName.toLowerCase())) {
    score += 80;
    directMention = true;
    matchedSignals.push(trimmedName);
  }

  // 2. Context rules (file extensions + specialty keywords)
  const rules = agent.contextRules;
  if (rules?.extensions?.length) {
    let extHits = 0;
    for (const ext of rules.extensions) {
      const normalized = ext.toLowerCase();
      if (normalized.length >= 2 && lower.includes(normalized)) {
        extHits += 1;
        seenTerms.add(normalized);
        if (matchedSignals.length < 4) matchedSignals.push(normalized);
      }
    }
    contextRuleHits += extHits;
    score += Math.min(extHits, 4) * 16;
  }
  if (rules?.keywords?.length) {
    let kwHits = 0;
    for (const kw of rules.keywords) {
      const normalized = kw.trim().toLowerCase();
      if (normalized.length >= 2 && lower.includes(normalized)) {
        kwHits += 1;
        seenTerms.add(normalized);
        if (matchedSignals.length < 4) matchedSignals.push(kw.trim());
      }
    }
    contextRuleHits += kwHits;
    score += Math.min(kwHits, 5) * 14;
  }

  // 3. Semantic lexical overlap with roleTitle, name, description, and systemPrompt (deduplicated across fields)
  const roleOverlap = overlapScore(lower, taskTerms, `${agent.name} ${agent.roleTitle ?? ""}`, 8, seenTerms);
  const descOverlap = overlapScore(lower, taskTerms, agent.description, 4, seenTerms);
  const promptOverlap = overlapScore(lower, taskTerms, agent.systemPrompt.slice(0, 400), 2, seenTerms);
  score += Math.min(roleOverlap, 48) + Math.min(descOverlap, 32) + Math.min(promptOverlap, 20);

  // 3.5 Bound skills, external MCP servers, and active IM connectors (emergent specialty signals)
  if (capability) {
    for (const skill of capability.skills) {
      const skillNameLower = skill.name.trim().toLowerCase();
      const skillIdLower = skill.id.trim().toLowerCase();
      let matched = false;
      if (
        (skillNameLower.length >= 2 && lower.includes(skillNameLower))
        || (skillIdLower.length >= 2 && lower.includes(skillIdLower))
      ) {
        score += 24;
        matched = true;
      } else {
        const sOverlap = overlapScore(lower, taskTerms, `${skill.name} ${skill.description}`, 6, seenTerms);
        if (sOverlap >= 6) {
          score += Math.min(sOverlap, 24);
          matched = true;
        }
      }
      if (matched) {
        skillHits += 1;
        if (matchedSignals.length < 4) matchedSignals.push(`技能:${skill.name}`);
      }
    }

    for (const mcpName of capability.mcpServers) {
      const n = mcpName.trim().toLowerCase();
      if (n.length >= 2 && lower.includes(n)) {
        score += 18;
        skillHits += 1;
        if (matchedSignals.length < 4) matchedSignals.push(`MCP:${mcpName}`);
      }
    }

    const CONNECTOR_TOKENS: Record<string, string[]> = {
      feishu: ["feishu", "lark", "飞书"],
      wechat: ["wechat", "微信"],
      wecom: ["wecom", "企业微信", "企微"],
      dingtalk: ["dingtalk", "钉钉"],
      webhook: ["webhook"],
    };
    for (const conn of capability.connectors) {
      const tokens = CONNECTOR_TOKENS[conn.platform] ?? [conn.platform];
      if (tokens.some((tok) => lower.includes(tok))) {
        score += 16;
        skillHits += 1;
        if (matchedSignals.length < 4) matchedSignals.push(tokens[tokens.length - 1]!);
      }
    }
  }

  // 4. Mild concurrency load penalty (only breaks ties or avoids saturated agents)
  if (activeRuns >= agent.maxConcurrency) {
    score -= 6;
  } else if (activeRuns > 0) {
    score -= Math.min(activeRuns, 3);
  }

  // 5. Runtime health penalty (avoid routing new tasks to rate-limited/unavailable engines unless explicitly @mentioned)
  const runtimeStatus = capability?.runtimeHealth?.status;
  if (!directMention) {
    if (runtimeStatus === "unavailable") {
      score -= 35;
    } else if (runtimeStatus === "rate_limited") {
      score -= 18;
    } else if (runtimeStatus === "warning") {
      score -= 3;
    }
  }

  return {
    score,
    matchedSignals,
    directMention,
    contextRuleHits,
    skillHits,
    roleOverlap,
    distinctTerms: seenTerms.size,
    ...(runtimeStatus ? { runtimeStatus } : {}),
  };
}

function hasStrongSpecialtyMatch(entry: AgentTaskScore): boolean {
  if (entry.directMention) return true;
  if (entry.contextRuleHits > 0) return true;
  if (entry.skillHits > 0) return true;
  if (entry.roleOverlap > 0) return true;
  return entry.score >= 12 && entry.distinctTerms >= 2;
}

function healthRank(status?: string): number {
  if (status === "unavailable") return 2;
  if (status === "rate_limited") return 1;
  return 0;
}

function pickDefaultCoordinator(
  active: AgentProfile[],
  activeCounts: Record<string, number>,
  capabilitiesByAgent?: Record<string, PartnerCapabilityProfile>,
): AgentProfile {
  const byHealthAndLoad = (a: AgentProfile, b: AgentProfile) => {
    const ha = healthRank(capabilitiesByAgent?.[a.id]?.runtimeHealth?.status);
    const hb = healthRank(capabilitiesByAgent?.[b.id]?.runtimeHealth?.status);
    if (ha !== hb) return ha - hb;
    return (activeCounts[a.id] ?? 0) - (activeCounts[b.id] ?? 0);
  };
  const secretaries = active.filter((a) => a.isSecretary);
  if (secretaries.length > 0) {
    return [...secretaries].sort(byHealthAndLoad)[0]!;
  }
  const admins = active.filter((a) => a.mcpPolicy?.partnerAdmin);
  if (admins.length > 0) {
    return [...admins].sort(byHealthAndLoad)[0]!;
  }
  return [...active].sort(byHealthAndLoad)[0]!;
}

export function selectBestOwnerLocally(
  agents: AgentProfile[],
  title: string,
  text: string,
  activeCounts: Record<string, number> = {},
  capabilitiesByAgent?: Record<string, PartnerCapabilityProfile>,
  preferredAgentId?: string,
): TaskRoutingDecision {
  const active = agents.filter((a) => !a.archived);
  if (active.length === 0) {
    throw new Error("当前没有可用的伙伴，请先在「伙伴」页创建一个伙伴。");
  }
  if (active.length === 1) {
    const sole = active[0]!;
    return {
      owner: sole,
      collaboratorIds: [],
      reason: `由「${sole.name}」负责推进`,
      method: "sole",
    };
  }

  const scored = active.map((agent, index) => {
    const runs = activeCounts[agent.id] ?? 0;
    const result = scoreAgentForTask(agent, title, text, runs, capabilitiesByAgent?.[agent.id]);
    return { agent, index, ...result };
  });

  const hasExplicitMention = scored.some((entry) => entry.directMention);

  // Capability gate: partner / skill / MCP provisioning requires `mcpPolicy.partnerAdmin`
  // unless the user explicitly @mentioned a specific partner.
  if (!hasExplicitMention && requiresPartnerAdmin(title, text)) {
    const privileged = scored.filter((entry) => Boolean(entry.agent.mcpPolicy?.partnerAdmin));
    if (privileged.length > 0) {
      privileged.sort((a, b) => {
        if (Boolean(b.agent.isSecretary) !== Boolean(a.agent.isSecretary)) {
          return Number(Boolean(b.agent.isSecretary)) - Number(Boolean(a.agent.isSecretary));
        }
        if (b.score !== a.score) return b.score - a.score;
        const loadA = activeCounts[a.agent.id] ?? 0;
        const loadB = activeCounts[b.agent.id] ?? 0;
        if (loadA !== loadB) return loadA - loadB;
        return a.index - b.index;
      });
      const adminOwner = privileged[0]!.agent;
      return {
        owner: adminOwner,
        collaboratorIds: [],
        reason: `已自动指派「${adminOwner.name}」负责（具备创建与装配伙伴权限）`,
        method: "heuristic",
      };
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // On a zero/tie score, prefer secretary, then lower load, then stable creation order
    if (Boolean(b.agent.isSecretary) !== Boolean(a.agent.isSecretary)) {
      return Number(Boolean(b.agent.isSecretary)) - Number(Boolean(a.agent.isSecretary));
    }
    const loadA = activeCounts[a.agent.id] ?? 0;
    const loadB = activeCounts[b.agent.id] ?? 0;
    if (loadA !== loadB) return loadA - loadB;
    return a.index - b.index;
  });

  const winner = scored[0]!;

  // Guard against incidental single-word false matches (e.g., routing generic code review
  // to a motion-video director just because its bio mentions "用纯代码编写动效").
  if (!hasStrongSpecialtyMatch(winner)) {
    const preferred = preferredAgentId
      ? active.find((a) => a.id === preferredAgentId)
      : undefined;
    if (preferred) {
      return {
        owner: preferred,
        collaboratorIds: [],
        reason: `已按项目默认分工交由「${preferred.name}」推进`,
        method: "heuristic",
      };
    }
    const coordinator = pickDefaultCoordinator(active, activeCounts, capabilitiesByAgent);
    const hasCoordinatorRole = Boolean(coordinator.isSecretary || coordinator.mcpPolicy?.partnerAdmin);
    return {
      owner: coordinator,
      collaboratorIds: [],
      reason: hasCoordinatorRole
        ? `已自动指派「${coordinator.name}」负责（未匹配到明确专长伙伴，交由统筹伙伴推进）`
        : `已自动指派「${coordinator.name}」负责（已自动指派当前可用伙伴）`,
      method: "heuristic",
    };
  }

  // Suggest up to 2 secondary collaborators only if they also had meaningful specialty signal
  const collaboratorIds = scored
    .slice(1)
    .filter((entry) => hasStrongSpecialtyMatch(entry) && entry.score >= 14 && entry.agent.id !== winner.agent.id)
    .slice(0, 2)
    .map((entry) => entry.agent.id);

  const signalHint = winner.matchedSignals.length > 0
    ? `匹配专长（${winner.matchedSignals.slice(0, 2).join("、")}）`
    : (winner.score > 0 ? "综合专长最匹配" : "已自动指派当前可用伙伴");

  return {
    owner: winner.agent,
    collaboratorIds,
    reason: `已自动指派「${winner.agent.name}」负责（${signalHint}）`,
    method: "heuristic",
  };
}

const ROUTER_SYSTEM_PROMPT = [
  "You are Keyline's task owner router.",
  "Given a user task (title and brief) and the user's available AI agents, choose the SINGLE best agent to act as the Lead Owner responsible for delivering this task.",
  "HARD CAPABILITY RULE: If the task asks to create, recruit, configure, modify, or archive partners/agents, or to manage shared skills or external MCP servers, you MUST choose an agent with `canManagePartners: true` (unless the user explicitly @mentioned another agent).",
  "SPECIALTY MATCH RULE: Do NOT assign a task to a narrow specialist over an incidental keyword overlap (for example, do not assign code review or general engineering to a motion/video director just because their bio mentions writing animations in code). If no specialist strongly matches the task's core intent, assign the agent with `isSecretary: true`.",
  "Optionally list 0-2 secondary collaborator agent IDs if the task clearly benefits from additional specialties (the Lead Owner will still autonomously decide when and how to involve collaborators during execution).",
  "Choose ONLY from the provided agent IDs. Prefer strong specialty match (including installed `skills`, `mcpServers`, and `connectors`) over generic descriptions; avoid overloaded agents or agents whose `runtime.status` is `rate_limited` / `unavailable` when another suitable healthy agent exists.",
  'Return strict JSON only: {"ownerAgentId":"<id>","collaboratorIds":["<id>"],"reason":"<concise Chinese reason within 36 chars>"}',
].join("\n");

export async function selectTaskOwnerWithRunner(
  completeText: LightTextCompleter,
  agents: AgentProfile[],
  title: string,
  text: string,
  activeCounts: Record<string, number> = {},
  signal?: AbortSignal,
  capabilitiesByAgent?: Record<string, PartnerCapabilityProfile>,
): Promise<TaskRoutingDecision> {
  const active = agents.filter((a) => !a.archived);
  if (active.length <= 1) {
    return selectBestOwnerLocally(active, title, text, activeCounts, capabilitiesByAgent);
  }

  const combined = `${title}\n${text}`;
  const needsAdmin = requiresPartnerAdmin(title, text);
  const hasExplicitMention = active.some(
    (a) => Boolean(matchMentionTextInBody(a, combined))
      || (a.name.trim().length >= 2 && combined.toLowerCase().includes(a.name.trim().toLowerCase())),
  );
  const hasAnyAdmin = active.some((a) => Boolean(a.mcpPolicy?.partnerAdmin));

  const byId = new Map(active.map((a) => [a.id, a]));
  const roster = active.map((a) => {
    const cap = capabilitiesByAgent?.[a.id];
    return {
      id: a.id,
      name: a.name,
      slug: a.slug,
      roleTitle: a.roleTitle || undefined,
      isSecretary: Boolean(a.isSecretary),
      canManagePartners: Boolean(a.mcpPolicy?.partnerAdmin),
      canDelegate: a.mcpPolicy?.team !== false,
      description: boundText(a.description, 240),
      instructionsExcerpt: a.systemPrompt ? boundText(a.systemPrompt, 280) : undefined,
      keywords: a.contextRules?.keywords?.slice(0, 10),
      ...(cap?.skills.length ? { skills: cap.skills.slice(0, 8).map((s) => ({ name: s.name, description: s.description })) } : {}),
      ...(cap?.mcpServers.length ? { mcpServers: cap.mcpServers.slice(0, 6) } : {}),
      ...(cap?.connectors.length ? { connectors: cap.connectors.slice(0, 4) } : {}),
      ...(cap?.defaultCwd ? { defaultCwd: cap.defaultCwd } : {}),
      ...(cap?.runtimeHealth ? {
        runtime: {
          name: cap.runtimeHealth.providerName,
          preset: cap.runtimeHealth.preset,
          status: cap.runtimeHealth.status,
          ...(cap.runtimeHealth.detail ? { detail: cap.runtimeHealth.detail } : {}),
        },
      } : {}),
      activeRuns: activeCounts[a.id] ?? 0,
      maxConcurrency: a.maxConcurrency,
    };
  });

  try {
    const timeout = AbortSignal.timeout(12_000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const raw = (await completeText(
      ROUTER_SYSTEM_PROMPT,
      JSON.stringify({
        title: boundText(title, 240),
        request: boundText(text, 2_400),
        agents: roster,
      }),
      combinedSignal,
    ))?.trim() ?? "";

    if (raw) {
      const jsonText = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1] ?? raw;
      const start = jsonText.indexOf("{");
      const end = jsonText.lastIndexOf("}");
      const parsed = JSON.parse(start >= 0 && end > start ? jsonText.slice(start, end + 1) : jsonText) as Record<string, unknown>;
      const ownerId = typeof parsed?.ownerAgentId === "string" ? parsed.ownerAgentId.trim() : "";
      const owner = byId.get(ownerId);
      if (owner) {
        // Hard guard: never allow LLM router to assign partner-creation tasks to an unprivileged agent
        if (needsAdmin && !hasExplicitMention && hasAnyAdmin && !owner.mcpPolicy?.partnerAdmin) {
          return selectBestOwnerLocally(active, title, text, activeCounts, capabilitiesByAgent);
        }
        const collaboratorIds = Array.isArray(parsed.collaboratorIds)
          ? [...new Set(parsed.collaboratorIds
            .filter((id): id is string => typeof id === "string" && id !== owner.id && byId.has(id)))]
            .slice(0, 3)
          : [];
        const rawReason = typeof parsed.reason === "string" && parsed.reason.trim()
          ? boundText(parsed.reason.trim(), 120)
          : "最符合当前任务需求";
        return {
          owner,
          collaboratorIds,
          reason: `已自动指派「${owner.name}」负责：${rawReason}`,
          method: "llm",
        };
      }
    }
  } catch {
    // Fall through gracefully to deterministic specialty router
  }

  return selectBestOwnerLocally(active, title, text, activeCounts, capabilitiesByAgent);
}
