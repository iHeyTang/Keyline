/** Literal, local match hints only. No input is sent to a tool during discovery. */
export interface ToolRecommendation {
  intents: string[];
  exclude?: string[];
}

export function parseToolRecommendation(raw: unknown): ToolRecommendation | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { intents, exclude = [] } = raw as Record<string, unknown>;
  const phrases = (list: unknown) => {
    if (!Array.isArray(list) || list.length > 24 ||
        !list.every(p => typeof p === "string" && p.trim().length >= 2 && p.length <= 80)) return;
    return [...new Set(list.map(p => p.trim()))];
  };
  const include = phrases(intents);
  const omit = phrases(exclude);
  if (!include?.length || !omit) return;
  return { intents: include, ...(omit.length ? { exclude: omit } : {}) };
}
