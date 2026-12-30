import type { MatterRole } from "./protocol.ts";

export type SessionRotationReason =
  | "idle_timeout"
  | "day_boundary"
  | "context_window"
  | "context_input"
  | "manual";

export interface SessionRotationPolicy {
  /** Rotate if idle longer than this threshold (ms). */
  idleTimeoutMs: number;
  /** Rotate if calendar day changed and idle longer than this threshold (ms). */
  dayBoundaryMinIdleMs: number;
  /** Minimum turns before token-pressure rotation triggers. */
  minTurnsForTokenRotation: number;
  /** Rotate when live inputTokens >= ratio * windowTokens. */
  contextWindowRatio: number;
  /** Rotate when live inputTokens >= absolute cap. */
  contextInputTokenCap: number;
}

export const GLOBAL_LOBBY_ROTATION_POLICY: SessionRotationPolicy = {
  idleTimeoutMs: 4 * 60 * 60 * 1000,
  dayBoundaryMinIdleMs: 60 * 60 * 1000,
  minTurnsForTokenRotation: 3,
  contextWindowRatio: 0.6,
  contextInputTokenCap: 64_000,
};

export interface SessionRotationEvaluationInput {
  matterRole?: MatterRole;
  lastActivityAt?: number;
  now: number;
  turnCount: number;
  inputTokens?: number;
  windowTokens?: number;
  policy?: SessionRotationPolicy;
}

export interface SessionRotationDecision {
  shouldRotate: boolean;
  reason?: SessionRotationReason;
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear()
    && da.getMonth() === db.getMonth()
    && da.getDate() === db.getDate()
  );
}

/**
 * Shared implicit session segmentation evaluator.
 * Keeps the user-facing timeline continuous while rotating the underlying
 * engine session cleanly whenever a persistent thread goes idle or grows heavy.
 */
export function evaluateSessionRotation(
  input: SessionRotationEvaluationInput,
): SessionRotationDecision {
  if (input.matterRole !== "global_lobby") {
    return { shouldRotate: false };
  }
  const policy = input.policy ?? GLOBAL_LOBBY_ROTATION_POLICY;
  const lastAt = input.lastActivityAt;
  if (typeof lastAt === "number" && Number.isFinite(lastAt) && lastAt > 0 && input.now > lastAt) {
    const idleMs = input.now - lastAt;
    if (idleMs >= policy.idleTimeoutMs) {
      return { shouldRotate: true, reason: "idle_timeout" };
    }
    if (!sameLocalDay(lastAt, input.now) && idleMs >= policy.dayBoundaryMinIdleMs) {
      return { shouldRotate: true, reason: "day_boundary" };
    }
  }
  if (input.turnCount >= policy.minTurnsForTokenRotation) {
    const { inputTokens, windowTokens } = input;
    if (
      typeof inputTokens === "number"
      && Number.isFinite(inputTokens)
      && inputTokens > 0
    ) {
      if (
        typeof windowTokens === "number"
        && Number.isFinite(windowTokens)
        && windowTokens > 0
        && inputTokens >= windowTokens * policy.contextWindowRatio
      ) {
        return { shouldRotate: true, reason: "context_window" };
      }
      if (inputTokens >= policy.contextInputTokenCap) {
        return { shouldRotate: true, reason: "context_input" };
      }
    }
  }
  return { shouldRotate: false };
}

export function formatSessionSegmentLabel(reason: SessionRotationReason, at: number): string {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const time = `${hh}:${mm}`;
  switch (reason) {
    case "manual":
      return `新话题 · ${time}`;
    case "day_boundary":
      return `新的一天 · ${d.getMonth() + 1}月${d.getDate()}日 ${time}`;
    case "idle_timeout":
      return `新分段 · ${time}`;
    case "context_window":
    case "context_input":
      return `上下文已轻量化 · ${time}`;
  }
}
