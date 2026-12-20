import { isA2UIFenceLanguage, isA2UIToolFenceLanguage } from "../../packages/agent/a2ui.ts";
import { visualKind } from "./agent-visual-source.ts";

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

/** Keep desktop and mobile Markdown dispatch in sync without loading a card renderer for ordinary code. */
export function richFenceKind(language: string) {
  if (isA2UIFenceLanguage(language)) return "a2ui";
  if (isA2UIToolFenceLanguage(language)) return "tool";
  if (isSnippetFenceLanguage(language)) return "card";
  return visualKind(language);
}

export type RichFenceKind = NonNullable<ReturnType<typeof richFenceKind>>;
