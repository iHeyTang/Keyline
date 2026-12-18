export type WikiDocWidthMode = "constrained" | "full";

export const WIKI_DOC_WIDTH_STORAGE_KEY = "keyline.projectWiki.docWidthMode";
export const DEFAULT_WIKI_DOC_WIDTH_MODE: WikiDocWidthMode = "constrained";

export function normalizeWikiDocWidthMode(raw: unknown): WikiDocWidthMode {
  return raw === "full" ? "full" : DEFAULT_WIKI_DOC_WIDTH_MODE;
}

export function toggleWikiDocWidthMode(mode: WikiDocWidthMode): WikiDocWidthMode {
  return mode === "full" ? "constrained" : "full";
}

export function readWikiDocWidthMode(
  storage?: Pick<Storage, "getItem"> | null,
): WikiDocWidthMode {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return normalizeWikiDocWidthMode(store?.getItem(WIKI_DOC_WIDTH_STORAGE_KEY));
  } catch {
    return DEFAULT_WIKI_DOC_WIDTH_MODE;
  }
}

export function writeWikiDocWidthMode(
  mode: WikiDocWidthMode,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const normalized = normalizeWikiDocWidthMode(mode);
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(WIKI_DOC_WIDTH_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota/access failures
  }
}
