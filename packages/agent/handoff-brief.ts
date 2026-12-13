import {
  boundText,
  type MatterHandoffBrief,
  type MatterPhase,
  type MatterReadiness,
  type MatterSuggestedAction,
} from "./protocol.ts";
import { extractReadableSummary } from "./text-sanitize.ts";

export const RESUME_INTERRUPTED_ACTION_ID = "resume-interrupted";

const HANDOFF_FENCE_RE = /```[ \t]*keyline-handoff[ \t]*\r?\n([\s\S]*?)```/gi;

const VALID_READINESS = new Set<MatterReadiness>(["ready_to_close", "needs_next_step", "blocked"]);
const VALID_ACTION_KINDS = new Set<MatterSuggestedAction["kind"]>(["followup", "review", "close", "wait"]);

function sanitizeNextActions(raw: unknown): MatterSuggestedAction[] {
  if (!Array.isArray(raw)) return [];
  const actions: MatterSuggestedAction[] = [];
  const seenLabels = new Set<string>();
  for (let idx = 0; idx < raw.length && actions.length < 4; idx += 1) {
    const entry = raw[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const label = typeof obj.label === "string" ? boundText(obj.label.replace(/\s+/g, " ").trim(), 40) : "";
    if (!label || seenLabels.has(label)) continue;
    const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : "followup";
    const kind: MatterSuggestedAction["kind"] = VALID_ACTION_KINDS.has(rawKind as MatterSuggestedAction["kind"])
      ? rawKind as MatterSuggestedAction["kind"]
      : "followup";
    const prompt = typeof obj.prompt === "string" && obj.prompt.trim()
      ? boundText(obj.prompt.trim(), 1_200)
      : undefined;
    if ((kind === "followup" || kind === "review") && !prompt) continue;
    const id = typeof obj.id === "string" && obj.id.trim()
      ? boundText(obj.id.trim(), 48)
      : `step-${idx + 1}`;
    const description = typeof obj.description === "string" && obj.description.trim()
      ? boundText(obj.description.replace(/\s+/g, " ").trim(), 120)
      : undefined;
    const targetAgentId = typeof obj.targetAgentId === "string" && obj.targetAgentId.trim()
      ? obj.targetAgentId.trim()
      : undefined;
    const tone: "primary" | "default" | undefined = obj.tone === "primary"
      ? "primary"
      : obj.tone === "default"
        ? "default"
        : undefined;
    seenLabels.add(label);
    actions.push({
      id,
      label,
      kind,
      ...(description ? { description } : {}),
      ...(prompt ? { prompt } : {}),
      ...(targetAgentId ? { targetAgentId } : {}),
      ...(tone ? { tone } : {}),
    });
  }
  return actions;
}

export function normalizeHandoffBriefInput(
  raw: unknown,
  source: MatterHandoffBrief["source"],
  now = Date.now(),
): MatterHandoffBrief | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const currentState = typeof obj.currentState === "string"
    ? boundText(obj.currentState.replace(/\s+/g, " ").trim(), 120)
    : "";
  if (!currentState) return null;
  const rawReadiness = typeof obj.readiness === "string" ? obj.readiness.trim() : "ready_to_close";
  const readiness: MatterReadiness = VALID_READINESS.has(rawReadiness as MatterReadiness)
    ? rawReadiness as MatterReadiness
    : "ready_to_close";
  const readinessReason = typeof obj.readinessReason === "string" && obj.readinessReason.trim()
    ? boundText(obj.readinessReason.replace(/\s+/g, " ").trim(), 140)
    : undefined;
  const assumptions = Array.isArray(obj.assumptions)
    ? obj.assumptions
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .slice(0, 4)
        .map((x) => boundText(x.replace(/\s+/g, " ").trim(), 110))
    : [];
  const riskFlags = Array.isArray(obj.riskFlags)
    ? obj.riskFlags
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .slice(0, 4)
        .map((x) => boundText(x.replace(/\s+/g, " ").trim(), 100))
    : [];
  const nextActions = sanitizeNextActions(obj.nextActions);
  return {
    currentState,
    readiness,
    ...(readinessReason ? { readinessReason } : {}),
    nextActions,
    ...(assumptions.length > 0 ? { assumptions } : {}),
    ...(riskFlags.length > 0 ? { riskFlags } : {}),
    source,
    generatedAt: now,
  };
}

export function stripHandoffBlocks(raw: string): string {
  if (!raw || !raw.toLowerCase().includes("keyline-handoff")) return raw;
  return raw.replace(HANDOFF_FENCE_RE, "").replace(/\n{3,}/g, "\n\n").trimEnd();
}

export function extractInlineHandoffBrief(
  raw: string | null | undefined,
  now = Date.now(),
): { cleanText: string; brief: MatterHandoffBrief | null } {
  if (!raw) return { cleanText: "", brief: null };
  if (!raw.toLowerCase().includes("keyline-handoff")) {
    return { cleanText: raw, brief: null };
  }
  let lastParsed: MatterHandoffBrief | null = null;
  HANDOFF_FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HANDOFF_FENCE_RE.exec(raw)) !== null) {
    const body = match[1]?.trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body);
      const normalized = normalizeHandoffBriefInput(parsed, "inline_block", now);
      if (normalized) lastParsed = normalized;
    } catch {
      // Ignore malformed trailing block; still strip it from user-visible text.
    }
  }
  return {
    cleanText: stripHandoffBlocks(raw),
    brief: lastParsed,
  };
}

export function buildHeuristicHandoffBrief(params: {
  resultText?: string;
  bossSummary?: string;
  matterPhase: MatterPhase;
  hasArtifacts?: boolean;
  reviewerAgentId?: string;
  reviewerName?: string;
  now?: number;
}): MatterHandoffBrief {
  const now = params.now ?? Date.now();
  const cleanResult = stripHandoffBlocks(params.resultText ?? "");
  const excerpt = extractReadableSummary(cleanResult, 110)
    || extractReadableSummary(params.bossSummary, 110);

  if (params.matterPhase === "interrupted") {
    const resultExcerpt = extractReadableSummary(cleanResult, 110);
    return {
      currentState: resultExcerpt || "应用关闭或重启导致本次运行中断，已有进展已保留",
      readiness: "needs_next_step",
      readinessReason: "上次上下文与工作区进展已保留，可直接从中断处继续",
      nextActions: [
        {
          id: RESUME_INTERRUPTED_ACTION_ID,
          label: "继续运行",
          description: "承接中断前的上下文与工作区进展继续完成剩余步骤",
          kind: "followup",
          prompt: "请承接上次中断前的上下文与工作区现状，直接继续完成剩余未完成步骤并输出完整交付。",
          tone: "primary",
        },
      ],
      source: "heuristic",
      generatedAt: now,
    };
  }

  if (params.matterPhase === "needs_boss") {
    return {
      currentState: excerpt || "遇到关键决策或阻塞，等待你的拍板确认",
      readiness: "blocked",
      readinessReason: "需要你先确认决策卡或补充说明后再继续",
      nextActions: [],
      source: "heuristic",
      generatedAt: now,
    };
  }

  const nextActions: MatterSuggestedAction[] = [];
  if (params.reviewerAgentId) {
    nextActions.push({
      id: "auto-qa-review",
      label: params.reviewerName ? `让 ${params.reviewerName} 复核` : "请审校伙伴复核",
      description: "对照原始需求做一次独立质量检查并指出遗漏",
      kind: "review",
      targetAgentId: params.reviewerAgentId,
      prompt: `请邀请${params.reviewerName ? `「${params.reviewerName}」` : "审校伙伴"}对照原始任务要求对当前交付成果做一次独立复核，列出关键问题并给出修改或放行建议。`,
      tone: "default",
    });
  }
  nextActions.push({
    id: "polish-summary",
    label: "提炼要点清单",
    description: "将当前交付精简为可直接转发的一页结论与行动项",
    kind: "followup",
    prompt: "请把当前的最终交付提炼成一份精简的要点清单（核心结论、改动/产物、后续注意事项），方便直接查阅或转发。",
    tone: "default",
  });

  return {
    currentState: excerpt || (params.hasArtifacts ? "本轮交付已完成并生成产物文件，请验收确认" : "本轮交付已完成，请验收确认"),
    readiness: "ready_to_close",
    readinessReason: "本轮执行已收尾，满意可直接结案，或继续补充要求",
    nextActions,
    source: "heuristic",
    generatedAt: now,
  };
}
