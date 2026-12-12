export type StreamCardCategory =
  | "resource"
  | "entity"
  | "suggestion"
  | "handoff"
  | "decision";

export type StreamCardTone =
  | "neutral"
  | "info"
  | "progress"
  | "attention"
  | "success";

export type StreamCardSize = "compact" | "wide" | "fill";

export type StreamCardPillTone =
  | "neutral"
  | "accent"
  | "ready"
  | "busy"
  | "warn"
  | "muted";

export type StreamCardIconTone =
  | "neutral"
  | "accent"
  | "ready"
  | "warn"
  | "muted"
  | "doc"
  | "plan";

export const STREAM_CARD_CATEGORY_DEFAULTS: Record<
  StreamCardCategory,
  { tone: StreamCardTone; size: StreamCardSize }
> = {
  resource: { tone: "neutral", size: "compact" },
  entity: { tone: "progress", size: "compact" },
  suggestion: { tone: "info", size: "compact" },
  handoff: { tone: "neutral", size: "fill" },
  decision: { tone: "attention", size: "fill" },
};

export function resolveStreamCardTone(
  category: StreamCardCategory,
  explicit?: StreamCardTone,
): StreamCardTone {
  return explicit ?? STREAM_CARD_CATEGORY_DEFAULTS[category].tone;
}

export function resolveStreamCardSize(
  category: StreamCardCategory,
  explicit?: StreamCardSize,
): StreamCardSize {
  return explicit ?? STREAM_CARD_CATEGORY_DEFAULTS[category].size;
}
