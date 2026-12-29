export const MAX_DRAFT_QUOTES = 6;
export const MAX_DRAFT_QUOTE_CHARS = 2400;

export interface DraftQuoteLike {
  text: string;
  sourceLabel?: string;
  includeSourceInPrompt?: boolean;
}

export interface SelectionRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SelectionPopoverPositionInput {
  boundingRect: SelectionRectLike;
  lastLineRect?: SelectionRectLike | null;
  containerRect: SelectionRectLike;
  viewportWidth: number;
  viewportHeight: number;
  popoverWidth: number;
  popoverHeight: number;
  gap?: number;
  edgePadding?: number;
}

export interface SelectionPopoverPosition {
  left: number;
  top: number;
  placement: "below" | "above";
}

export interface QuotePreviewPopoverPositionInput {
  anchorRect: SelectionRectLike;
  viewportWidth: number;
  viewportHeight: number;
  popoverWidth: number;
  popoverHeight: number;
  gap?: number;
  edgePadding?: number;
}

export interface QuotePreviewPopoverPosition {
  left: number;
  top: number;
  placement: "above" | "below";
}

export interface SelectionShortcutKeyEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * Normalizes a DOM selection string for quoting:
 * - Converts CRLF/CR and non-breaking spaces cleanly
 * - Strips trailing horizontal whitespace per line
 * - Collapses 3+ consecutive newlines to a single blank line
 * - Clamps overly long selections with an ellipsis
 */
export function extractNormalizedSelectionText(
  raw: string,
  maxChars = MAX_DRAFT_QUOTE_CHARS,
): string {
  const normalized = raw
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!normalized) return "";
  if (normalized.length > maxChars) {
    return `${normalized.slice(0, maxChars).trimEnd()}…`;
  }
  return normalized;
}

/**
 * Formats a single single-line preview label for compact quote chips in the composer.
 */
export function formatQuotePreviewText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Serializes a single quoted excerpt into a Markdown blockquote so sent bubbles render
 * it natively via UserMessageText and LLMs recognize the exact quoted snippet.
 */
export function formatDraftQuoteBlock(quote: DraftQuoteLike): string {
  const clean = extractNormalizedSelectionText(quote.text);
  if (!clean) return "";
  const quotedLines = clean
    .split("\n")
    .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const sourceLabel = quote.includeSourceInPrompt ? quote.sourceLabel?.trim() : "";
  if (sourceLabel) {
    return `【${sourceLabel}】\n${quotedLines}`;
  }
  return quotedLines;
}

/**
 * Prepends formatted quote blocks ahead of the user's message text while keeping
 * directive headers at the very top when passed into `composeComposerPrompt`.
 */
export function prependDraftQuotesToText(
  bodyText: string,
  quotes?: readonly DraftQuoteLike[],
): string {
  const cleanBody = bodyText.trim();
  if (!quotes || quotes.length === 0) return cleanBody;
  const blocks = quotes
    .map((quote) => formatDraftQuoteBlock(quote))
    .filter((block) => block.length > 0);
  if (blocks.length === 0) return cleanBody;
  return cleanBody ? `${blocks.join("\n\n")}\n\n${cleanBody}` : blocks.join("\n\n");
}

/**
 * Computes floating pill popover coordinates near the end of the text selection:
 * - Prefers placing below the selection aligned near the end of the last selected line
 * - Flips above the selection when the bottom would clip the stream container or viewport
 * - Clamps horizontally within viewport margins
 * - Returns `null` when the selection has scrolled completely outside the visible container
 */
export function computeSelectionPopoverPosition(
  input: SelectionPopoverPositionInput,
): SelectionPopoverPosition | null {
  const {
    boundingRect,
    lastLineRect,
    containerRect,
    viewportWidth,
    viewportHeight,
    popoverWidth,
    popoverHeight,
    gap = 8,
    edgePadding = 12,
  } = input;

  if (boundingRect.width <= 0 && boundingRect.height <= 0) return null;

  const visibleTop = Math.max(0, containerRect.top);
  const visibleBottom = Math.min(viewportHeight, containerRect.bottom);
  if (visibleBottom <= visibleTop) return null;

  // Hide when the entire selection has scrolled out of the visible scroll container.
  if (boundingRect.bottom < visibleTop + 4 || boundingRect.top > visibleBottom - 4) {
    return null;
  }

  const anchor = lastLineRect && (lastLineRect.width > 0 || lastLineRect.height > 0)
    ? lastLineRect
    : boundingRect;

  // Align the pill's right edge gently near the end of the selected line (Antigravity style),
  // falling back to centering around short selections.
  const preferredLeft = anchor.width >= popoverWidth * 0.7
    ? anchor.right - popoverWidth * 0.72
    : anchor.left + anchor.width / 2 - popoverWidth / 2;

  const minLeft = Math.max(edgePadding, containerRect.left + 8);
  const maxLeft = Math.max(
    minLeft,
    Math.min(viewportWidth - popoverWidth - edgePadding, containerRect.right - popoverWidth - 8),
  );
  const left = Math.round(Math.max(minLeft, Math.min(maxLeft, preferredLeft)));

  const clampedSelectionBottom = Math.min(boundingRect.bottom, visibleBottom);
  const clampedSelectionTop = Math.max(boundingRect.top, visibleTop);

  const belowTop = clampedSelectionBottom + gap;
  const aboveTop = clampedSelectionTop - popoverHeight - gap;
  const maxBottom = Math.min(viewportHeight - edgePadding, visibleBottom + popoverHeight * 0.4);

  if (belowTop + popoverHeight <= maxBottom) {
    return {
      left,
      top: Math.round(Math.max(edgePadding, belowTop)),
      placement: "below",
    };
  }

  if (aboveTop >= edgePadding) {
    return {
      left,
      top: Math.round(aboveTop),
      placement: "above",
    };
  }

  const fallbackTop = Math.max(
    edgePadding,
    Math.min(viewportHeight - popoverHeight - edgePadding, belowTop),
  );
  return {
    left,
    top: Math.round(fallbackTop),
    placement: "below",
  };
}

/**
 * Anchors a floating quote preview popover above a clicked composer quote chip without
 * altering the composer's layout. Flips below when top viewport clearance is insufficient
 * and clamps horizontally within viewport margins.
 */
export function computeQuotePreviewPopoverPosition(
  input: QuotePreviewPopoverPositionInput,
): QuotePreviewPopoverPosition {
  const {
    anchorRect,
    viewportWidth,
    viewportHeight,
    popoverWidth,
    popoverHeight,
    gap = 6,
    edgePadding = 12,
  } = input;

  const maxLeft = Math.max(edgePadding, viewportWidth - popoverWidth - edgePadding);
  const left = Math.round(Math.max(edgePadding, Math.min(maxLeft, anchorRect.left)));

  const aboveTop = anchorRect.top - popoverHeight - gap;
  const belowTop = anchorRect.bottom + gap;

  if (aboveTop >= edgePadding) {
    return {
      left,
      top: Math.round(aboveTop),
      placement: "above",
    };
  }

  if (belowTop + popoverHeight <= viewportHeight - edgePadding) {
    return {
      left,
      top: Math.round(belowTop),
      placement: "below",
    };
  }

  const spaceAbove = anchorRect.top - edgePadding;
  const spaceBelow = viewportHeight - edgePadding - anchorRect.bottom;
  if (spaceAbove >= spaceBelow) {
    return {
      left,
      top: Math.round(Math.max(edgePadding, aboveTop)),
      placement: "above",
    };
  }
  return {
    left,
    top: Math.round(Math.max(edgePadding, Math.min(viewportHeight - popoverHeight - edgePadding, belowTop))),
    placement: "below",
  };
}

/**
 * Matches Cmd+L / Ctrl+L (primary Quote) and Cmd+E / Ctrl+E (secondary Side Question / Quote to Task)
 * while ignoring IME composition, Alt, Shift, and mismatched platform modifiers.
 */
export function matchSelectionQuoteShortcut(
  event: SelectionShortcutKeyEventLike,
  isMac: boolean,
  hasSecondary: boolean,
): "quote" | "secondary" | null {
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.altKey || event.shiftKey) return null;
  const modMatch = isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (!modMatch) return null;

  const key = event.key.toLowerCase();
  if (key === "l") return "quote";
  if (key === "e" && hasSecondary) return "secondary";
  return null;
}

const EXCLUDED_SELECTION_SELECTOR = [
  "input",
  "textarea",
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  ".pp-inline-edit-composer",
  ".agent-composer",
  ".kl-stream-quote-popover",
  ".agent-empty",
  ".pp-sidechat-empty",
  "[data-quote-ignore='true']",
].join(", ");

function closestElementOf(node: Node | null): Element | null {
  if (!node) return null;
  if (node.nodeType === 1) return node as Element;
  return node.parentElement;
}

/**
 * Validates that a DOM selection Range lives inside the conversation stream container
 * and does not originate inside editable inputs, empty states, or the quote bar itself.
 */
export function isQuoteEligibleSelectionRange(
  container: HTMLElement,
  range: Range,
): boolean {
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return false;
  }
  const startEl = closestElementOf(range.startContainer);
  const endEl = closestElementOf(range.endContainer);
  if (!startEl || !endEl) return false;
  if (startEl.closest(EXCLUDED_SELECTION_SELECTOR) || endEl.closest(EXCLUDED_SELECTION_SELECTOR)) {
    return false;
  }
  // Avoid triggering when a user drags strictly inside a single button's label.
  const startBtn = startEl.closest("button");
  if (startBtn && startBtn === endEl.closest("button")) {
    return false;
  }
  return true;
}
