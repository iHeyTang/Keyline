/**
 * Global macOS WKWebView IME syllable-separator space sanitizer.
 *
 * When typing raw Latin letters while Chinese Pinyin IME (e.g. macOS built-in
 * Simplified Pinyin) is active, the IME inserts syllable separator spaces
 * (U+2006 SIX-PER-EM SPACE or U+0020 ASCII SPACE) into the marked text
 * (e.g. "bai du", "gi t hu b", "key line").
 *
 * In macOS WKWebView, ending composition via Chinese/English toggle (CapsLock /
 * Shift / input source switch) or Enter can commit the raw marked text verbatim
 * without stripping those intermediate syllable spaces.
 *
 * This module tracks composition sessions at the document capture phase and,
 * when composition ends with IME-injected syllable spaces still present, strips
 * only the syllable separators inside the committed composition range while
 * keeping React controlled input state and caret position synchronized.
 */

const SIX_PER_EM_SPACE = "\u2006";
const SIX_PER_EM_SPACE_RE = /\u2006/g;
const ALL_IME_SPACES_RE = /[ \u2006]/g;
const INTERNAL_IME_SPACES_RE = /(\S)[ \u2006]+(?=\S)/g;
const INTERNAL_PINYIN_SPACE_RE = /(?:[A-Za-z][ \u2006]+\S|\S[ \u2006]+[A-Za-z])/;
const TRAILING_PUNCTUATION_RE = /^[.,;:!?。，；：！？、/\-_@~`'"()[\]{}<>+=*#$%^&|\\]+$/;
const RECENT_KEYDOWN_WINDOW_MS = 1000;
const PENDING_SANITIZE_WINDOW_MS = 80;

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "url", "tel", "email"]);
const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "Fn",
  "FnLock",
  "Hyper",
  "Super",
  "Symbol",
  "NumLock",
  "ScrollLock",
]);

export interface CompositionSessionState {
  beforeValue: string;
  startOffset: number;
  endOffset: number;
  lastUpdateData: string;
  keydownCount: number;
  incrementalCharUpdates: number;
  sawSpaceKeyDown: boolean;
  hadAutoInsertedSeparator: boolean;
}

export interface SanitizeTextResult {
  nextValue: string;
  nextCaret: number;
}

export interface KeyDownMeta {
  key?: string;
  code?: string;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

function countSpaces(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === " " || ch === SIX_PER_EM_SPACE) count += 1;
  }
  return count;
}

function normalizeImeSpaces(text: string): string {
  return text.replace(SIX_PER_EM_SPACE_RE, " ");
}

function stripInternalImeSpaces(text: string): string {
  return text
    .replace(SIX_PER_EM_SPACE_RE, "")
    .replace(INTERNAL_IME_SPACES_RE, "$1");
}

export function hasInternalPinyinSpace(text: string): boolean {
  return INTERNAL_PINYIN_SPACE_RE.test(text);
}

export function isSpaceKeyDown(meta: KeyDownMeta): boolean {
  // Ignore modified Space chords (e.g. Ctrl+Space / Cmd+Space input source switchers).
  if (meta.ctrlKey || meta.metaKey || meta.altKey) return false;
  return meta.code === "Space" || meta.key === " " || meta.keyCode === 32;
}

export function isModifierOnlyKeyDown(meta: KeyDownMeta): boolean {
  return typeof meta.key === "string" && MODIFIER_KEYS.has(meta.key);
}

export function createCompositionSession(
  beforeValue: string,
  selectionStart: number | null,
  selectionEnd: number | null,
): CompositionSessionState {
  const start = selectionStart ?? beforeValue.length;
  const end = selectionEnd ?? start;
  return {
    beforeValue,
    startOffset: start,
    endOffset: end,
    lastUpdateData: "",
    keydownCount: 0,
    incrementalCharUpdates: 0,
    sawSpaceKeyDown: false,
    hadAutoInsertedSeparator: false,
  };
}

export function recordSessionKeyDown(
  session: CompositionSessionState,
  meta: KeyDownMeta,
): void {
  if (isSpaceKeyDown(meta)) {
    session.sawSpaceKeyDown = true;
    return;
  }
  if (!isModifierOnlyKeyDown(meta) && !meta.ctrlKey && !meta.metaKey && !meta.altKey) {
    session.keydownCount += 1;
  }
}

export function recordSessionUpdate(
  session: CompositionSessionState,
  data: string,
  hasKeyboardInput: boolean,
): void {
  const prev = session.lastUpdateData;
  const curr = data ?? "";
  const prevCompact = prev.replace(ALL_IME_SPACES_RE, "");
  const currCompact = curr.replace(ALL_IME_SPACES_RE, "");
  const compactGrowth = currCompact.length - prevCompact.length;

  if (compactGrowth === 1) {
    session.incrementalCharUpdates += 1;
  }

  if (curr.includes(SIX_PER_EM_SPACE)) {
    session.hadAutoInsertedSeparator = true;
  } else if (
    !session.sawSpaceKeyDown
    && !curr.endsWith(" ")
    && hasInternalPinyinSpace(curr)
  ) {
    const prevSpaces = countSpaces(prev);
    const currSpaces = countSpaces(curr);

    // Detect IME syllable splitting during incremental typing:
    // e.g. "bai" -> "bai d", "nin" -> "ni na", "b" -> "b d" (Shuangpin).
    if (
      prev.length > 0
      && currSpaces > prevSpaces
      && compactGrowth > 0
      && compactGrowth <= 3
    ) {
      session.hadAutoInsertedSeparator = true;
    } else if (
      prev.length === 0
      && hasKeyboardInput
      && currCompact.length <= 6
      && currSpaces >= 1
    ) {
      // Coalesced initial update (e.g. fast typing before first compositionupdate).
      session.hadAutoInsertedSeparator = true;
    }
  }

  session.lastUpdateData = curr;
}

/**
 * Infer committed text when a browser fires `compositionend` with empty `data`
 * while keeping the uncommitted marked text in the field.
 */
export function resolveCommittedText(
  session: CompositionSessionState,
  currentValue: string,
  eventData: string | null | undefined,
): string {
  if (typeof eventData === "string" && eventData.length > 0) {
    return eventData;
  }
  if (!session.lastUpdateData) {
    return "";
  }
  const beforePrefix = session.beforeValue.slice(0, session.startOffset);
  const beforeSuffix = session.beforeValue.slice(session.endOffset);
  if (
    currentValue.startsWith(beforePrefix)
    && currentValue.endsWith(beforeSuffix)
    && currentValue.length >= beforePrefix.length + beforeSuffix.length
  ) {
    return currentValue.slice(beforePrefix.length, currentValue.length - beforeSuffix.length);
  }
  return "";
}

/**
 * Decide whether committed composition text contains IME-injected Pinyin
 * syllable separator spaces that should be stripped, returning the cleaned
 * text or `null` if no cleanup should occur.
 */
export function resolveSanitizedComposition(
  session: CompositionSessionState | undefined,
  committed: string,
  hasKeyboardInput: boolean,
): string | null {
  if (!committed) return null;

  const hasSixPerEm = committed.includes(SIX_PER_EM_SPACE);
  const canStripAsciiSyllables = Boolean(
    session
    && session.hadAutoInsertedSeparator
    && !session.sawSpaceKeyDown
    && (session.keydownCount > 0 || hasKeyboardInput || session.incrementalCharUpdates >= 2)
    && session.lastUpdateData.length > 0
    && hasInternalPinyinSpace(session.lastUpdateData),
  );

  if (canStripAsciiSyllables && session) {
    const normLast = normalizeImeSpaces(session.lastUpdateData);
    const normCommitted = normalizeImeSpaces(committed);
    const lowerLast = normLast.toLowerCase();
    const lowerCommitted = normCommitted.toLowerCase();

    if (lowerCommitted === lowerLast) {
      const cleaned = stripInternalImeSpaces(committed);
      return cleaned !== committed ? cleaned : null;
    }

    if (
      lowerCommitted.startsWith(lowerLast)
      && committed.length > session.lastUpdateData.length
    ) {
      const trailing = committed.slice(session.lastUpdateData.length);
      if (TRAILING_PUNCTUATION_RE.test(trailing)) {
        const prefix = committed.slice(0, session.lastUpdateData.length);
        const cleaned = stripInternalImeSpaces(prefix) + trailing.replace(SIX_PER_EM_SPACE_RE, "");
        return cleaned !== committed ? cleaned : null;
      }
    }
  }

  if (hasSixPerEm) {
    const cleaned = committed.replace(SIX_PER_EM_SPACE_RE, "");
    return cleaned !== committed ? cleaned : null;
  }

  return null;
}

/**
 * Replace only the exact committed composition range inside `currentValue`
 * and compute the adjusted caret offset.
 */
export function applySanitizedCompositionToText(
  currentValue: string,
  caret: number | null,
  committed: string,
  cleaned: string,
  sessionStartOffset?: number,
): SanitizeTextResult | null {
  if (!committed || committed === cleaned) return null;

  if (typeof caret === "number" && caret >= committed.length) {
    const start = caret - committed.length;
    if (currentValue.slice(start, caret) === committed) {
      return {
        nextValue: currentValue.slice(0, start) + cleaned + currentValue.slice(caret),
        nextCaret: start + cleaned.length,
      };
    }
  }

  if (
    typeof sessionStartOffset === "number"
    && sessionStartOffset >= 0
    && sessionStartOffset + committed.length <= currentValue.length
    && currentValue.slice(sessionStartOffset, sessionStartOffset + committed.length) === committed
  ) {
    return {
      nextValue:
        currentValue.slice(0, sessionStartOffset)
        + cleaned
        + currentValue.slice(sessionStartOffset + committed.length),
      nextCaret: sessionStartOffset + cleaned.length,
    };
  }

  return null;
}

type EditableTextElement = HTMLInputElement | HTMLTextAreaElement;

function isEligibleTextControl(target: EventTarget | null): target is EditableTextElement {
  if (!target || typeof target !== "object") return false;
  const el = target as Partial<EditableTextElement>;
  const tagName = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tagName === "TEXTAREA") {
    return !el.readOnly && !el.disabled;
  }
  if (tagName === "INPUT") {
    const type = typeof (el as HTMLInputElement).type === "string"
      ? (el as HTMLInputElement).type.toLowerCase()
      : "text";
    return TEXT_INPUT_TYPES.has(type) && !el.readOnly && !el.disabled;
  }
  return false;
}

function readSelection(el: EditableTextElement): { start: number | null; end: number | null } {
  try {
    return {
      start: typeof el.selectionStart === "number" ? el.selectionStart : null,
      end: typeof el.selectionEnd === "number" ? el.selectionEnd : null,
    };
  } catch {
    return { start: null, end: null };
  }
}

function getNativeValueSetter(el: EditableTextElement): ((value: string) => void) | undefined {
  const proto = el.tagName.toUpperCase() === "TEXTAREA"
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  return Object.getOwnPropertyDescriptor(proto, "value")?.set;
}

function writeElementValueAndCaret(
  el: EditableTextElement,
  nextValue: string,
  nextCaret: number,
): void {
  // Use the native prototype setter so React's own-property value tracker keeps
  // the pre-cleaned value and recognizes our follow-up `input` event as a change.
  const nativeSetter = getNativeValueSetter(el);
  if (nativeSetter) {
    nativeSetter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  try {
    el.setSelectionRange(nextCaret, nextCaret);
  } catch {
    // Non-selectable input types (e.g. email) do not support setSelectionRange.
  }
}

interface PendingSanitize {
  committed: string;
  cleaned: string;
  startOffset?: number;
  expiresAt: number;
}

/**
 * Install capture-phase document listeners that sanitize macOS WKWebView IME
 * Pinyin syllable spaces across every `<input>` and `<textarea>` in the window.
 *
 * Returns a cleanup function that removes all installed listeners.
 */
export function installImePinyinSpaceFix(
  doc: Document = document,
  now: () => number = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
): () => void {
  const sessions = new WeakMap<EditableTextElement, CompositionSessionState>();
  const lastNonSpaceKeyDown = new WeakMap<EditableTextElement, number>();
  const pending = new WeakMap<EditableTextElement, PendingSanitize>();
  const dispatching = new WeakSet<EditableTextElement>();

  const hasRecentKeyboardInput = (el: EditableTextElement): boolean => {
    const ts = lastNonSpaceKeyDown.get(el);
    return ts !== undefined && now() - ts <= RECENT_KEYDOWN_WINDOW_MS;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target;
    if (!isEligibleTextControl(target)) return;
    const meta: KeyDownMeta = {
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
    };
    if (!isSpaceKeyDown(meta) && !isModifierOnlyKeyDown(meta) && !meta.ctrlKey && !meta.metaKey && !meta.altKey) {
      lastNonSpaceKeyDown.set(target, now());
    }
    const session = sessions.get(target);
    if (session) {
      recordSessionKeyDown(session, meta);
    }
  };

  const onCompositionStart = (event: CompositionEvent) => {
    const target = event.target;
    if (!isEligibleTextControl(target)) return;
    pending.delete(target);
    const { start, end } = readSelection(target);
    sessions.set(target, createCompositionSession(target.value, start, end));
  };

  const onCompositionUpdate = (event: CompositionEvent) => {
    const target = event.target;
    if (!isEligibleTextControl(target)) return;
    let session = sessions.get(target);
    if (!session) {
      const { start, end } = readSelection(target);
      session = createCompositionSession(target.value, start, end);
      sessions.set(target, session);
    }
    recordSessionUpdate(
      session,
      event.data ?? "",
      session.keydownCount > 0 || hasRecentKeyboardInput(target),
    );
  };

  const onCompositionEnd = (event: CompositionEvent) => {
    const target = event.target;
    if (!isEligibleTextControl(target)) return;
    const session = sessions.get(target);
    sessions.delete(target);

    const committed = session
      ? resolveCommittedText(session, target.value, event.data)
      : (event.data ?? "");
    const cleaned = resolveSanitizedComposition(
      session,
      committed,
      hasRecentKeyboardInput(target),
    );
    if (cleaned === null) return;

    const { start: caret } = readSelection(target);
    const applied = applySanitizedCompositionToText(
      target.value,
      caret,
      committed,
      cleaned,
      session?.startOffset,
    );

    if (applied) {
      writeElementValueAndCaret(target, applied.nextValue, applied.nextCaret);
      dispatching.add(target);
      try {
        const syntheticInput = typeof InputEvent === "function"
          ? new InputEvent("input", {
              bubbles: true,
              cancelable: false,
              inputType: "insertReplacementText",
              data: cleaned,
            })
          : new Event("input", { bubbles: true });
        target.dispatchEvent(syntheticInput);
      } finally {
        dispatching.delete(target);
      }
      return;
    }

    // Fallback when a browser emits compositionend before committing the final
    // value to the DOM: clean it in capture phase of the imminent `input` event.
    pending.set(target, {
      committed,
      cleaned,
      startOffset: session?.startOffset,
      expiresAt: now() + PENDING_SANITIZE_WINDOW_MS,
    });
  };

  const onInput = (event: Event) => {
    const target = event.target;
    if (!isEligibleTextControl(target) || dispatching.has(target)) return;

    const entry = pending.get(target);
    if (entry) {
      pending.delete(target);
      if (now() <= entry.expiresAt) {
        const { start: caret } = readSelection(target);
        const applied = applySanitizedCompositionToText(
          target.value,
          caret,
          entry.committed,
          entry.cleaned,
          entry.startOffset,
        );
        if (applied) {
          writeElementValueAndCaret(target, applied.nextValue, applied.nextCaret);
          return;
        }
      }
    }

    // Defensive cleanup: if U+2006 ever lands outside an active composition
    // (for example, committed via a non-standard IME path without compositionend),
    // strip U+2006 immediately before React observes the input event.
    if (!sessions.has(target) && !(event as InputEvent).isComposing && target.value.includes(SIX_PER_EM_SPACE)) {
      const { start: caret } = readSelection(target);
      const beforeCaret = caret !== null ? target.value.slice(0, caret) : target.value;
      const removedBeforeCaret = beforeCaret.length - beforeCaret.replace(SIX_PER_EM_SPACE_RE, "").length;
      const nextValue = target.value.replace(SIX_PER_EM_SPACE_RE, "");
      const nextCaret = caret !== null ? Math.max(0, caret - removedBeforeCaret) : nextValue.length;
      writeElementValueAndCaret(target, nextValue, nextCaret);
    }
  };

  const onBlur = (event: FocusEvent) => {
    const target = event.target;
    if (!isEligibleTextControl(target)) return;
    const activeSession = sessions.get(target);
    if (!activeSession) {
      pending.delete(target);
      return;
    }
    // Defer cleanup briefly so a trailing compositionend emitted right after blur
    // still sees the session, while preventing leaks if compositionend never fires.
    setTimeout(() => {
      if (sessions.get(target) === activeSession) {
        sessions.delete(target);
      }
      pending.delete(target);
    }, PENDING_SANITIZE_WINDOW_MS);
  };

  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("compositionstart", onCompositionStart, true);
  doc.addEventListener("compositionupdate", onCompositionUpdate, true);
  doc.addEventListener("compositionend", onCompositionEnd, true);
  doc.addEventListener("input", onInput, true);
  doc.addEventListener("blur", onBlur, true);

  return () => {
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("compositionstart", onCompositionStart, true);
    doc.removeEventListener("compositionupdate", onCompositionUpdate, true);
    doc.removeEventListener("compositionend", onCompositionEnd, true);
    doc.removeEventListener("input", onInput, true);
    doc.removeEventListener("blur", onBlur, true);
  };
}
