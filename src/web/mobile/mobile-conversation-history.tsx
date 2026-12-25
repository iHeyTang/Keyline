import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from "react";
import type { ConversationStreamScrollController } from "../../panels/conversation-stream-scroll.ts";
import { useI18n } from "../../shared/i18n.ts";

export function useMobileConversationHistory({
  cursor, identity, active, scroll, loadEarlier, historyLimited,
}: {
  cursor?: string;
  identity: string;
  active: boolean;
  historyLimited?: boolean;
  scroll: ConversationStreamScrollController;
  loadEarlier: (cursor: string, beforePrepend: () => void) => Promise<void>;
}) {
  const { tr } = useI18n();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<string | null>(null);
  const stream = useRef<HTMLDivElement | null>(null);
  const lastTop = useRef(0);
  const lastHeight = useRef(0);
  const setStream = useCallback((element: HTMLDivElement | null) => {
    stream.current = element;
    scroll.streamRef(element);
  }, [scroll.streamRef]);
  const anchor = useRef<{ element: Element; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor.current || !stream.current) return;
    const { element, top } = anchor.current;
    anchor.current = null;
    if (element.isConnected) stream.current.scrollTop += element.getBoundingClientRect().top - top;
  });

  useLayoutEffect(() => {
    request.current = null;
    anchor.current = null;
    setPending(false);
    setFailed(false);
  }, [identity]);

  const load = async () => {
    const el = stream.current;
    if (!el || !cursor || !active || request.current) return;
    const token = `${identity}:${cursor}`;
    request.current = token;
    setPending(true);
    setFailed(false);
    scroll.unpin();
    try {
      await loadEarlier(cursor, () => {
        if (request.current !== token || scroll.isPinned()) return;
        const viewportTop = el.getBoundingClientRect().top;
        // Anchor to individual timeline steps first when an autonomous chain spans a page boundary.
        const element = Array.from(el.querySelectorAll(".m-autowork-tl-step, .m-msg-row, .m-bubble-system"))
          .find((item) => item.getBoundingClientRect().bottom > viewportTop);
        if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
      });
    } catch {
      if (request.current === token) setFailed(true);
    } finally {
      if (request.current === token) {
        request.current = null;
        setPending(false);
      }
    }
  };

  return {
    setStream,
    handleScroll(event: UIEvent<HTMLDivElement>) {
      const el = event.currentTarget;
      const movedUp = el.scrollTop < lastTop.current;
      const shrank = el.scrollHeight < lastHeight.current - 2;
      lastTop.current = el.scrollTop;
      lastHeight.current = el.scrollHeight;
      scroll.handleScroll(event);
      if (movedUp && !shrank && el.scrollTop <= 72 && !failed) void load();
    },
    control: cursor ? (
      <div className="m-history-control">
        <button type="button" className="m-trace-toggle" disabled={pending} onClick={() => { void load(); }}>
          {pending ? tr("正在加载更早记录…", "Loading earlier messages…")
            : failed ? tr("加载失败，点击重试", "Failed to load. Tap to retry.")
              : tr("加载更早的记录", "Load earlier messages")}
        </button>
      </div>
    ) : historyLimited ? (
      <p className="m-history-control" role="status">
        {tr("已显示这台电脑同步的记录", "Showing history synced from this computer")}
      </p>
    ) : null,
  };
}
