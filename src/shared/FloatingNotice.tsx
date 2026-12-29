import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useReducer, useRef, useState,
  type Dispatch, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "./i18n";
import {
  isTimedNotice, NOTICE_DURATION_MS, updateNotices,
  type Notice, type NoticeEvent, type NoticeOptions, type NoticeTone,
} from "./notices";
import {
  FONT_SCALE_SHORTCUT_EVENT,
  type FontScaleShortcutEventDetail,
} from "./theme-runtime";
import {
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  formatFontScaleLabel,
  formatFontScalePercent,
} from "./theme-system";
import "./floating-notice.css";

const NoticeContext = createContext<Dispatch<NoticeEvent>>(() => {});
let nextId = 0;

/** Empty text clears just this source. Independent sources can share one window. */
export function useNotice(defaultTone: NoticeTone = "success") {
  const dispatch = useContext(NoticeContext);
  const owner = useId();
  const mounted = useRef(false);
  const clearOnLeave = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // A save can switch views. Finish plain confirmations, but never keep a
      // callback to a page that has gone away, or leave its errors behind.
      if (clearOnLeave.current) dispatch({ type: "clear", owner });
    };
  }, [dispatch, owner]);

  return useCallback((text: string | null, options: NoticeOptions = {}) => {
    if (!mounted.current) return;
    if (!text) {
      clearOnLeave.current = false;
      dispatch({ type: "clear", owner });
      return;
    }
    const notice = { ...options, id: ++nextId, owner, text, tone: options.tone ?? defaultTone };
    clearOnLeave.current = !isTimedNotice(notice) || !!notice.action || !!notice.onDismiss;
    dispatch({ type: "show", notice });
  }, [defaultTone, dispatch, owner]);
}

export function NoticeProvider({ children }: { children: ReactNode }) {
  const { tr } = useI18n();
  const [notices, dispatch] = useReducer(updateNotices, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFontScaleShortcut = (event: Event) => {
      const detail = (event as CustomEvent<FontScaleShortcutEventDetail>).detail;
      if (!detail || typeof detail.scale !== "number") return;
      let text: string;
      if (detail.action === "reset") {
        text = tr("界面字号已恢复标准 · 100%", "Interface font size reset to Default · 100%");
      } else if (!detail.changed && detail.scale >= MAX_FONT_SCALE) {
        text = tr("已达最大字号 · {pct}", "Maximum font size · {pct}", { pct: formatFontScalePercent(detail.scale) });
      } else if (!detail.changed && detail.scale <= MIN_FONT_SCALE) {
        text = tr("已达最小字号 · {pct}", "Minimum font size · {pct}", { pct: formatFontScalePercent(detail.scale) });
      } else {
        text = tr("界面字号 · {label}", "Interface font size · {label}", { label: formatFontScaleLabel(detail.scale) });
      }
      dispatch({
        type: "show",
        notice: {
          id: ++nextId,
          owner: "keyline-font-scale-shortcut",
          text,
          tone: "info",
        },
      });
    };
    window.addEventListener(FONT_SCALE_SHORTCUT_EVENT, onFontScaleShortcut);
    return () => window.removeEventListener(FONT_SCALE_SHORTCUT_EVENT, onFontScaleShortcut);
  }, [tr]);

  return (
    <NoticeContext.Provider value={dispatch}>
      {children}
      {notices.length > 0 && <NoticeStack notices={notices} />}
    </NoticeContext.Provider>
  );
}

function NoticeStack({ notices }: { notices: Notice[] }) {
  const [host] = useState(() => document.createElement("div"));
  useLayoutEffect(() => {
    // A native modal makes the rest of the window inert. Move the same host so
    // the notice remains interactive without restarting its countdown.
    const place = () => {
      const dialogs = document.querySelectorAll("dialog[open]");
      const target = document.activeElement?.closest("dialog[open]") ?? dialogs[dialogs.length - 1] ?? document.body;
      if (host.parentElement !== target) target.append(host);
    };
    host.className = "kl-notice-stack";
    place();
    const observer = new MutationObserver((records) => {
      if (!host.isConnected || records.some((record) => record.target instanceof HTMLDialogElement)) place();
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["open"], childList: true, subtree: true });
    return () => {
      observer.disconnect();
      host.remove();
    };
  }, [host]);

  return createPortal(
    notices.map((notice) => <FloatingNotice key={notice.id} notice={notice} />),
    host,
  );
}

function FloatingNotice({ notice }: { notice: Notice }) {
  const { tr } = useI18n();
  const dispatch = useContext(NoticeContext);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const remaining = useRef(NOTICE_DURATION_MS);
  const timed = isTimedNotice(notice);
  const dismiss = useCallback(() => {
    dispatch({ type: "dismiss", id: notice.id });
    notice.onDismiss?.();
  }, [dispatch, notice]);

  useLayoutEffect(() => {
    if (!timed || paused) return;
    const start = performance.now();
    const timer = window.setTimeout(dismiss, remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= performance.now() - start;
    };
  }, [dismiss, paused, timed]);

  return (
    <div
      className="kl-notice"
      data-tone={notice.tone}
      role={notice.tone === "error" ? "alert" : "status"}
      onPointerEnter={(event) => setHovered(event.pointerType !== "touch")}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <svg className="kl-notice-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" />
        <path d={notice.tone === "success" ? "M4.9 8.2 7 10.3 11.2 5.9"
          : notice.tone === "info" ? "M8 7.4v3.5M8 5.1v.2" : "M8 4.9v3.7M8 10.8v.2"} />
      </svg>
      <span className="kl-notice-text">{notice.text}</span>
      {notice.action && (
        <button type="button" className="kl-notice-action" onClick={() => {
          dismiss();
          notice.action?.onClick();
        }}>
          {notice.action.label}
        </button>
      )}
      <button type="button" className="kl-notice-close" onClick={dismiss} aria-label={tr("关闭提示", "Dismiss notice")}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m2.5 2.5 7 7m0-7-7 7" />
        </svg>
      </button>
      {timed && (
        <span
          aria-hidden="true"
          className="kl-notice-progress"
          style={{ animationDuration: `${NOTICE_DURATION_MS}ms`, animationPlayState: paused ? "paused" : "running" }}
        />
      )}
    </div>
  );
}
