/**
 * IME composition guard for macOS WKWebView / Safari and Chromium.
 *
 * In Safari / macOS WKWebView (WebKit bug #165004), pressing Enter in a CJK IME
 * (for example, committing raw English letters like "review" while Chinese Pinyin
 * is active, or confirming a candidate) fires `compositionend` BEFORE `keydown(Enter)`.
 * By the time `onKeyDown` runs, `event.isComposing` is already `false` and `keyCode`
 * is `13` instead of `229`, causing naive Enter-to-send handlers to submit prematurely.
 *
 * This guard tracks both active composition AND a single-shot post-composition grace
 * window (using native event timestamps with monotonic fallback) so that the trailing
 * ghost Enter/Escape keydown is reliably swallowed without delaying genuine subsequent
 * key presses.
 */

export const DEFAULT_POST_COMPOSITION_WINDOW_MS = 120;

export interface ImeEventLike {
  timeStamp?: number;
  nativeEvent?: { timeStamp?: number };
}

export interface ImeKeyEventLike extends ImeEventLike {
  key: string;
  keyCode?: number;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
    timeStamp?: number;
  };
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface ImeGuardKeyOptions {
  /** Keys guarded during the post-composition ghost window. Defaults to ["Enter", "Escape"]. */
  keys?: readonly string[];
  /** Call preventDefault() on a post-composition ghost keydown (never during active IME). Defaults to true. */
  preventDefaultOnGhost?: boolean;
  /** Call stopPropagation() on a post-composition ghost keydown (e.g. Escape inside a dialog). Defaults to false. */
  stopPropagationOnGhost?: boolean;
}

export interface ImeCompositionGuard {
  onCompositionStart: () => void;
  onCompositionEnd: (event?: ImeEventLike) => void;
  onBlur: () => void;
  isComposing: (event?: ImeKeyEventLike) => boolean;
  shouldIgnoreKeyDown: (event: ImeKeyEventLike, options?: ImeGuardKeyOptions) => boolean;
}

function readEventTimeStamp(event?: ImeEventLike): number | undefined {
  const ts = event?.nativeEvent?.timeStamp ?? event?.timeStamp;
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

export function createImeCompositionGuard(
  options: {
    windowMs?: number;
    now?: () => number;
  } = {},
): ImeCompositionGuard {
  const windowMs = options.windowMs ?? DEFAULT_POST_COMPOSITION_WINDOW_MS;
  const now = options.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));

  let composing = false;
  let endedWallMs = 0;
  let endedEventTs: number | undefined;

  const clearPending = () => {
    endedWallMs = 0;
    endedEventTs = undefined;
  };

  const isActiveImeEvent = (event?: ImeKeyEventLike): boolean => {
    if (composing) return true;
    if (!event) return false;
    const nativeComposing = event.nativeEvent?.isComposing ?? event.isComposing ?? false;
    const keyCode = event.nativeEvent?.keyCode ?? event.keyCode;
    return Boolean(nativeComposing || keyCode === 229 || event.key === "Process");
  };

  return {
    onCompositionStart() {
      composing = true;
      clearPending();
    },

    onCompositionEnd(event) {
      composing = false;
      endedWallMs = now();
      endedEventTs = readEventTimeStamp(event);
    },

    onBlur() {
      composing = false;
      clearPending();
    },

    isComposing(event) {
      return isActiveImeEvent(event);
    },

    shouldIgnoreKeyDown(event, keyOptions) {
      if (isActiveImeEvent(event)) {
        return true;
      }

      if (endedWallMs > 0 || endedEventTs !== undefined) {
        const keys = keyOptions?.keys ?? ["Enter", "Escape"];
        const hasModifier = Boolean(event.shiftKey || event.altKey || event.ctrlKey || event.metaKey);
        const keyTs = readEventTimeStamp(event);

        let elapsed: number;
        if (endedEventTs !== undefined && keyTs !== undefined && Math.abs(keyTs - endedEventTs) < 60_000) {
          elapsed = keyTs - endedEventTs;
        } else {
          elapsed = now() - endedWallMs;
        }

        const withinGhostWindow = elapsed >= -5 && elapsed <= windowMs;
        // Always consume/clear once a post-composition keydown is observed:
        // - If it's the ghost Enter/Escape, swallow it once and immediately re-arm for the user's next real press.
        // - If it's Space/digit/letter (e.g. candidate selection), clear immediately so a fast follow-up Enter sends.
        clearPending();

        if (!hasModifier && keys.includes(event.key) && withinGhostWindow) {
          if (keyOptions?.preventDefaultOnGhost !== false) {
            event.preventDefault?.();
          }
          if (keyOptions?.stopPropagationOnGhost) {
            event.stopPropagation?.();
          }
          return true;
        }
      }

      return false;
    },
  };
}
