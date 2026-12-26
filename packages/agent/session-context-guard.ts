import type { ChannelSession } from "./protocol.ts";
import type { RuntimeContextUsage } from "./runtime-adapter.ts";

export type SessionRotationReason = "window" | "input" | "turns";

/**
 * Decides whether a long-running 1:1 or Matter external CLI session should
 * softly rotate to a fresh session on the next turn so context saturation
 * never silently degrades reasoning quality or crashes the CLI.
 *
 * Intentionally more conservative than external group chat rotation so prompt
 * caches stay warm across normal multi-turn engineering sessions.
 */
export function evaluateExternalSessionRotation(
  session: Pick<ChannelSession, "contextInputTokens" | "contextWindowTokens" | "contextTurnCount"> | undefined,
): SessionRotationReason | undefined {
  if (!session) return undefined;
  const turns = session.contextTurnCount ?? 0;
  if (turns < 6) return undefined;
  const inputTokens = session.contextInputTokens ?? 0;
  const windowTokens = session.contextWindowTokens ?? 0;
  if (windowTokens > 0 && inputTokens >= Math.floor(windowTokens * 0.78)) {
    return "window";
  }
  if (inputTokens >= 128_000) {
    return "input";
  }
  if (!inputTokens && turns >= 36) {
    return "turns";
  }
  return undefined;
}

export function createSessionUsageTracker(
  onUsage: (usage: RuntimeContextUsage) => void,
): (usage: RuntimeContextUsage) => void {
  return ({ inputTokens, windowTokens }: RuntimeContextUsage) => {
    if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) return;
    onUsage({
      inputTokens,
      ...(windowTokens && Number.isSafeInteger(windowTokens) && windowTokens > 0
        ? { windowTokens }
        : {}),
    });
  };
}

export function buildSessionRotationSummaryNote(
  reason: SessionRotationReason,
  fallbackContext?: string,
): string {
  const reasonLabel = reason === "window"
    ? "上下文窗口已接近上限"
    : reason === "input"
      ? "单次上下文输入已超过安全水位"
      : "连续轮次较长";
  const header = `【上下文已平滑轮换（${reasonLabel}）】以下是前序进展摘要，请无缝延续之前的工作状态与决策，无需重复寒暄。`;
  return fallbackContext?.trim()
    ? `${header}\n\n${fallbackContext.trim()}`
    : header;
}
