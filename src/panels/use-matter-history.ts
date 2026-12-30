import { invoke, isTauri } from "@tauri-apps/api/core";
import { useContext, useEffect, useMemo, useState } from "react";
import type { MatterNavigation, MatterXray } from "../../packages/agent/protocol.ts";
import { mergeMatterThreadPage } from "../shared/matter-thread-page.ts";
import { ConversationPagesContext } from "./conversation-pages";
import type { LoadEarlierConversation } from "./ConversationNavigator";
import {
  beforeForTurn, prepareMatterNavigation, selectMatterHistory, type HistorySegment, type MatterTurnIndex,
} from "./matter-history";

type MatterHistoryRpc = <T>(method: string, args?: Record<string, unknown>) => Promise<T>;

const defaultHistoryRpc: MatterHistoryRpc = (method, args = {}) =>
  invoke("agent_workspace_rpc", { method, args });

async function readPage(taskId: string, before: string, rpc: MatterHistoryRpc) {
  const page = await rpc<MatterXray>("matter_xray", { taskId, threadPage: { before } });
  if (page.matter.task.id !== taskId || !page.threadPage || page.threadPage.nextCursor === before) {
    throw new Error("Invalid task history page");
  }
  return page;
}

export function useMatterHistory(
  live: MatterXray | undefined,
  loadEarlier?: LoadEarlierConversation,
  rpc: MatterHistoryRpc = defaultHistoryRpc,
) {
  const remote = useContext(ConversationPagesContext);
  const cursor = live?.threadPage?.nextCursor;
  const taskId = live?.matter.task.id;
  const enabled = Boolean(taskId && cursor && !live?.historyLimited && !remote && isTauri());
  const [navigation, setNavigation] = useState<MatterTurnIndex>();
  const [history, setHistory] = useState<HistorySegment>();
  const { index, segment, gap } = selectMatterHistory(enabled ? live : undefined, navigation, history);

  // Fetch once on open and when the newest round changes, never on each
  // streaming tick or while paging backwards. The live tail supplies new text.
  const latest = enabled && live?.timeline.filter(item => item.kind === "followup").at(-1);
  const revision = latest ? latest.id + ":" + latest.subKind : "";
  useEffect(() => {
    setHistory(undefined);
    setNavigation(undefined);
  }, [taskId, enabled]);
  useEffect(() => {
    if (!enabled || !taskId || !live) return;
    const matter = live.matter;
    let cancelled = false;
    let retry: number | undefined;
    function read(attempt: number) {
      void rpc<MatterNavigation>("matter_navigation", { taskId })
        .then(data => {
          if (!cancelled && data.task.id === taskId) setNavigation(prepareMatterNavigation(data, matter));
        }).catch(error => {
          if (cancelled) return;
          if (attempt < 2) retry = window.setTimeout(() => read(attempt + 1), 1500);
          else console.warn("[workspace] matter navigation unavailable", error);
        });
    }
    read(0);
    return () => { cancelled = true; window.clearTimeout(retry); };
  }, [enabled, taskId, revision, rpc]);

  const xray = useMemo(() => segment && live ? mergeMatterThreadPage(segment.page, live) : live, [segment, live]);
  const loadOlder = segment ? async (beforeCommit?: () => void) => {
    const before = segment.page.threadPage?.nextCursor;
    if (!taskId || !before) return;
    const older = await readPage(taskId, before, rpc);
    beforeCommit?.();
    setHistory(current => current === segment ? { ...segment, page: mergeMatterThreadPage(older, segment.page) } : current);
  } : loadEarlier;

  const loadNewer = gap && segment && taskId ? async (beforeCommit?: () => void) => {
    const newer = await readPage(taskId, gap.next, rpc);
    if (!newer.timeline.some(item => item.kind === "followup" && item.taskId === segment.before)) {
      throw new Error("Non-contiguous task history");
    }
    beforeCommit?.();
    setHistory(current => current === segment
      ? { before: gap.next, page: mergeMatterThreadPage(segment.page, newer) } : current);
  } : undefined;

  function jumpToTurn(turnId: string, signal: AbortSignal) {
    const before = index && cursor && beforeForTurn(index, turnId, cursor);
    if (!before || !taskId) return undefined;
    return readPage(taskId, before, rpc).then(page => {
      if (!signal.aborted) setHistory({ before, page });
    });
  }
  const hasEarlier = xray?.threadPage?.nextCursor && !xray.threadPage.rootTurnIncluded;
  return { xray, index, gap, loadNewer, jumpToTurn, loadOlder: hasEarlier ? loadOlder : undefined };
}
