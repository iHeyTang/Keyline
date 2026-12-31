import type {
  PresenceAmbientStatus,
  PresenceInflectionKind,
  PresenceLevel,
  PresencePersistedState,
  RhythmSnapshot,
} from "./types.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const MIN_ENGAGEMENT_SCORE = 0.25;
export const MAX_ENGAGEMENT_SCORE = 1.5;
export const DEFAULT_ENGAGEMENT_SCORE = 1.0;

export const BASE_DAILY_BUDGET: Record<PresenceLevel, number> = {
  quiet: 0,
  balanced: 3,
  active: 6,
};

export const BASE_COOLDOWN_MS: Record<PresenceLevel, number> = {
  quiet: Number.POSITIVE_INFINITY,
  balanced: 90 * MINUTE_MS,
  active: 45 * MINUTE_MS,
};

const SIGNAL_COOLDOWN_MS: Record<PresenceInflectionKind, number> = {
  first_active_today: 20 * HOUR_MS,
  long_focus_stretch: 150 * MINUTE_MS,
  late_work_hours: 20 * HOUR_MS,
  heavy_task_finished: 120 * MINUTE_MS,
  return_after_break: 4 * HOUR_MS,
};

export interface GatekeeperDecision {
  allow: boolean;
  reason: string;
  signalKind?: PresenceInflectionKind;
  effectiveDailyBudget: number;
  effectiveCooldownMs: number;
}

export function clampEngagementScore(score: number): number {
  if (!Number.isFinite(score)) return DEFAULT_ENGAGEMENT_SCORE;
  return Math.round(Math.min(MAX_ENGAGEMENT_SCORE, Math.max(MIN_ENGAGEMENT_SCORE, score)) * 100) / 100;
}

export function adjustEngagementScore(
  current: number,
  outcome: "reply" | "ignored" | "snooze" | "dismiss",
): number {
  const delta =
    outcome === "reply" ? 0.15
    : outcome === "ignored" ? -0.12
    : -0.22;
  return clampEngagementScore(current + delta);
}

export function computeEffectiveDailyBudget(level: PresenceLevel, engagementScore: number): number {
  const base = BASE_DAILY_BUDGET[level];
  if (base <= 0) return 0;
  if (engagementScore <= 0.45) {
    return Math.max(1, Math.floor(base / 2));
  }
  return base;
}

export function computeEffectiveCooldownMs(level: PresenceLevel, engagementScore: number): number {
  const base = BASE_COOLDOWN_MS[level];
  if (!Number.isFinite(base)) return base;
  const score = clampEngagementScore(engagementScore);
  return Math.round(base / score);
}

export function detectRhythmInflection(
  rhythm: RhythmSnapshot,
  state: PresencePersistedState,
): PresenceInflectionKind | null {
  const candidates: PresenceInflectionKind[] = [];

  if (rhythm.isFirstActiveToday) {
    candidates.push("first_active_today");
  }

  if (
    rhythm.justCompletedHeavyTaskTitle
    && (rhythm.justCompletedHeavyTaskDurationMin ?? 0) >= 3
  ) {
    candidates.push("heavy_task_finished");
  }

  const lateThresholdMinute =
    state.settings.learnSchedule && rhythm.observedDays >= 3 && rhythm.typicalEndMinute !== null
      ? Math.max(18 * 60, rhythm.typicalEndMinute + 25)
      : 19 * 60 + 30;
  if (
    rhythm.minuteOfDay >= lateThresholdMinute
    && rhythm.hourOfDay < 24
    && rhythm.continuousActiveMinutes >= 20
  ) {
    candidates.push("late_work_hours");
  }

  if (rhythm.continuousActiveMinutes >= 90) {
    candidates.push("long_focus_stretch");
  }

  if ((rhythm.returnedAfterBreakMinutes ?? 0) >= 45) {
    candidates.push("return_after_break");
  }

  for (const kind of candidates) {
    const lastAt = state.lastSignalAtByKind[kind] ?? 0;
    if (rhythm.now - lastAt >= SIGNAL_COOLDOWN_MS[kind]) {
      return kind;
    }
  }

  return null;
}

export function evaluatePresenceGate(
  rhythm: RhythmSnapshot,
  state: PresencePersistedState,
  options?: { hasActiveCue?: boolean; forceSignal?: PresenceInflectionKind },
): GatekeeperDecision {
  const level = state.settings.level;
  const effectiveDailyBudget = computeEffectiveDailyBudget(level, state.engagementScore);
  const effectiveCooldownMs = computeEffectiveCooldownMs(level, state.engagementScore);

  if (options?.forceSignal) {
    return {
      allow: true,
      reason: "forced",
      signalKind: options.forceSignal,
      effectiveDailyBudget,
      effectiveCooldownMs,
    };
  }

  if (level === "quiet") {
    return { allow: false, reason: "level_quiet", effectiveDailyBudget, effectiveCooldownMs };
  }

  if (state.settings.snoozedUntil && rhythm.now < state.settings.snoozedUntil) {
    return { allow: false, reason: "snoozed", effectiveDailyBudget, effectiveCooldownMs };
  }

  if (options?.hasActiveCue) {
    return { allow: false, reason: "cue_already_active", effectiveDailyBudget, effectiveCooldownMs };
  }

  if (rhythm.isFullscreenOrMeeting) {
    return { allow: false, reason: "fullscreen_or_meeting", effectiveDailyBudget, effectiveCooldownMs };
  }

  if (rhythm.pendingAttentionCount > 0) {
    return { allow: false, reason: "pending_attention", effectiveDailyBudget, effectiveCooldownMs };
  }

  if (rhythm.activeRunningTasks > 0) {
    return { allow: false, reason: "active_running_tasks", effectiveDailyBudget, effectiveCooldownMs };
  }

  const cuesToday = state.cuesTodayDate === rhythm.localDateKey ? state.cuesTodayCount : 0;
  if (cuesToday >= effectiveDailyBudget) {
    return { allow: false, reason: "daily_budget_exhausted", effectiveDailyBudget, effectiveCooldownMs };
  }

  if (state.lastCueAt && rhythm.now - state.lastCueAt < effectiveCooldownMs) {
    return { allow: false, reason: "global_cooldown", effectiveDailyBudget, effectiveCooldownMs };
  }

  // Avoid interrupting the user in the middle of an active chat exchange.
  if (rhythm.lastChatTurnMinutesAgo !== null && rhythm.lastChatTurnMinutesAgo < 10) {
    return { allow: false, reason: "recent_chat_turn", effectiveDailyBudget, effectiveCooldownMs };
  }

  const signalKind = detectRhythmInflection(rhythm, state);
  if (!signalKind) {
    return { allow: false, reason: "no_inflection", effectiveDailyBudget, effectiveCooldownMs };
  }

  // Avoid popping up mid-keystroke for non-transition nudges.
  if (
    signalKind !== "first_active_today"
    && signalKind !== "heavy_task_finished"
    && rhythm.idleSeconds < 8
  ) {
    return { allow: false, reason: "user_actively_typing", effectiveDailyBudget, effectiveCooldownMs };
  }

  return {
    allow: true,
    reason: "inflection_approved",
    signalKind,
    effectiveDailyBudget,
    effectiveCooldownMs,
  };
}

export function computeAmbientStatus(rhythm: RhythmSnapshot): PresenceAmbientStatus {
  if (rhythm.activeRunningTasks > 0) {
    return {
      scene: "thinking",
      label: "陪你推进中",
      mood: "focused",
      updatedAt: rhythm.now,
    };
  }
  if (rhythm.justCompletedHeavyTaskTitle) {
    return {
      scene: "happy",
      label: "刚收完一波活",
      mood: "warm",
      updatedAt: rhythm.now,
    };
  }
  if (rhythm.hourOfDay >= 22 || rhythm.hourOfDay < 5) {
    return {
      scene: "sleepy",
      label: "夜深陪跑中",
      mood: "gentle",
      updatedAt: rhythm.now,
    };
  }
  if (rhythm.continuousActiveMinutes >= 60) {
    return {
      scene: "focused",
      label: "陪你专注中",
      mood: "calm",
      updatedAt: rhythm.now,
    };
  }
  if (rhythm.hourOfDay >= 5 && rhythm.hourOfDay < 11) {
    return {
      scene: "idle",
      label: "工位就绪",
      mood: "warm",
      updatedAt: rhythm.now,
    };
  }
  return {
    scene: "idle",
    label: "随时搭把手",
    mood: "calm",
    updatedAt: rhythm.now,
  };
}
