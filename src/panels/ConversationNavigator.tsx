import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import { formatDateTime, useI18n } from "../shared/i18n";
import { currentTurnIndex, previewPrompt, previewText, type NavigationTurn } from "./conversation-navigation";
import { distanceFromBottom, type ConversationStreamScrollController } from "./conversation-stream-scroll";
import "./conversation-navigator.css";

const VIRTUAL_THREAD = ":scope > .pp-virtual-thread";
const VIRTUAL_ROW = `${VIRTUAL_THREAD} > [data-virtual-key]`;

interface NavigatorProps {
  turns: readonly NavigationTurn[];
  loadedTurns?: readonly NavigationTurn[];
  virtual?: boolean;
  onRequestTurn?: (id: string) => void;
  onJumpToLoadedTurn?: () => void;
  scroll: ConversationStreamScrollController;
  onLoadEarlier?: () => Promise<void>;
}

export type LoadEarlierConversation = (beforeCommit?: () => void) => Promise<void>;

export function ConversationHistoryTop({ scroll, loadEarlier, historyLimited }: {
  scroll: ConversationStreamScrollController;
  loadEarlier?: LoadEarlierConversation;
  historyLimited?: boolean;
}) {
  const { tr } = useI18n();
  const { streamEl, contentEl, unpin, isPinned } = scroll;
  const loadingRef = useRef(false);
  const anchor = useRef<{ element: Element; top: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    if (!loadEarlier || !streamEl || !contentEl || loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setFailed(false);
    unpin();
    try {
      await loadEarlier(() => {
        // Re-assert unpinned right before the prepended rows commit so a slow
        // RPC or short page never lets ResizeObserver snap the user back to bottom.
        unpin();
        // Virtual rows restore their own scroll position by key.
        if (isPinned() || contentEl.querySelector(VIRTUAL_THREAD)) return;
        const viewportTop = streamEl.getBoundingClientRect().top;
        // A page of automated follow-ups can have replies but no user prompts.
        const selector = "[data-nav-turn], [data-turn-task-id]";
        const element = Array.from(contentEl.children).flatMap((child) => child.matches(selector)
          ? [child] : Array.from(child.querySelectorAll(":scope > [data-nav-turn]")))
          .find((candidate) => candidate.getBoundingClientRect().bottom > viewportTop);
        if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
      });
    } catch {
      setFailed(true);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [loadEarlier, streamEl, contentEl, unpin, isPinned]);

  useLayoutEffect(() => {
    if (!streamEl || loading || !anchor.current) return;
    const { element, top } = anchor.current;
    anchor.current = null;
    if (!streamEl.contains(element) || isPinned()) return;
    streamEl.scrollTop += element.getBoundingClientRect().top - top;
  }, [loading, streamEl, isPinned]);

  const loadRef = useRef(load);
  loadRef.current = load;
  const hasLoadEarlier = Boolean(loadEarlier);

  useEffect(() => {
    if (!streamEl || !contentEl || !hasLoadEarlier || failed) return;
    let lastTop = streamEl.scrollTop;
    let lastHeight = streamEl.scrollHeight;
    const isAtLoadedTop = () => {
      const thread = contentEl.querySelector<HTMLElement>(VIRTUAL_THREAD);
      if (!thread) return true;
      const rawStart = thread.dataset?.virtualStart;
      return rawStart === undefined || Number(rawStart) === 0;
    };
    const onScroll = () => {
      const top = streamEl.scrollTop;
      const height = streamEl.scrollHeight;
      // Ignore browser scrollTop clamping triggered when collapsing a trace/timeline shrinks content height.
      const shrank = height < lastHeight - 2;
      if (!shrank && top < lastTop && top < 240 && isAtLoadedTop()) void loadRef.current();
      lastTop = top;
      lastHeight = height;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && streamEl.scrollTop <= 0 && streamEl.clientHeight > 0 && isAtLoadedTop()) void loadRef.current();
    };
    streamEl.addEventListener("scroll", onScroll, { passive: true });
    streamEl.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      streamEl.removeEventListener("scroll", onScroll);
      streamEl.removeEventListener("wheel", onWheel);
    };
  }, [streamEl, contentEl, hasLoadEarlier, failed]);

  if (!loadEarlier) return historyLimited ? (
    <div className="conversation-history-earlier pp-trace-muted">
      {tr("已显示云端保留的记录", "Showing history saved in the cloud")}
    </div>
  ) : null;
  return (
    <div className="conversation-history-earlier">
      <Button size="small" variant="glass" disabled={loading} onClick={() => { void load(); }}>
        {loading ? tr("正在加载更早的记录…", "Loading earlier messages…")
          : failed ? tr("加载失败，点击重试", "Failed to load. Click to retry.")
            : tr("加载更早的记录", "Load earlier messages")}
      </Button>
    </div>
  );
}

type GapDirection = "earlier" | "newer";

export function ConversationHistoryGap({ scroll, loadNewer, loadEarlier }: {
  scroll: ConversationStreamScrollController;
  loadNewer: LoadEarlierConversation;
  loadEarlier?: LoadEarlierConversation;
}) {
  const { tr } = useI18n();
  const { streamEl, contentEl, isPinned } = scroll;
  const gap = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const [loading, setLoading] = useState<GapDirection | null>(null);
  const [failed, setFailed] = useState<GapDirection | null>(null);
  const load = useCallback(async (direction: GapDirection) => {
    const request = direction === "earlier" ? loadEarlier : loadNewer;
    if (!request || !streamEl || busy.current) return;
    busy.current = true;
    setLoading(direction);
    setFailed(null);
    try {
      await request(() => {
        if (contentEl?.querySelector(VIRTUAL_THREAD)) return;
        const marker = gap.current;
        const anchor = marker?.nextElementSibling;
        if (!marker || !anchor || isPinned()) return;
        const offset = marker.getBoundingClientRect().top - streamEl.getBoundingClientRect().top;
        if (offset > (direction === "earlier" ? streamEl.clientHeight / 2 : 0)) return;
        // Keep the newer page in place even if filling the last gap unmounts this button.
        const top = anchor.getBoundingClientRect().top;
        window.requestAnimationFrame(() => {
          if (!streamEl.contains(anchor) || isPinned()) return;
          streamEl.scrollTop += anchor.getBoundingClientRect().top - top;
        });
      });
    } catch {
      setFailed(direction);
    } finally {
      busy.current = false;
      setLoading(null);
    }
  }, [streamEl, contentEl, isPinned, loadEarlier, loadNewer]);

  useEffect(() => {
    if (!streamEl || loading || failed) return;
    let lastTop = streamEl.scrollTop;
    const onScroll = () => {
      const delta = streamEl.scrollTop - lastTop;
      lastTop = streamEl.scrollTop;
      if (!delta || !gap.current || isPinned()) return;
      const offset = gap.current.getBoundingClientRect().top - streamEl.getBoundingClientRect().top;
      const height = streamEl.clientHeight;
      if (delta > 0 && offset >= height / 2 && offset <= height) void load("newer");
      if (delta < 0 && offset >= 0 && offset < height / 2) void load("earlier");
    };
    streamEl.addEventListener("scroll", onScroll, { passive: true });
    return () => streamEl.removeEventListener("scroll", onScroll);
  }, [streamEl, isPinned, load, loading, failed]);

  return (
    <div className="conversation-history-earlier" ref={gap}>
      <Button size="small" variant="glass" disabled={Boolean(loading)}
        onClick={() => { void load(failed ?? "newer"); }}>
        {loading ? tr("正在加载记录…", "Loading messages…")
          : failed ? tr("加载失败，点击重试", "Failed to load. Click to retry.")
            : tr("加载后续记录", "Load subsequent messages")}
      </Button>
    </div>
  );
}

export function ConversationNavigator(props: NavigatorProps) {
  if (!props.onLoadEarlier && props.turns.length < (props.onRequestTurn ? 1 : 2)) return null;
  return <TurnRail {...props} />;
}

function TurnRail({ turns, loadedTurns, virtual, onRequestTurn, onJumpToLoadedTurn, scroll, onLoadEarlier }: NavigatorProps) {
  const { tr } = useI18n();
  const { streamEl, contentEl, unpin, isPinned } = scroll;
  const rail = useRef<HTMLDivElement>(null);
  const previewId = useId();
  const [active, setActive] = useState(loadedTurns?.length === 0 ? -1 : turns.length - 1);
  const [preview, setPreview] = useState<{ index: number; y: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const pagingFrom = useRef<string | null>(null);
  const selectedAtBottom = useRef<number | null>(null);
  const pendingJump = useRef<{ align: () => void; until: number } | null>(null);
  // An earlier page can mount new anchors without changing the full index.
  // Ignore reply text, which can change on every token.
  const order = useMemo(() => JSON.stringify(turns.map((turn) => turn.id)), [turns]);
  const loadedOrder = useMemo(() => loadedTurns && JSON.stringify(loadedTurns.map((turn) => turn.id)), [loadedTurns]);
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
    const cancelJump = () => { pendingJump.current = null; };
    cancelJump();
    selectedAtBottom.current = null;
    setPreview(null);
    const indices = new Map(turns.map((turn, index) => [turn.id, index]));
    const thread = contentEl.querySelector<HTMLElement>(VIRTUAL_THREAD);
    const readAnchors = () => {
      const rows = contentEl.querySelectorAll<HTMLElement>(thread
        ? `:scope > [data-nav-turn], ${VIRTUAL_ROW}[data-prompt-id], ${VIRTUAL_ROW} > [data-nav-turn]`
        : ":scope > [data-nav-turn]");
      const result: { element: HTMLElement; index: number }[] = [];
      for (const element of rows) {
        // A long reply can remain visible after its prompt leaves the window.
        const id = element.dataset.promptId ?? element.dataset.navTurn;
        const index = id && indices.get(id);
        if (typeof index === "number" && index !== result.at(-1)?.index) result.push({ element, index });
      }
      return result;
    };
    let anchors = readAnchors();
    const previous = pagingFrom.current;
    const boundary = previous ? anchors.findIndex(({ element }) => element.dataset.navTurn === previous) : -1;
    if (boundary > 0) {
      pagingFrom.current = null;
      const target = anchors[boundary - 1]!;
      jump(target.element, target.index);
    }
    const update = () => {
      if (!anchors.length) {
        setActive(-1);
        return;
      }
      if (distanceFromBottom(streamEl) <= 1) {
        setActive(selectedAtBottom.current ?? anchors.at(-1)!.index);
        return;
      }
      selectedAtBottom.current = null;
      const line = streamEl.getBoundingClientRect().top + Math.min(130, streamEl.clientHeight * 0.3);
      const local = streamEl.scrollTop <= 1 ? 0
        : currentTurnIndex(anchors.length, (i) => anchors[i]!.element.getBoundingClientRect().top, line);
      setActive(anchors[local]!.index);
    };
    update();
    // Only row mounts/unmounts change the window. Streaming text inside a
    // mounted row should never trigger another scan of the conversation.
    const windowObserver = thread && new MutationObserver(() => {
      anchors = readAnchors();
      update();
    });
    if (thread) windowObserver?.observe(thread, { childList: true });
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
      windowObserver?.disconnect();
    };
  }, [streamEl, contentEl, order, loadedOrder, virtual, jump, isPinned]);

  useLayoutEffect(() => {
    const list = rail.current;
    const mark = list?.querySelector<HTMLElement>('[tabindex="0"]');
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
  // An automated page can have no user anchors. Keep the rail reachable by Tab.
  const tabStop = active < 0 ? turns.length - 1 : active;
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
            tabIndex={index === tabStop ? 0 : -1}
            onPointerEnter={(event) => showPreview(event.currentTarget, index)}
            onFocus={(event) => {
              if (event.currentTarget.matches(":focus-visible")) showPreview(event.currentTarget, index);
            }}
            onBlur={(event) => {
              // Moving focus between marks must not recenter the rail between
              // pointerdown and click, or the user's target can move away.
              if (!rail.current?.contains(event.relatedTarget)) setPreview(null);
            }}
            onKeyDown={(event) => handleKeys(event, index)}
            onClick={() => {
              if (virtual && onRequestTurn) {
                // A short last page can fit several prompts below the reading
                // line. Remember which one was selected when scrolling clamps.
                selectedAtBottom.current = index;
                setActive(index);
                setPreview(null);
                onRequestTurn(item.id);
                return;
              }
              const selector = `[data-nav-turn="${CSS.escape(item.id)}"]`;
              const target = contentEl?.querySelector<HTMLElement>(`:scope > ${selector}, ${VIRTUAL_ROW} > ${selector}`);
              if (target) {
                onJumpToLoadedTurn?.();
                jump(target, index);
              } else onRequestTurn?.(item.id);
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
