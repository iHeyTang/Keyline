import type { ReactNode } from "react";
import { tokenizeCode, type CodeTokenKind } from "../../packages/agent/code-syntax.ts";
import "./code-highlight.css";

const TOKEN_CLASS_MAP: Record<Exclude<CodeTokenKind, "plain">, string> = {
  keyword: "kl-tok-kw",
  type: "kl-tok-type",
  function: "kl-tok-fn",
  string: "kl-tok-str",
  number: "kl-tok-num",
  comment: "kl-tok-comment",
  property: "kl-tok-prop",
  boolean: "kl-tok-bool",
  null: "kl-tok-null",
  operator: "kl-tok-op",
  tag: "kl-tok-tag",
  "diff-add": "kl-tok-diff-add",
  "diff-del": "kl-tok-diff-del",
  "diff-hunk": "kl-tok-diff-hunk",
};

/**
 * Renders syntax-highlighted React nodes for any supported language using Keyline's
 * zero-dependency tokenizer. Plain-text segments stay bare strings to keep DOM light.
 */
export function renderHighlightedCode(code: string, language?: string): ReactNode {
  if (!code) return null;
  const tokens = tokenizeCode(code, language);
  if (tokens.length === 1 && tokens[0]?.kind === "plain") {
    return code;
  }
  return tokens.map((tok, idx) => (
    tok.kind === "plain"
      ? tok.value
      : <span key={idx} className={TOKEN_CLASS_MAP[tok.kind]}>{tok.value}</span>
  ));
}
