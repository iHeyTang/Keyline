import type { ReasoningEffortLevel } from "./protocol.ts";
import type { SubagentModelTier, SubagentTaskKind, SubagentTierResolution } from "./subagent-tiers.ts";

export const SUBAGENT_SCORER_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const SUBAGENT_SCORER_PRIOR_WEIGHT = 3.0; // Empirical Bayes pseudo-count m0
export const SUBAGENT_CIRCUIT_BREAKER_THRESHOLD = 3;
export const SUBAGENT_CIRCUIT_BREAKER_WINDOW_MS = 30 * 60 * 1000; // 30 min
export const SUBAGENT_CIRCUIT_BREAKER_COOLDOWN_MS = 15 * 60 * 1000; // 15 min
export const SUBAGENT_QUALITY_FLOOR_MIN_SAMPLES = 3.0;

export type SubagentErrorKind =
  | "auth"
  | "rate_limit"
  | "timeout"
  | "crash"
  | "policy"
  | "empty_output"
  | "other";

export type SubagentReworkSignal =
  | "rework_retry"
  | "rework_escalated"
  | "degenerate_output"
  | "clean_adoption";

export type SubagentSelectionMode =
  | "explicit"
  | "auto_exploit"
  | "auto_explore"
  | "fallback";

export interface SubagentArmStats {
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  readOnly: boolean;
  armKey: string;
  decayedN: number;
  decayedQualitySum: number;
  decayedSpeedSum: number;
  decayedEfficiencySum: number;
  decayedReworkSum: number;
  rawRuns: number;
  consecutiveFailures: number;
  cooldownUntil?: number;
  lastUpdatedAt: number;
}

export interface SubagentCandidateArm {
  providerId: string;
  engineKey: string;
  providerName: string;
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  armKey: string;
  tier: SubagentModelTier;
  readOnly: boolean;
  resolutionSource: SubagentTierResolution["source"];
  priorQuality: number;
  healthStatus: "ok" | "warning" | "rate_limited" | "unavailable";
  inFlightCount: number;
  isKeylineAI: boolean;
  isSameEngineAsCaller: boolean;
}

export interface SubagentScoreBreakdown {
  armKey: string;
  providerId: string;
  engineKey: string;
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  finalScore: number;
  baseScore: number;
  estimatedQuality: number;
  estimatedSpeed: number;
  estimatedEfficiency: number;
  explorationBonus: number;
  diversityBonus: number;
  healthPenalty: number;
  loadPenalty: number;
  effectiveN: number;
  demotedReason?: "quality_floor" | "circuit_breaker";
}

export interface SubagentScoringResult {
  selected: SubagentCandidateArm;
  selectionMode: Exclude<SubagentSelectionMode, "explicit">;
  selectedBreakdown: SubagentScoreBreakdown;
  ranked: SubagentScoreBreakdown[];
}

export interface SubagentStatsLookup {
  getExact(taskKind: SubagentTaskKind, tier: SubagentModelTier, readOnly: boolean, armKey: string): SubagentArmStats | undefined;
  getTierAggregated?(taskKind: SubagentTaskKind, tier: SubagentModelTier, armKey: string): SubagentArmStats | undefined;
}

interface TierWeights {
  quality: number;
  speed: number;
  efficiency: number;
  exploreReadOnly: number;
  exploreWrite: number;
  qualityFloor: number;
  targetDurationMs: number;
  targetSteps: number;
  targetOutputTokens: number;
}

const TIER_WEIGHTS: Record<SubagentModelTier, TierWeights> = {
  heavy: {
    quality: 0.75,
    speed: 0.15,
    efficiency: 0.10,
    exploreReadOnly: 0.06,
    exploreWrite: 0.0, // Hard guardrail: never explore on heavy write tasks
    qualityFloor: 0.75,
    targetDurationMs: 150_000,
    targetSteps: 18,
    targetOutputTokens: 6_000,
  },
  balanced: {
    quality: 0.65,
    speed: 0.20,
    efficiency: 0.15,
    exploreReadOnly: 0.10,
    exploreWrite: 0.05,
    qualityFloor: 0.65,
    targetDurationMs: 60_000,
    targetSteps: 10,
    targetOutputTokens: 3_000,
  },
  light: {
    quality: 0.50,
    speed: 0.30,
    efficiency: 0.20,
    exploreReadOnly: 0.12,
    exploreWrite: 0.06,
    qualityFloor: 0.55,
    targetDurationMs: 20_000,
    targetSteps: 5,
    targetOutputTokens: 1_500,
  },
};

export const REWORK_QUALITY_PENALTY: Record<SubagentReworkSignal, number> = {
  rework_retry: 0.55,
  rework_escalated: 0.70,
  degenerate_output: 0.85,
  clean_adoption: 0.0,
};

export function buildSubagentArmKey(
  engineKey: string,
  model?: string,
  reasoningEffort?: ReasoningEffortLevel,
): string {
  const cleanEngine = engineKey.trim().toLowerCase() || "unknown";
  const cleanModel = model?.trim().toLowerCase() || "default";
  const cleanEffort = reasoningEffort?.trim().toLowerCase() || "default";
  return `${cleanEngine}::${cleanModel}::${cleanEffort}`;
}

export function computeTimeDecayFactor(
  elapsedMs: number,
  halfLifeMs = SUBAGENT_SCORER_HALF_LIFE_MS,
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 1.0;
  if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0) return 1.0;
  return Math.exp((-Math.LN2 * elapsedMs) / halfLifeMs);
}

export function decayArmStats(
  stats: SubagentArmStats,
  nowMs: number,
  halfLifeMs = SUBAGENT_SCORER_HALF_LIFE_MS,
): SubagentArmStats {
  const elapsed = Math.max(0, nowMs - stats.lastUpdatedAt);
  if (elapsed === 0) return stats;
  const gamma = computeTimeDecayFactor(elapsed, halfLifeMs);
  return {
    ...stats,
    decayedN: stats.decayedN * gamma,
    decayedQualitySum: stats.decayedQualitySum * gamma,
    decayedSpeedSum: stats.decayedSpeedSum * gamma,
    decayedEfficiencySum: stats.decayedEfficiencySum * gamma,
    decayedReworkSum: stats.decayedReworkSum * gamma,
    lastUpdatedAt: nowMs,
  };
}

export interface SubagentObservationInput {
  status: "completed" | "failed" | "timed_out" | "cancelled";
  errorKind?: SubagentErrorKind;
  durationMs: number;
  stepCount: number;
  outputTokens?: number;
  outputChars: number;
  tier: SubagentModelTier;
  reworkSignal?: SubagentReworkSignal;
}

export interface SubagentObservationMetrics {
  /** False for cancelled/policy/auth/rate_limit so non-model failures never poison quality history. */
  countsForQuality: boolean;
  /** True when this failure should increment the consecutive-failure circuit breaker. */
  isModelFailure: boolean;
  quality: number;
  speed: number;
  efficiency: number;
  reworkPenalty: number;
}

export function computeObservationMetrics(obs: SubagentObservationInput): SubagentObservationMetrics {
  if (obs.status === "cancelled") {
    return {
      countsForQuality: false,
      isModelFailure: false,
      quality: 0,
      speed: 0,
      efficiency: 0,
      reworkPenalty: 0,
    };
  }
  if (obs.errorKind === "policy" || obs.errorKind === "auth" || obs.errorKind === "rate_limit") {
    return {
      countsForQuality: false,
      isModelFailure: false,
      quality: 0,
      speed: 0,
      efficiency: 0,
      reworkPenalty: 0,
    };
  }

  const weights = TIER_WEIGHTS[obs.tier];
  const isDegenerate = obs.reworkSignal === "degenerate_output"
    || obs.errorKind === "empty_output"
    || (obs.status === "completed" && obs.outputChars < 40 && obs.stepCount === 0);

  let quality = obs.status === "completed" ? 1.0 : 0.0;
  let reworkPenalty = 0.0;
  if (isDegenerate) {
    quality = 0.15;
    reworkPenalty = 0.85;
  } else if (obs.reworkSignal === "rework_escalated") {
    reworkPenalty = REWORK_QUALITY_PENALTY.rework_escalated;
    quality = Math.max(0, quality - reworkPenalty);
  } else if (obs.reworkSignal === "rework_retry") {
    reworkPenalty = REWORK_QUALITY_PENALTY.rework_retry;
    quality = Math.max(0, quality - reworkPenalty);
  }

  const safeDurationMs = Math.max(100, Number.isFinite(obs.durationMs) ? obs.durationMs : weights.targetDurationMs);
  const durationRatio = safeDurationMs / weights.targetDurationMs;
  const speed = 1 / (1 + Math.max(0, Math.log(Math.max(1, durationRatio))));

  const stepRatio = Math.max(1, obs.stepCount) / weights.targetSteps;
  const stepEfficiency = 1 / (1 + Math.max(0, Math.log(Math.max(1, stepRatio))));
  const tokenRatio = obs.outputTokens && obs.outputTokens > 0
    ? obs.outputTokens / weights.targetOutputTokens
    : 1.0;
  const tokenEfficiency = 1 / (1 + Math.max(0, Math.log(Math.max(1, tokenRatio))));
  const efficiency = Math.max(0, Math.min(1, 0.55 * stepEfficiency + 0.45 * tokenEfficiency));

  const isModelFailure = obs.status === "failed" || obs.status === "timed_out" || isDegenerate;

  return {
    countsForQuality: true,
    isModelFailure,
    quality,
    speed,
    efficiency,
    reworkPenalty,
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function resolveHierarchicalPrior(
  candidate: SubagentCandidateArm,
  taskKind: SubagentTaskKind,
  tier: SubagentModelTier,
  hasExactSamples: boolean,
  statsLookup: SubagentStatsLookup,
  nowMs: number,
): { quality: number; speed: number; efficiency: number } {
  const baseQuality = clamp01(candidate.priorQuality || 0.65);
  const baseSpeed = 0.68;
  const baseEfficiency = 0.68;

  // Avoid double-counting the exact bucket when it already has observations.
  const fallbackBucket = !hasExactSamples
    ? (statsLookup.getTierAggregated?.(taskKind, tier, candidate.armKey)
      ?? (taskKind !== "general" ? statsLookup.getTierAggregated?.("general", tier, candidate.armKey) : undefined))
    : (taskKind !== "general" ? statsLookup.getTierAggregated?.("general", tier, candidate.armKey) : undefined);
  if (!fallbackBucket) {
    return { quality: baseQuality, speed: baseSpeed, efficiency: baseEfficiency };
  }
  const decayed = decayArmStats(fallbackBucket, nowMs);
  if (decayed.decayedN < 0.5) {
    return { quality: baseQuality, speed: baseSpeed, efficiency: baseEfficiency };
  }
  // Gently blend cross-bucket signal with cold-start prior (weight capped at 2.0 pseudo-samples)
  const borrowWeight = Math.min(2.0, decayed.decayedN);
  const total = borrowWeight + SUBAGENT_SCORER_PRIOR_WEIGHT;
  const meanQ = decayed.decayedQualitySum / decayed.decayedN;
  const meanS = decayed.decayedSpeedSum / decayed.decayedN;
  const meanE = decayed.decayedEfficiencySum / decayed.decayedN;
  return {
    quality: clamp01((borrowWeight * meanQ + SUBAGENT_SCORER_PRIOR_WEIGHT * baseQuality) / total),
    speed: clamp01((borrowWeight * meanS + SUBAGENT_SCORER_PRIOR_WEIGHT * baseSpeed) / total),
    efficiency: clamp01((borrowWeight * meanE + SUBAGENT_SCORER_PRIOR_WEIGHT * baseEfficiency) / total),
  };
}

/**
 * Pure online scorer for unified cross-engine subagent routing:
 * - Continuous exponential time decay (14d half-life)
 * - Empirical Bayes shrinkage toward cold-start prior (m0 = 3.0)
 * - Quality-first tier-weighted utility
 * - Quality-gated UCB1 exploration (disabled for heavy writes)
 * - Hard guardrails: quality floor demotion + consecutive-failure circuit breaker
 */
export function scoreAndSelectSubagentArm(params: {
  candidates: readonly SubagentCandidateArm[];
  statsLookup: SubagentStatsLookup;
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  readOnly: boolean;
  nowMs?: number;
}): SubagentScoringResult {
  const { candidates, statsLookup, taskKind, tier, readOnly } = params;
  if (candidates.length === 0) {
    throw new Error("当前没有可用的子代理候选模型。");
  }
  const nowMs = params.nowMs ?? Date.now();
  const weights = TIER_WEIGHTS[tier];
  const exploreCoeff = readOnly ? weights.exploreReadOnly : weights.exploreWrite;
  const wantsDiversity = taskKind === "code_review" || taskKind === "architecture_design";

  // Pre-compute decayed exact-bucket stats for total bucket sample count N_bucket (deduped by armKey).
  const exactByArm = new Map<string, SubagentArmStats | undefined>();
  let totalBucketN = 0;
  for (const candidate of candidates) {
    if (exactByArm.has(candidate.armKey)) continue;
    const raw = statsLookup.getExact(taskKind, tier, readOnly, candidate.armKey);
    const decayed = raw ? decayArmStats(raw, nowMs) : undefined;
    exactByArm.set(candidate.armKey, decayed);
    if (decayed) totalBucketN += decayed.decayedN;
  }

  const primaryPool: Array<{ candidate: SubagentCandidateArm; breakdown: SubagentScoreBreakdown }> = [];
  const fallbackPool: Array<{ candidate: SubagentCandidateArm; breakdown: SubagentScoreBreakdown; cooldownUntil: number }> = [];

  for (const candidate of candidates) {
    const exact = exactByArm.get(candidate.armKey);
    const effectiveN = exact?.decayedN ?? 0;
    const prior = resolveHierarchicalPrior(candidate, taskKind, tier, effectiveN >= 0.5, statsLookup, nowMs);

    const m0 = SUBAGENT_SCORER_PRIOR_WEIGHT;
    const estimatedQuality = clamp01(
      effectiveN > 0
        ? (exact!.decayedQualitySum + m0 * prior.quality) / (effectiveN + m0)
        : prior.quality,
    );
    const estimatedSpeed = clamp01(
      effectiveN > 0
        ? (exact!.decayedSpeedSum + m0 * prior.speed) / (effectiveN + m0)
        : prior.speed,
    );
    const estimatedEfficiency = clamp01(
      effectiveN > 0
        ? (exact!.decayedEfficiencySum + m0 * prior.efficiency) / (effectiveN + m0)
        : prior.efficiency,
    );

    const diversityBonus = wantsDiversity && !candidate.isSameEngineAsCaller ? 0.04 : 0;
    const healthPenalty = candidate.healthStatus === "warning" ? 0.08 : 0;
    const loadPenalty = Math.min(0.12, Math.max(0, candidate.inFlightCount) * 0.03);

    const baseScore =
      weights.quality * estimatedQuality
      + weights.speed * estimatedSpeed
      + weights.efficiency * estimatedEfficiency
      + diversityBonus
      - healthPenalty
      - loadPenalty;

    const cooldownUntil = exact?.cooldownUntil ?? 0;
    const isCircuitBroken = cooldownUntil > nowMs;
    const isBelowQualityFloor = effectiveN >= SUBAGENT_QUALITY_FLOOR_MIN_SAMPLES
      && estimatedQuality < weights.qualityFloor;

    let demotedReason: "quality_floor" | "circuit_breaker" | undefined;
    if (isCircuitBroken) demotedReason = "circuit_breaker";
    else if (isBelowQualityFloor) demotedReason = "quality_floor";

    const explorationBonus = !demotedReason && exploreCoeff > 0 && candidates.length > 1
      ? exploreCoeff * Math.sqrt(Math.log(totalBucketN + 2) / (effectiveN + 1))
      : 0;

    const finalScore = baseScore + explorationBonus;
    const breakdown: SubagentScoreBreakdown = {
      armKey: candidate.armKey,
      providerId: candidate.providerId,
      engineKey: candidate.engineKey,
      ...(candidate.model ? { model: candidate.model } : {}),
      ...(candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
      finalScore,
      baseScore,
      estimatedQuality,
      estimatedSpeed,
      estimatedEfficiency,
      explorationBonus,
      diversityBonus,
      healthPenalty,
      loadPenalty,
      effectiveN,
      ...(demotedReason ? { demotedReason } : {}),
    };

    if (demotedReason) {
      fallbackPool.push({ candidate, breakdown, cooldownUntil });
    } else {
      primaryPool.push({ candidate, breakdown });
    }
  }

  primaryPool.sort((a, b) => (
    b.breakdown.finalScore - a.breakdown.finalScore
    || b.breakdown.estimatedQuality - a.breakdown.estimatedQuality
    || a.candidate.armKey.localeCompare(b.candidate.armKey)
  ));

  fallbackPool.sort((a, b) => (
    // Prefer quality-floor fallbacks over actively circuit-broken arms, then earliest cooldown expiry
    (a.cooldownUntil > nowMs ? 1 : 0) - (b.cooldownUntil > nowMs ? 1 : 0)
    || a.cooldownUntil - b.cooldownUntil
    || b.breakdown.baseScore - a.breakdown.baseScore
    || a.candidate.armKey.localeCompare(b.candidate.armKey)
  ));

  const ranked = [
    ...primaryPool.map((p) => p.breakdown),
    ...fallbackPool.map((p) => p.breakdown),
  ];

  if (primaryPool.length > 0) {
    const winner = primaryPool[0]!;
    // Determine whether exploration actually swung the choice over pure exploitation.
    const bestBase = primaryPool.reduce((best, item) => (
      item.breakdown.baseScore > best.breakdown.baseScore ? item : best
    ), primaryPool[0]!);
    const swungByExploration = winner.candidate.armKey !== bestBase.candidate.armKey
      && winner.breakdown.explorationBonus > 0;
    return {
      selected: winner.candidate,
      selectionMode: swungByExploration ? "auto_explore" : "auto_exploit",
      selectedBreakdown: winner.breakdown,
      ranked,
    };
  }

  const fallbackWinner = fallbackPool[0]!;
  return {
    selected: fallbackWinner.candidate,
    selectionMode: "fallback",
    selectedBreakdown: fallbackWinner.breakdown,
    ranked,
  };
}
