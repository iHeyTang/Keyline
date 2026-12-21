import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { formatDateTime, useI18n } from "../shared/i18n";
import { currentTurnIndex, previewPrompt, previewText, type NavigationTurn } from "./conversation-navigation";
import { distanceFromBottom, type ConversationStreamScrollController } from "./conversation-stream-scroll";
import "./conversation-navigator.css";

interface NavigatorProps {
  turns: readonly NavigationTurn[];
  scroll: ConversationStreamScrollController;
  onLoadEarlier?: () => Promise<void>;
}

export function ConversationNavigator(props: NavigatorProps) {
  if (props.turns.length < 2 && !props.onLoadEarlier) return null;
  return <TurnRail {...props} />;
}

function TurnRail({ turns, scroll, onLoadEarlier }: NavigatorProps) {
  const { tr } = useI18n();
  const { streamEl, contentEl, unpin, isPinned } = scroll;
  const rail = useRef<HTMLDivElement>(null);
  const previewId = useId();
  const [active, setActive] = useState(turns.length - 1);
  const [preview, setPreview] = useState<{ index: number; y: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const pagingFrom = useRef<string | null>(null);
  const selectedAtBottom = useRef<number | null>(null);
  const pendingJump = useRef<{ align: () => void; until: number } | null>(null);
  // The reply can change on every token. Only rebind anchors when the turns change.
  const order = useMemo(() => JSON.stringify(turns.map((turn) => turn.id)), [turns]);
  const prompts = useMemo(() => turns.map((turn) => previewPrompt(turn.prompt)), [turns, tr]);

  const jump = useCallback((target: HTMLElement, index: number) => {
    if (!streamEl) return;
    setPreview(null);
    const inset = Math.min(100, streamEl.clientHeight * 0.22);
    const align = () => {
      const delta = target.getBoundingClientRect().top - streamEl.getBoundingClientRect().top - inset;
      if (Math.abs(delta) > 1) streamEl.scrollTop += delta;
    };
    // Historical rows use estimated heights until the browser lays out the new
    // viewport. Keep the prompt aligned through those first resize notifications.
    pendingJump.current = target.dataset.historical ? { align, until: performance.now() + 400 } : null;
    const alreadyAtEnd = distanceFromBottom(streamEl) <= 1
      && target.getBoundingClientRect().top >= streamEl.getBoundingClientRect().top + inset;
    if (streamEl.scrollHeight > streamEl.clientHeight && !alreadyAtEnd) {
      unpin();
      align();
    }
    selectedAtBottom.current = distanceFromBottom(streamEl) <= 1 ? index : null;
    setActive(index);
  }, [streamEl, unpin]);

  useLayoutEffect(() => {
    if (!streamEl || !contentEl) return;
    const anchors = Array.from(contentEl.querySelectorAll<HTMLElement>(":scope > [data-nav-turn]"));
    if (!anchors.length) return;
    const previous = pagingFrom.current;
    const boundary = previous ? anchors.findIndex((el) => el.dataset.navTurn === previous) : -1;
    const cancelJump = () => { pendingJump.current = null; };
    cancelJump();
    selectedAtBottom.current = null;
    setPreview(null);
    if (boundary > 0) {
      pagingFrom.current = null;
      jump(anchors[boundary - 1]!, boundary - 1);
    }
    const update = () => {
      if (distanceFromBottom(streamEl) <= 1) {
        setActive(selectedAtBottom.current ?? anchors.length - 1);
        return;
      }
      selectedAtBottom.current = null;
      const line = streamEl.getBoundingClientRect().top + Math.min(130, streamEl.clientHeight * 0.3);
      setActive(streamEl.scrollTop <= 1 ? 0 : currentTurnIndex(anchors.length, (i) => anchors[i]!.getBoundingClientRect().top, line));
    };
    update();
    streamEl.addEventListener("scroll", update, { passive: true });
    const interrupts = ["wheel", "pointerdown", "keydown"];
    for (const event of interrupts) streamEl.addEventListener(event, cancelJump, { passive: true });
    const observer = new ResizeObserver(() => {
      const pending = pendingJump.current;
      if (pending && !isPinned() && performance.now() < pending.until) pending.align();
      else cancelJump();
      update();
    });
    observer.observe(streamEl);
    observer.observe(contentEl);
    return () => {
      streamEl.removeEventListener("scroll", update);
      for (const event of interrupts) streamEl.removeEventListener(event, cancelJump);
      observer.disconnect();
    };
  }, [streamEl, contentEl, order, jump, isPinned]);

  useLayoutEffect(() => {
    const list = rail.current;
    const mark = list?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!list || !mark || preview) return;
    const y = mark.offsetTop - list.scrollTop;
    if (y < 0 || y + mark.offsetHeight > list.clientHeight) {
      list.scrollTop = mark.offsetTop - list.clientHeight / 2;
    }
  }, [active, order, preview]);

  function showPreview(button: HTMLButtonElement, index: number) {
    const rect = button.getBoundingClientRect();
    setPreview({ index, y: rect.top + rect.height / 2 - rail.current!.parentElement!.getBoundingClientRect().top });
  }

  function handleKeys(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === "Escape" && preview) {
      setPreview(null);
      event.stopPropagation();
      return;
    }
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1
      : event.key === "Home" ? 0 : event.key === "End" ? turns.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    rail.current?.querySelector<HTMLButtonElement>(`[data-turn-index="${next}"]`)?.focus();
  }

  const turn = preview && turns[preview.index];
  const label = tr("加载更早的对话", "Load earlier turns");
  return (
    <nav className="conversation-nav" aria-label={tr("对话导航", "Conversation navigation")}>
      <div ref={rail} className="conversation-nav-marks" onPointerLeave={() => setPreview(null)}>
        {onLoadEarlier && (
          <button
            type="button"
            className="conversation-nav-earlier"
            aria-label={label}
            title={label}
            onPointerEnter={() => setPreview(null)}
            disabled={loading}
            onClick={async () => {
              pagingFrom.current = turns[0]?.id ?? null;
              setLoading(true);
              try { await onLoadEarlier(); } finally { setLoading(false); }
            }}
          >{loading ? "…" : "⋯"}</button>
        )}
        {turns.map((item, index) => (
          <button
            type="button"
            key={item.id}
            data-turn-index={index}
            data-distance={preview && Math.abs(preview.index - index) <= 3 ? Math.abs(preview.index - index) : undefined}
            aria-current={index === active ? "location" : undefined}
            aria-label={tr("跳到第 {n} 轮，{prompt}", "Go to turn {n}, {prompt}", {
              n: index + 1, prompt: prompts[index]!.slice(0, 90),
            })}
            aria-describedby={preview?.index === index ? previewId : undefined}
            tabIndex={index === active ? 0 : -1}
            onPointerEnter={(event) => showPreview(event.currentTarget, index)}
            onFocus={(event) => {
              if (event.currentTarget.matches(":focus-visible")) showPreview(event.currentTarget, index);
            }}
            onBlur={() => setPreview(null)}
            onKeyDown={(event) => handleKeys(event, index)}
            onClick={() => {
              const target = contentEl?.querySelector<HTMLElement>(`:scope > [data-nav-turn="${CSS.escape(item.id)}"]`);
              if (target) jump(target, index);
            }}
          >
            <span className="conversation-nav-mark" aria-hidden="true" />
          </button>
        ))}
      </div>
      {preview && turn && (
        <div
          id={previewId}
          role="tooltip"
          className="conversation-nav-preview"
          style={{ top: `clamp(min(50%, 88px), ${preview.y}px, max(50%, 100% - 88px))` }}
        >
          <strong>{prompts[preview.index]}</strong>
          {turn.reply && <span>{previewText(turn.reply)}</span>}
          <footer>
            <span>{preview.index + 1} / {turns.length}{onLoadEarlier && "+"}</span>
            <time>{formatDateTime(turn.at, { dateStyle: "long", timeStyle: "short", hour12: false })}</time>
          </footer>
        </div>
      )}
    </nav>
  );
}
