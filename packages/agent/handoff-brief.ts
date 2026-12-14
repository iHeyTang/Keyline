import {
  type MatterHandoffBrief,
  type MatterHandoffHighlight,
  type MatterHandoffHighlightStatus,
  type MatterPhase,
  type MatterReadiness,
  type MatterSuggestedAction,
  type MatterWorkingLedger,
} from "./protocol.ts";
import { summarizeMatterWorkingLedger } from "./matter-ledger.ts";
import { extractReadableSummary } from "./text-sanitize.ts";

export const RESUME_INTERRUPTED_ACTION_ID = "resume-interrupted";

const HANDOFF_FENCE_RE = /```[ \t]*keyline-handoff[ \t]*\r?\n([\s\S]*?)```/gi;
const INLINE_KEYLINE_LINK_RE = /\[([^\]\r\n]{1,60})\]\((keyline:\/\/[^\s)\r\n]+)\)/g;

const VALID_READINESS = new Set<MatterReadiness>(["ready_to_close", "needs_next_step", "blocked"]);
const VALID_ACTION_KINDS = new Set<MatterSuggestedAction["kind"]>([
  "followup",
  "review",
  "open_link",
  "close",
  "wait",
]);
const VALID_HIGHLIGHT_STATUS = new Set<MatterHandoffHighlightStatus>(["done", "pending", "warn", "info"]);
const SAFE_ACTION_HREF_RE = /^(?:keyline:\/\/|https?:\/\/)/i;

/**
 * Truncate text by Unicode character count (not UTF-8 bytes) so CJK copy is never
 * prematurely sliced at ~1/3 length.
 */
export function clipHandoffText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function sanitizeHref(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096) return undefined;
  if (!SAFE_ACTION_HREF_RE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeHighlights(raw: unknown): MatterHandoffHighlight[] {
  if (!Array.isArray(raw)) return [];
  const items: MatterHandoffHighlight[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (items.length >= 4) break;
    if (typeof entry === "string") {
      const cleaned = entry.replace(/\s+/g, " ").trim();
      if (!cleaned) continue;
      const sepIdx = cleaned.search(/[：:]/);
      let label = "要点";
      let value = cleaned;
      if (sepIdx > 0 && sepIdx <= 12) {
        const candidateLabel = cleaned.slice(0, sepIdx).trim();
        const candidateValue = cleaned.slice(sepIdx + 1).trim();
        if (candidateLabel && candidateValue) {
          label = candidateLabel;
          value = candidateValue;
        }
      }
      const boundedLabel = clipHandoffText(label, 20);
      const boundedValue = clipHandoffText(value, 100);
      const key = `${boundedLabel}|${boundedValue}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ label: boundedLabel, value: boundedValue, status: "info" });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawLabel = typeof obj.label === "string" ? clipHandoffText(obj.label, 20) : "";
    const rawValue = typeof obj.value === "string" ? clipHandoffText(obj.value, 100) : "";
    if (!rawLabel || !rawValue) continue;
    const key = `${rawLabel}|${rawValue}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rawStatus = typeof obj.status === "string" ? obj.status.trim() : "";
    const status: MatterHandoffHighlightStatus | undefined = VALID_HIGHLIGHT_STATUS.has(
      rawStatus as MatterHandoffHighlightStatus,
    )
      ? (rawStatus as MatterHandoffHighlightStatus)
      : undefined;
    const href = sanitizeHref(obj.href);
    items.push({
      label: rawLabel,
      value: rawValue,
      ...(status ? { status } : {}),
      ...(href ? { href } : {}),
    });
  }
  return items;
}

function sanitizeNextActions(raw: unknown): MatterSuggestedAction[] {
  if (!Array.isArray(raw)) return [];
  const actions: MatterSuggestedAction[] = [];
  const seenLabels = new Set<string>();
  const seenHrefs = new Set<string>();
  for (let idx = 0; idx < raw.length && actions.length < 4; idx += 1) {
    const entry = raw[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const label = typeof obj.label === "string" ? clipHandoffText(obj.label, 28) : "";
    if (!label || seenLabels.has(label)) continue;
    const href = sanitizeHref(obj.href);
    const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : (href ? "open_link" : "followup");
    const kind: MatterSuggestedAction["kind"] = VALID_ACTION_KINDS.has(rawKind as MatterSuggestedAction["kind"])
      ? (rawKind as MatterSuggestedAction["kind"])
      : (href ? "open_link" : "followup");
    const prompt = typeof obj.prompt === "string" && obj.prompt.trim()
      ? clipHandoffText(obj.prompt, 1_200)
      : undefined;
    if ((kind === "followup" || kind === "review") && !prompt) continue;
    if (kind === "open_link") {
      if (!href || seenHrefs.has(href)) continue;
      seenHrefs.add(href);
    }
    const id = typeof obj.id === "string" && obj.id.trim()
      ? clipHandoffText(obj.id, 48)
      : `step-${idx + 1}`;
    const description = typeof obj.description === "string" && obj.description.trim()
      ? clipHandoffText(obj.description, 120)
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
      ...(href && kind === "open_link" ? { href } : {}),
      ...(targetAgentId ? { targetAgentId } : {}),
      ...(tone ? { tone } : {}),
    });
  }
  return actions;
}

export function extractActionableReplyLinks(raw: string | null | undefined): Array<{ label: string; href: string }> {
  if (!raw || !raw.includes("keyline://")) return [];
  const cleaned = stripHandoffBlocks(raw);
  const found: Array<{ label: string; href: string }> = [];
  const seenHrefs = new Set<string>();
  INLINE_KEYLINE_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_KEYLINE_LINK_RE.exec(cleaned)) !== null) {
    const rawLabel = match[1]?.replace(/\s+/g, " ").trim();
    const rawHref = sanitizeHref(match[2]);
    if (!rawLabel || !rawHref) continue;
    // Strip trailing decorative arrows models sometimes include inside markdown link labels
    const label = clipHandoffText(rawLabel.replace(/[↗→]+$/g, "").trim(), 28);
    if (!label || seenHrefs.has(rawHref)) continue;
    seenHrefs.add(rawHref);
    found.push({ label, href: rawHref });
    if (found.length >= 2) break;
  }
  return found;
}

/**
 * Promotes prominent `keyline://` action links found in the reply (e.g. a prefilled
 * desktop partner session or newly installed micro-tool) into the handoff card's
 * `nextActions` so the user can act directly from the card without scrolling back up.
 */
export function enrichHandoffBriefFromReply(
  brief: MatterHandoffBrief,
  resultText?: string | null,
): MatterHandoffBrief {
  const replyLinks = extractActionableReplyLinks(resultText);
  if (replyLinks.length === 0) return brief;

  const existingHrefs = new Set<string>();
  const existingLabels = new Set<string>();
  for (const act of brief.nextActions) {
    existingLabels.add(act.label);
    if (act.href) existingHrefs.add(act.href);
  }
  for (const h of brief.highlights ?? []) {
    if (h.href) existingHrefs.add(h.href);
  }

  const promoted: MatterSuggestedAction[] = [];
  for (let i = 0; i < replyLinks.length; i += 1) {
    const link = replyLinks[i]!;
    if (existingHrefs.has(link.href) || existingLabels.has(link.label)) continue;
    // Only auto-promote interactive destinations (agent sessions, tools, tasks, inbox)
    if (!/^keyline:\/\/(?:agent|tool|tools|task|inbox)\b/i.test(link.href)) continue;
    const isStrongJump = /^keyline:\/\/agent\/.+\?.*prefill=/i.test(link.href)
      || /^keyline:\/\/tool\//i.test(link.href);
    promoted.push({
      id: `reply-link-${i + 1}`,
      label: link.label,
      kind: "open_link",
      href: link.href,
      tone: (brief.readiness !== "ready_to_close" || isStrongJump) && promoted.length === 0 ? "primary" : "default",
    });
    existingHrefs.add(link.href);
    existingLabels.add(link.label);
  }

  if (promoted.length === 0) return brief;

  const hasExistingPrimaryOpenLink = brief.nextActions.some(
    (a) => a.kind === "open_link" && a.tone === "primary",
  );
  const mergedActions = hasExistingPrimaryOpenLink
    ? [...brief.nextActions, ...promoted]
    : [...promoted, ...brief.nextActions];

  return {
    ...brief,
    nextActions: mergedActions.slice(0, 4),
  };
}

export function normalizeHandoffBriefInput(
  raw: unknown,
  source: MatterHandoffBrief["source"],
  now = Date.now(),
): MatterHandoffBrief | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const currentState = typeof obj.currentState === "string"
    ? clipHandoffText(obj.currentState, 100)
    : "";
  if (!currentState) return null;
  const rawReadiness = typeof obj.readiness === "string" ? obj.readiness.trim() : "needs_next_step";
  const readiness: MatterReadiness = VALID_READINESS.has(rawReadiness as MatterReadiness)
    ? (rawReadiness as MatterReadiness)
    : "needs_next_step";
  const rawReason = typeof obj.readinessReason === "string" && obj.readinessReason.trim()
    ? clipHandoffText(obj.readinessReason, 120)
    : undefined;
  const readinessReason = rawReason && rawReason !== currentState ? rawReason : undefined;
  const highlights = sanitizeHighlights(obj.highlights);
  const riskFlags = Array.isArray(obj.riskFlags)
    ? obj.riskFlags
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .slice(0, 3)
        .map((x) => clipHandoffText(x, 100))
    : [];
  const nextActions = sanitizeNextActions(obj.nextActions);
  return {
    currentState,
    readiness,
    ...(readinessReason ? { readinessReason } : {}),
    ...(highlights.length > 0 ? { highlights } : {}),
    nextActions,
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
  const excerpt = extractReadableSummary(cleanResult, 96)
    || extractReadableSummary(params.bossSummary, 96);

  if (params.matterPhase === "interrupted") {
    const resultExcerpt = extractReadableSummary(cleanResult, 96);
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
    return enrichHandoffBriefFromReply({
      currentState: excerpt || "遇到关键决策或阻塞，等待你的拍板确认",
      readiness: "blocked",
      readinessReason: "需要你先确认决策卡或补充说明后再继续",
      nextActions: [],
      source: "heuristic",
      generatedAt: now,
    }, cleanResult);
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

  return enrichHandoffBriefFromReply({
    currentState: excerpt || (params.hasArtifacts ? "本轮交付已完成并生成产物文件，请验收确认" : "本轮交付已完成，请验收确认"),
    readiness: "ready_to_close",
    nextActions,
    source: "heuristic",
    generatedAt: now,
  }, cleanResult);
}

/**
 * High-precision signals in a turn reply indicating that the agent only performed
 * read-only review/analysis or left external items unexecuted, so it must NOT
 * be presented as green "ready_to_close".
 */
const READ_ONLY_NON_CLOSURE_RE = /(?:(?:这轮|本轮|本次|目前|当前)?(?:只|仅)(?:做了|完成了?|进行了?)(?:复核|排查|分析|梳理|检查|评估|调研|核对|草拟)|尚未(?:执行|关闭|修改|合入|合并|提交|落地|处理)|仍然打开|仍处于打开|还没(?:执行|关闭|修改|合入|落地|处理))/i;

function formatLedgerOpenLoopReason(ledger?: MatterWorkingLedger | null): {
  blockedCount: number;
  hasOpenLoop: boolean;
  reason?: string;
} {
  const stats = summarizeMatterWorkingLedger(ledger);
  if (!stats.hasContent) {
    return { blockedCount: 0, hasOpenLoop: false };
  }
  const parts: string[] = [];
  if (stats.blockedCount > 0) parts.push(`${stats.blockedCount} 项阻塞`);
  const nonBlockedUnfinished = stats.partialCount + stats.inProgressCount + stats.todoCount;
  if (nonBlockedUnfinished > 0) parts.push(`${nonBlockedUnfinished} 项未完成`);
  if (stats.openDeliverableCount > 0) parts.push(`${stats.openDeliverableCount} 个外部产出未合入/未关闭`);
  if (parts.length === 0) {
    return { blockedCount: 0, hasOpenLoop: false };
  }
  return {
    blockedCount: stats.blockedCount,
    hasOpenLoop: true,
    reason: `账本未闭环：${parts.join(" · ")}`,
  };
}

/**
 * Deterministic host guardrail preventing false green "ready_to_close" verdicts when:
 * 1. The Matter Working Ledger still has blocked, unfinished, or open external deliverables;
 * 2. The brief itself reports pending/warn highlights or riskFlags;
 * 3. The reply explicitly states it only performed read-only analysis or left items open.
 */
export function guardHandoffBriefReadiness(
  brief: MatterHandoffBrief,
  ctx: {
    workingLedger?: MatterWorkingLedger | null;
    matterPhase?: MatterPhase;
    resultText?: string | null;
  },
): MatterHandoffBrief {
  if (ctx.matterPhase === "interrupted") return brief;

  const ledgerCheck = formatLedgerOpenLoopReason(ctx.workingLedger);
  if (ledgerCheck.blockedCount > 0 && brief.readiness !== "blocked") {
    return {
      ...brief,
      readiness: "blocked",
      readinessReason: brief.readinessReason || ledgerCheck.reason,
    };
  }

  if (brief.readiness !== "ready_to_close") {
    if (!brief.readinessReason && ledgerCheck.reason) {
      return { ...brief, readinessReason: ledgerCheck.reason };
    }
    return brief;
  }

  // 1. Ledger open-loop gate
  if (ledgerCheck.hasOpenLoop) {
    return {
      ...brief,
      readiness: "needs_next_step",
      readinessReason: brief.readinessReason || ledgerCheck.reason,
    };
  }

  // 2. Self-contradictory pending/warn highlights or risk flags
  const pendingHighlight = (brief.highlights ?? []).find(
    (h) => h.status === "pending" || h.status === "warn",
  );
  if (pendingHighlight) {
    return {
      ...brief,
      readiness: "needs_next_step",
      readinessReason: brief.readinessReason || clipHandoffText(`${pendingHighlight.label}：${pendingHighlight.value}`, 120),
    };
  }

  if ((brief.riskFlags?.length ?? 0) > 0) {
    return {
      ...brief,
      readiness: "needs_next_step",
      readinessReason: brief.readinessReason || clipHandoffText(brief.riskFlags![0]!, 120),
    };
  }

  // 3. Explicit read-only / unexecuted-action admission in reply text
  const cleanResult = stripHandoffBlocks(ctx.resultText ?? "");
  if (cleanResult && READ_ONLY_NON_CLOSURE_RE.test(cleanResult)) {
    return {
      ...brief,
      readiness: "needs_next_step",
      readinessReason: brief.readinessReason || "本轮仅完成复核分析，尚未执行实际变更",
    };
  }

  return brief;
}
