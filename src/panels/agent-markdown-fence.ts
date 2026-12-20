// Check the original lines, before remend fills in a synthetic closing fence.
export function isUnclosedFence(lines: string[] | undefined, startLine?: number, endLine?: number): boolean {
  if (!lines || !startLine || !endLine) return false;
  const opening = lines[startLine - 1]?.match(/(`{3,}|~{3,})/)?.[1];
  const closing = lines[endLine - 1]?.match(/^[\s>]*(`{3,}|~{3,})\s*$/)?.[1];
  return !opening || !closing || closing[0] !== opening[0] || closing.length < opening.length;
}

const SNIPPET_LANGUAGES = new Set(["keyline-card", "keyline-snippet", "keyline"]);

export function isSnippetFenceLanguage(language: string): boolean {
  return SNIPPET_LANGUAGES.has(language.trim().toLowerCase());
}
