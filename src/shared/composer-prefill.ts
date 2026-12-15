export type ComposerPrefillOutcome = "replaced" | "appended" | "already_present";

export interface ComposerPrefillResult {
  text: string;
  cursorOffset: number;
  mode: ComposerPrefillOutcome;
  /** The untouched auto-filled text if this prefill replaced the draft cleanly, else undefined. */
  nextLastPrefilledText: string | undefined;
}

const LIST_ITEM_PREFIX_RE = /^\s*(?:\d+[.、)）]|[-*•])\s+/;
const TRAILING_COLON_RE = /[:：]\s*$/;

/**
 * Computes the best initial caret offset for a prefilled prompt template.
 *
 * For multi-item fill-in templates (e.g. intro line + `1. 字段：` + `2. 字段：`),
 * places the caret right after the first blank slot's colon so the user can start
 * typing immediately. For single-line prompts or already-populated multi-line lists,
 * places the caret at the end.
 */
export function computePrefillCursorOffset(text: string): number {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized) return 0;

  const lines: { start: number; end: number; content: string }[] = [];
  let cursor = 0;
  for (const part of normalized.split("\n")) {
    const end = cursor + part.length;
    lines.push({ start: cursor, end, content: part });
    cursor = end + 1;
  }

  if (lines.length <= 1) {
    return normalized.length;
  }

  // Priority 1: first numbered or bulleted blank slot ending with a colon.
  for (const line of lines) {
    if (LIST_ITEM_PREFIX_RE.test(line.content) && TRAILING_COLON_RE.test(line.content)) {
      return line.end;
    }
  }

  // Priority 2: plain labeled blank fields stacked across lines (e.g. "结果：\n反馈原文：").
  const colonIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const content = lines[i]!.content;
    if (content.trim() && TRAILING_COLON_RE.test(content)) {
      colonIndices.push(i);
    }
  }

  if (colonIndices.length >= 2) {
    const colonSet = new Set(colonIndices);
    for (const idx of colonIndices) {
      if (idx === 0 && colonIndices.length >= 3) {
        // Line 0 is almost certainly an intro heading above 2+ field lines.
        continue;
      }
      const nextLine = lines[idx + 1]?.content ?? "";
      if (nextLine && LIST_ITEM_PREFIX_RE.test(nextLine)) {
        continue;
      }
      if (colonSet.has(idx + 1) || idx === colonIndices[colonIndices.length - 1]) {
        return lines[idx]!.end;
      }
    }
  }

  return normalized.length;
}

/**
 * Merges an incoming prefill template into the existing composer draft without
 * silently discarding user-typed text.
 *
 * - Empty draft or untouched previous prefill -> replaces cleanly.
 * - Identical template already present (full draft or trailing block) -> keeps as-is.
 * - User has typed or edited text -> preserves existing text and appends template below.
 */
export function mergePrefillIntoDraft(
  existingText: string,
  incomingPrompt: string,
  lastPrefilledText?: string,
): ComposerPrefillResult | null {
  const clean = incomingPrompt.replace(/\r\n?/g, "\n").trim();
  if (!clean) return null;

  const existingNormalized = existingText.replace(/\r\n?/g, "\n");
  const existingTrimmed = existingNormalized.trim();
  const templateOffset = computePrefillCursorOffset(clean);

  if (!existingTrimmed) {
    return {
      text: clean,
      cursorOffset: templateOffset,
      mode: "replaced",
      nextLastPrefilledText: clean,
    };
  }

  if (existingTrimmed === clean) {
    const leadingSpaces = existingNormalized.indexOf(clean);
    const baseOffset = leadingSpaces >= 0 ? leadingSpaces : 0;
    return {
      text: existingNormalized,
      cursorOffset: baseOffset + templateOffset,
      mode: "already_present",
      nextLastPrefilledText: lastPrefilledText === clean ? clean : undefined,
    };
  }

  // If the user hasn't edited the previous auto-filled template yet, swapping to another template replaces cleanly.
  if (lastPrefilledText && existingTrimmed === lastPrefilledText.replace(/\r\n?/g, "\n").trim()) {
    return {
      text: clean,
      cursorOffset: templateOffset,
      mode: "replaced",
      nextLastPrefilledText: clean,
    };
  }

  // If the exact template was already appended at the bottom, focus it instead of duplicating.
  const trimmedEnd = existingNormalized.trimEnd();
  if (trimmedEnd.endsWith(`\n\n${clean}`)) {
    const blockStart = trimmedEnd.length - clean.length;
    return {
      text: existingNormalized,
      cursorOffset: blockStart + templateOffset,
      mode: "already_present",
      nextLastPrefilledText: undefined,
    };
  }

  const prefix = `${trimmedEnd}\n\n`;
  return {
    text: `${prefix}${clean}`,
    cursorOffset: prefix.length + templateOffset,
    mode: "appended",
    nextLastPrefilledText: undefined,
  };
}

const composerFlashTimers = new WeakMap<HTMLElement, number>();

/**
 * Triggers a brief accent highlight pulse on the composer container so the user's eye
 * immediately tracks where a prefilled template landed.
 */
export function flashComposerPrefill(textarea: HTMLTextAreaElement | null): void {
  if (!textarea) return;
  const box = textarea.closest(".agent-composer-box") as HTMLElement | null;
  if (!box) return;
  const prevTimer = composerFlashTimers.get(box);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
    composerFlashTimers.delete(box);
  }
  box.removeAttribute("data-prefill-flash");
  // Force a synchronous reflow so rapid consecutive clicks replay the CSS pulse cleanly.
  void box.offsetWidth;
  box.setAttribute("data-prefill-flash", "true");
  const timer = window.setTimeout(() => {
    box.removeAttribute("data-prefill-flash");
    composerFlashTimers.delete(box);
  }, 1000);
  composerFlashTimers.set(box, timer);
}

/**
 * Focuses the composer textarea, places the caret at `cursorOffset`, adjusts vertical
 * scroll cleanly, and pulses the composer frame.
 */
export function applyPrefillFocusToComposer(
  textarea: HTMLTextAreaElement | null,
  cursorOffset: number,
): void {
  if (!textarea) return;
  textarea.focus({ preventScroll: true });
  const textLen = textarea.value.length;
  const clamped = Math.max(0, Math.min(cursorOffset, textLen));
  try {
    textarea.setSelectionRange(clamped, clamped);
  } catch {
    // Ignore unsupported selection range in exotic environments.
  }
  const linesBeforeCaret = textarea.value.slice(0, clamped).split("\n").length;
  if (clamped >= textLen) {
    textarea.scrollTop = textarea.scrollHeight;
  } else if (linesBeforeCaret <= 3) {
    textarea.scrollTop = 0;
  } else {
    textarea.scrollTop = textarea.scrollHeight;
  }
  flashComposerPrefill(textarea);
}
