import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Artifact,
  MatterDocument,
  MatterRunSummary,
  MatterXray,
} from "../../../packages/agent/protocol.ts";
import { MobileCardInteraction } from "./mobile-card-context.ts";
import type { MatterReplyInteractionState } from "../../panels/AgentSnippetCard";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { useConversationStreamScroll } from "../../panels/conversation-stream-scroll.ts";
import { useI18n } from "../../shared/i18n.ts";
import {
  canMarkMatterComplete,
  canShelveMatter,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
} from "../../shared/matter-disposition.ts";
import { MatterStatusGlyph } from "../../shared/MatterStatusGlyph.tsx";
import { withLatestViewReceipt, deliveryJumpState, loadedDeliveryKey, missingTargetLabel, type MatterAttentionTarget } from "../../shared/matter-attention.ts";
import {
  buildMatterThreadModel, isActiveFollowupItem, isBossInstructionItem, resolveMatterRootTurnAgentId,
  type MatterRunTraceSegment,
} from "../../shared/matter-thread-order.ts";
import { hasSubsequentConversationAfter } from "../../shared/matter-thread-presentation.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import {
  findProjectName,
  formatMobileBytes,
  formatMobileTime,
  mergePendingApprovals,
  mobileCardSummary,
  type MobileMatterDetailTab,
} from "./mobile-helpers.ts";
import {
  BackChevronIcon,
  ChevronRightIcon,
  FileIcon,
  MobileBottomSheet,
  MobileComposer,
  MobileMarkdown,
  MobileNavBar,
  MoreIcon,
  type MobileUploadedAttachment,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

import { MobileExecutionTrace } from "./MobileExecutionTrace.tsx";
import { useMobileConversationHistory } from "./mobile-conversation-history.tsx";
import { mergeMatterThreadPage, mergeMatterThreadRefresh } from "../../shared/matter-thread-page.ts";

export function MobileMatterDetail({
  taskId,
  current,
  target,
  store,
  backLabel,
  onBack,
}: {
  taskId: string;
  current: boolean;
  target?: MatterAttentionTarget;
  store: MobileWorkspaceStore;
  backLabel: string;
  onBack: () => void;
}) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<MobileMatterDetailTab>("thread");
  const [xray, setXray] = useState<MatterXray | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeDoc, setActiveDoc] = useState<MatterDocument | null>(null);
  const [docLoadFailed, setDocLoadFailed] = useState(false);
  const docRequest = useRef(0);
  const closeDocument = useCallback(() => {
    docRequest.current++;
    setActiveDoc(null);
  }, []);
  const openDocument = useCallback(async (doc: MatterDocument) => {
    const request = ++docRequest.current;
    setActiveDoc(doc);
    setDocLoadFailed(false);
    if (!doc.contentDeferred) return;
    try {
      const full = await cloudBridge.invokeCloudWorkspaceRpc<MatterDocument | null>("doc_get", { id: doc.id, rootTaskId: taskId });
      if (docRequest.current !== request) return;
      if (full?.id !== doc.id) throw new Error("Document is unavailable");
      setActiveDoc(full);
    } catch {
      if (docRequest.current === request) setDocLoadFailed(true);
    }
  }, [taskId]);
  const prefillRef = useRef<NonNullable<MatterReplyInteractionState["onPrefillPrompt"]>>(null);
  const [updating, setUpdating] = useState(false);
  const approvalTarget = useRef<HTMLDivElement>(null);
  const artifactTarget = useRef<HTMLButtonElement>(null);
  const [revealedTarget, setRevealedTarget] = useState(false);
  const [resolvedHere, setResolvedHere] = useState<string[]>([]);
  const lastViewedKey = useRef<string | undefined>(undefined);
  const mountedRef = useRef(true);
  const taskIdRef = useRef(taskId);
  const hasXrayRef = useRef(false);
  const loadedHistory = useRef(false);
  const xrayInFlightRef = useRef(false);
  const xrayQueuedRef = useRef<{ silent: boolean } | null>(null);
  taskIdRef.current = taskId;
  hasXrayRef.current = Boolean(xray);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      docRequest.current++;
      xrayQueuedRef.current = null;
    };
  }, []);

  const fallbackMatter = useMemo(
    () => store.matters.find((m) => m.task.id === taskId) ?? null,
    [store.matters, taskId],
  );

  const { fetchMatterXray } = store;
  const loadXray = useCallback(async (silent = false) => {
    const requestedTaskId = taskId;
    if (xrayInFlightRef.current) {
      const prev = xrayQueuedRef.current;
      xrayQueuedRef.current = { silent: prev ? (prev.silent && silent) : silent };
      return;
    }
    xrayInFlightRef.current = true;
    if (!silent) {
      setLoading(true);
      setError("");
    }
    try {
      const next = await fetchMatterXray(requestedTaskId);
      if (!mountedRef.current || taskIdRef.current !== requestedTaskId) return;
      setXray((previous) => loadedHistory.current && previous
        && Boolean(previous.historyLimited) === Boolean(next.historyLimited)
        ? mergeMatterThreadRefresh(previous, next) : next);
      setError("");
    } catch (err) {
      if (!mountedRef.current || taskIdRef.current !== requestedTaskId) return;
      if (!silent || !hasXrayRef.current) {
        setError(err instanceof Error ? err.message : tr("加载任务详情失败", "Failed to load task details"));
      }
    } finally {
      xrayInFlightRef.current = false;
      if (mountedRef.current) {
        setLoading(false);
        const queued = xrayQueuedRef.current;
        xrayQueuedRef.current = null;
        if (queued && taskIdRef.current === requestedTaskId) {
          void loadXray(queued.silent);
        }
      }
    }
  }, [fetchMatterXray, taskId, tr]);

  useEffect(() => {
    setXray(null);
    setLoading(true);
    setError("");
    setTab("thread");
    setMenuOpen(false);
    closeDocument();
    loadedHistory.current = false;
    setRevealedTarget(false);
    setResolvedHere([]);
    void loadXray(false);
  }, [taskId]); // eslint-disable-line react-hooks/exhaustive-deps

  const matterChannelId = xray?.matter.task.channelId ?? fallbackMatter?.task.channelId;
  const wasCurrent = useRef(current);
  useEffect(() => {
    if (current && !wasCurrent.current) void loadXray(true);
    wasCurrent.current = current;
    if (!current) return;
    const onUpdate = (payload: unknown) => {
      const update = payload as { matterIds?: string[]; channelIds?: string[] } | undefined;
      if (update?.matterIds?.length ? !update.matterIds.includes(taskId)
        : update?.channelIds?.length && matterChannelId && !update.channelIds.includes(matterChannelId)) return;
      void loadXray(true);
    };
    const offWs = cloudBridge.addEventListener("cloud-workspace-updated", onUpdate);
    const offMatter = cloudBridge.addEventListener("matter-updated", onUpdate);
    return () => {
      offWs();
      offMatter();
    };
  }, [current, loadXray, matterChannelId, taskId]);

  const matter = useMemo(() => withLatestViewReceipt(xray?.matter, fallbackMatter), [xray?.matter, fallbackMatter]);
  const pendingDecisions = useMemo(() => {
    const fromXray = (xray?.decisions ?? []).filter((d) => d.status === "pending");
    const fromStore = store.pendingApprovals.filter(
      (a) => a.rootTaskId === taskId || a.taskId === taskId,
    );
    return mergePendingApprovals(fromXray, fromStore).filter(ap => !resolvedHere.includes(ap.id));
  }, [xray?.decisions, store.pendingApprovals, taskId, resolvedHere]);

  const sidebarStatus = useMemo(() => {
    if (!matter) return null;
    const phaseFallback = matter.task.status === "queued" ? tr("排队中", "Queued") : tr("推进中", "Running");
    return resolveMatterSidebarStatus(matter, phaseFallback, {
      pendingApprovalCount: pendingDecisions.length,
      hasActiveLeadTurn: xray?.hasActiveLeadTurn,
    });
  }, [matter, pendingDecisions.length, xray?.hasActiveLeadTurn, tr]);

  const interactionState = useMemo(
    () =>
      matter
        ? resolveMatterInteractionState(matter, {
            pendingApprovalCount: pendingDecisions.length,
            hasActiveLeadTurn: xray?.hasActiveLeadTurn,
          })
        : "in_progress",
    [matter, pendingDecisions.length, xray?.hasActiveLeadTurn],
  );

  const queued = matter?.task.cloudQueued === true;
  const isRunning = store.workstationOnline && !queued && interactionState === "in_progress";
  const summary = useMemo(() => mobileCardSummary(matter?.bossSummary ?? ""), [matter?.bossSummary]);
  const ownerId = matter?.ownerAgentId || matter?.task.ownerAgentId || "";
  const owner = store.agentsById.get(ownerId);
  const rootRun = matter ? xray?.runsByTask?.[matter.task.id] : undefined;
  const rootActorId = matter ? resolveMatterRootTurnAgentId(matter, rootRun) : ownerId;
  const rootActor = store.agentsById.get(rootActorId);
  const hasRootReportAuthor = Boolean(rootRun?.agentId || matter?.task.assigneeAgentId);
  const projectName = findProjectName(store.projects, matter?.task.projectId);

  const artifactsById = useMemo(() => {
    const map = new Map<string, Artifact>();
    for (const a of [...(xray?.artifacts ?? []), ...(xray?.inputArtifacts ?? [])]) {
      map.set(a.id, a);
    }
    return map;
  }, [xray?.artifacts, xray?.inputArtifacts]);

  const threadModel = useMemo(() => {
    if (!matter) return null;
    return buildMatterThreadModel({
      matter,
      timeline: xray?.timeline ?? [],
      runsByTask: xray?.runsByTask,
      includeRoot: xray?.threadPage?.rootTurnIncluded !== false,
    });
  }, [matter, xray?.timeline, xray?.runsByTask, xray?.threadPage?.rootTurnIncluded]);

  const deliverablesCount = (xray?.artifacts?.length ?? 0) + (xray?.documents?.length ?? 0);

  const showLoadError = Boolean(error && !xray && (store.workstationOnline || !matter));
  const isThreadReady = !(loading && !xray) && !showLoadError;
  const timeline = xray?.timeline ?? [];
  const lastTimelineItem = timeline.length > 0 ? timeline[timeline.length - 1] : undefined;
  const activeRunScrollSignature = Object.values(xray?.runsByTask ?? {})
    .filter((r) => r.status === "running")
    .map((r) => `${r.runId}:${r.tools.length}:${r.thinking?.length ?? 0}:${r.cliLogCount}:${r.updatedAt}`)
    .join(",");
  const threadContentVersion = [
    xray ? "xray" : "fallback",
    isThreadReady ? "ready" : "loading",
    threadModel?.entries.length ?? 0,
    matter?.task.updatedAt ?? 0,
    matter?.bossSummary?.length ?? 0,
    matter?.task.result?.text?.length ?? 0,
    pendingDecisions.map((d) => d.id).join(","),
    lastTimelineItem?.id ?? "",
    lastTimelineItem?.body?.length ?? 0,
    activeRunScrollSignature,
  ].join(":");
  const threadScroll = useConversationStreamScroll({
    resetKey: `${taskId}:${tab}:${isThreadReady ? "ready" : "loading"}`,
    contentVersion: threadContentVersion,
  });

  const history = useMobileConversationHistory({
    cursor: xray?.threadPage?.nextCursor,
    historyLimited: xray?.historyLimited,
    identity: taskId,
    active: current && tab === "thread",
    scroll: threadScroll,
    async loadEarlier(cursor, beforePrepend) {
      const page = await fetchMatterXray(taskId, cursor);
      if (!mountedRef.current || taskIdRef.current !== taskId || !page.threadPage) return;
      if (Boolean(page.historyLimited) !== Boolean(xray?.historyLimited)) {
        await loadXray(true);
        return;
      }
      beforePrepend();
      loadedHistory.current = true;
      setXray((head) => head?.threadPage?.nextCursor === cursor
        && Boolean(head.historyLimited) === Boolean(page.historyLimited) ? mergeMatterThreadPage(page, head) : head);
    },
  });

  const renderTrace = (run?: MatterRunSummary, segment?: MatterRunTraceSegment) => (
    <MobileExecutionTrace
      key={run?.runId}
      runId={run?.runId}
      scope={{ taskId }}
      count={run?.traceCount}
      cliLogCount={run?.cliLogCount}
      tools={segment?.tools}
      thinking={segment?.thinking}
    />
  );

  const jumpState = deliveryJumpState(target, xray, fallbackMatter);
  const missingJump = !revealedTarget && target && xray && (jumpState === "missing" || jumpState === "outdated"
    || (target.kind === "approval" && !pendingDecisions.some(ap => ap.id === target.id)));
  // Only navigate after the requested detail has loaded. Files are never downloaded automatically.
  useEffect(() => {
    if (!current || !target || !xray || xray.matter.task.id !== taskId || revealedTarget
      || missingJump || jumpState === "loading") return;
    const requestedDoc = target.kind === "document" ? xray.documents?.find((doc) => doc.id === target.id) : undefined;
    if (requestedDoc) {
      setTab("deliverables");
      void openDocument(requestedDoc);
    } else if (target.kind === "artifact" && tab !== "deliverables") {
      setTab("deliverables");
      return;
    } else if (target.kind === "approval") {
      if (!approvalTarget.current) return;
      threadScroll.unpin();
      approvalTarget.current.scrollIntoView({ block: "start" });
    } else {
      if (!artifactTarget.current) return;
      artifactTarget.current.scrollIntoView({ block: "center" });
    }
    setRevealedTarget(true);
  }, [current, target, taskId, xray, tab, revealedTarget, missingJump, jumpState, openDocument, threadScroll.unpin]);

  const deliveryKey = loadedDeliveryKey(xray?.matter, fallbackMatter);
  const latest = xray?.matter.latestDeliverable;
  const showingDelivery = tab === "thread"
    ? !threadScroll.showLatest && (!target || revealedTarget)
    : tab === "deliverables" && (latest?.kind === "document"
      ? activeDoc?.id === latest.id && !activeDoc.contentDeferred && activeDoc.currentRevision === latest.revision
      : latest?.kind === "artifact" && target?.id === latest.id && revealedTarget && !activeDoc
        && xray?.artifacts.some((artifact) => artifact.id === latest.id));
  useEffect(() => {
    if (!current || !showingDelivery || !deliveryKey || !store.workstationOnline || error || loading || pendingDecisions.length) return;
    const markVisible = () => {
      if (document.hidden || lastViewedKey.current === deliveryKey) return;
      lastViewedKey.current = deliveryKey;
      void store.markMatterViewed(taskId);
    };
    const frame = requestAnimationFrame(markVisible);
    document.addEventListener("visibilitychange", markVisible);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", markVisible);
    };
  }, [current, deliveryKey, error, loading, showingDelivery, store.markMatterViewed, store.workstationOnline, taskId, pendingDecisions.length]);

  const handleInstruct = async (text: string, attachments: MobileUploadedAttachment[]) => {
    if (tab !== "thread") {
      setTab("thread");
    }
    threadScroll.scrollToBottom("instant");
    setUpdating(true);
    try {
      await store.instructMatter({ taskId, text, attachments });
      await loadXray(true);
    } finally {
      setUpdating(false);
    }
    window.requestAnimationFrame(() => {
      threadScroll.scrollToBottom("instant");
    });
  };

  const changeDisposition = async (disposition: "closed" | "needs_action" | "waiting", reason?: string) => {
    setMenuOpen(false);
    setUpdating(true);
    try {
      await store.setMatterDisposition(taskId, disposition, reason ? { reason, setAt: Date.now() } : undefined);
      await loadXray(true);
    } finally {
      setUpdating(false);
    }
  };
  const handleToggleClose = async () => {
    const reopening = interactionState === "closed";
    try {
      await changeDisposition(reopening ? "needs_action" : "closed");
      store.showToast(reopening ? tr("任务已重新打开", "Task reopened") : tr("任务已标记完成", "Marked task complete"), "ok");
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : tr("更新任务状态失败", "Failed to update task status"), "error");
    }
  };

  const cardBusy = !current || !store.workstationOnline || xray?.matter.task.id !== taskId
    || loading || !!error || updating || queued || isRunning || interactionState === "awaiting_approval";
  const cardInteraction: MatterReplyInteractionState = {
    matterId: taskId,
    projectId: matter?.task.projectId,
    matterClosed: interactionState === "closed",
    matterWaiting: interactionState === "waiting",
    busy: cardBusy,
    onSendPrompt: prompt => handleInstruct(prompt, []),
    onPrefillPrompt: prompt => prefillRef.current?.(prompt),
    onOpenLedger: () => { setTab("overview"); setRevealedTarget(true); },
    // A split action can also request closing or shelving the original task.
    onCloseMatter: !cardBusy && canMarkMatterComplete(interactionState) ? () => changeDisposition("closed") : undefined,
    onWaitMatter: !cardBusy && canShelveMatter(interactionState) ? preset => changeDisposition("waiting", preset?.reason) : undefined,
  };

  return (
    <section className="m-pushed-page" aria-label={tr("任务详情", "Task Details")}>
      <MobileNavBar
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{backLabel}</span>
          </button>
        }
        title={matter?.task.title || tr("任务详情", "Task Details")}
        subtitle={
          queued ? tr("{name} · 等待上线", "{name} · Queued", { name: store.workstationName })
          : !store.workstationOnline ? tr("{name} · 上次记录", "{name} · Saved record", { name: store.workstationName })
          : sidebarStatus ? (
            <>
              <MatterStatusGlyph kind={sidebarStatus.iconKind} />
              <span>
                {store.computerLabel && `${store.computerLabel} · `}
                {sidebarStatus.statusLabel}
                {owner ? ` · ${owner.name}` : ""}
              </span>
            </>
          ) : undefined
        }
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            disabled={!store.workstationOnline}
            aria-label={tr("更多操作", "More actions")}
            onClick={() => setMenuOpen(true)}
          >
            <MoreIcon />
          </button>
        }
      />

      <div className="m-segmented-wrap">
        <div className="m-segmented" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "thread"}
            className={`m-seg-btn${tab === "thread" ? " is-active" : ""}`}
            onClick={() => { setTab("thread"); setRevealedTarget(true); }}
          >
            {tr("进展", "Thread")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "overview"}
            className={`m-seg-btn${tab === "overview" ? " is-active" : ""}`}
            onClick={() => { setTab("overview"); setRevealedTarget(true); }}
          >
            {tr("总览", "Overview")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "deliverables"}
            className={`m-seg-btn${tab === "deliverables" ? " is-active" : ""}`}
            onClick={() => { setTab("deliverables"); setRevealedTarget(true); }}
          >
            <span>{tr("交付物", "Files")}</span>
            {deliverablesCount > 0 && <span className="m-seg-badge">{deliverablesCount}</span>}
          </button>
        </div>
      </div>

      {missingJump && (
        <div className="m-task-jump-notice" role="status">
          <span>{missingTargetLabel(jumpState === "outdated" ? "outdated" : target.kind)}</span>
          <button type="button" disabled={loading || !store.workstationOnline} onClick={() => { void loadXray(false); }}>
            {tr("刷新", "Refresh")}
          </button>
          <button type="button" onClick={() => {
            setRevealedTarget(true);
            setTab("thread");
            threadScroll.scrollToBottom("instant");
          }}>{tr("查看进展", "View thread")}</button>
        </div>
      )}

      {tab === "thread" && (
        <div className="m-chat-stream-stage">
          <div
            ref={history.setStream}
            className="m-chat-stream"
            onScroll={history.handleScroll}
          >
            <div ref={threadScroll.contentRef} className="m-chat-stream-inner">
              {loading && !xray ? (
                <div className="m-empty">
                  <span className="m-spinner" />
                  <p>{tr("正在加载任务进展…", "Loading task progress…")}</p>
                </div>
              ) : showLoadError ? (
                <div className="m-empty">
                  <h3>{tr("加载失败", "Failed to load")}</h3>
                  <p>{error}</p>
                  <button type="button" className="m-btn m-btn-secondary m-btn-sm" onClick={() => { void loadXray(false); }}>
                    {tr("重试", "Retry")}
                  </button>
                </div>
              ) : (
                <MobileCardInteraction.Provider value={cardInteraction}>
                  {history.control}
                  {matter?.task.text && xray?.threadPage?.rootTurnIncluded !== false && (
                <div className="m-msg-row is-user">
                  <div className="m-msg-meta">
                    <span>{tr("你", "You")}</span>
                    <span>{formatMobileTime(matter.task.createdAt)}</span>
                  </div>
                  <div className="m-bubble-user">
                    <div>{matter.task.text}</div>
                    {(xray?.inputArtifacts?.length ?? 0) > 0 && (
                      <div className="m-att-list">
                        {xray!.inputArtifacts!.map((art) => (
                          <button
                            key={art.id}
                            type="button"
                            className="m-att-chip"
                            disabled={!store.workstationOnline}
                            onClick={() => { void store.downloadArtifact(art.id, art.name); }}
                          >
                            <span>📎 {art.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {threadModel?.entries.map((entry, entryIndex, entries) => {
                if (entry.kind === "root_report" && matter?.task.result?.text) {
                  return (
                    <div key={entry.id} className="m-msg-row is-assistant">
                      <div className="m-msg-meta">
                        {hasRootReportAuthor && (
                          <>
                            <PartnerAvatar agent={rootActor} size="xs" />
                            <strong>{rootActor?.name ?? rootActorId}</strong>
                          </>
                        )}
                        <time>{formatMobileTime(entry.at)}</time>
                      </div>
                      <div className="m-bubble-assistant">
                        {renderTrace(rootRun, entry.runSegment)}
                        <MobileMarkdown
                          text={matter.task.result.text}
                          streaming={matter.task.status === "running" || matter.task.status === "queued"}
                          superseded={threadModel.hasFollowupAfterRoot || hasSubsequentConversationAfter(entries, entryIndex)}
                        />
                        {(matter.task.result.artifacts?.length ?? 0) > 0 && (
                          <div className="m-att-list">
                            {matter.task.result.artifacts.map((art) => (
                              <button
                                key={art.id}
                                type="button"
                                className="m-att-chip"
                                disabled={!store.workstationOnline}
                                onClick={() => { void store.downloadArtifact(art.id, art.name); }}
                              >
                                <span>📎 {art.name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                if (entry.kind === "root_interim") {
                  if (queued || !store.workstationOnline) {
                    return <div key={entry.id} className="m-bubble-system">
                      {summary || tr("电脑离线，暂时无法查看实时进度。", "This computer is offline. Live progress is unavailable.")}
                    </div>;
                  }
                  return (
                    <div key={entry.id} className="m-msg-row is-assistant">
                      <div className="m-msg-meta">
                        <PartnerAvatar agent={rootActor} size="xs" />
                        <strong>{rootActor?.name ?? tr("负责伙伴", "Lead Partner")}</strong>
                        <time>{sidebarStatus?.statusLabel}</time>
                      </div>
                      <div className="m-bubble-assistant">
                        {renderTrace(rootRun, entry.runSegment)}
                        <div style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--m-text-2)" }}>
                          <span className="m-spinner is-sm" />
                          <span>
                            {summary
                              || tr("伙伴正在电脑上推进任务…", "Partner is working on this task…")}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                }

                if (entry.kind === "root_terminal") {
                  return (
                    <div key={entry.id} className="m-bubble-system">
                      {matter?.task.error || summary || tr("任务已中止", "Task stopped")}
                    </div>
                  );
                }

                if (entry.kind === "run_segment") {
                  return (
                    <div key={entry.id} className="m-msg-row is-assistant">
                      {renderTrace(entry.runSummary, entry.segment)}
                    </div>
                  );
                }

                if (entry.kind === "timeline") {
                  const item = entry.item;
                  const isUserSide =
                    isBossInstructionItem(item)
                    || item.subKind === "user_instruction"
                    || item.subKind === "followup_queued";

                  if (isUserSide) {
                    return (
                      <div key={entry.id} className="m-msg-row is-user">
                        <div className="m-msg-meta">
                          <span>{item.subKind === "followup_queued" ? tr("追问 · 等待上线", "Follow-up · Queued") : tr("补充指令", "Follow-up")}</span>
                          <span>{formatMobileTime(item.at)}</span>
                        </div>
                        <div className="m-bubble-user">{item.body || item.title}</div>
                      </div>
                    );
                  }

                  if (item.kind === "followup" || item.kind === "mail" || item.kind === "review") {
                    const sender = item.fromAgentId ? store.agentsById.get(item.fromAgentId) : owner;
                    const attachedArts = (item.artifactIds ?? [])
                      .map((id) => artifactsById.get(id))
                      .filter((a): a is Artifact => Boolean(a));
                    if (!item.body?.trim() && !item.title?.trim()) return null;
                    return (
                      <div key={entry.id} className="m-msg-row is-assistant">
                        <div className="m-msg-meta">
                          <PartnerAvatar agent={sender} size="xs" />
                          <strong>{sender?.name ?? item.title}</strong>
                          <time>{formatMobileTime(item.at)}</time>
                        </div>
                        <div className="m-bubble-assistant">
                          {renderTrace(item.taskId && item.kind === "followup" ? xray?.runsByTask?.[item.taskId] : undefined, entry.runSegment)}
                          {item.body?.trim() ? (
                            <MobileMarkdown
                              text={item.body}
                              streaming={isActiveFollowupItem(item) || item.metadata?.status === "running" || item.metadata?.status === "queued"}
                              superseded={hasSubsequentConversationAfter(entries, entryIndex)}
                            />
                          ) : (
                            <div>{item.title}</div>
                          )}
                          {attachedArts.length > 0 && (
                            <div className="m-att-list">
                              {attachedArts.map((art) => (
                                <button
                                  key={art.id}
                                  type="button"
                                  className="m-att-chip"
                                  disabled={!store.workstationOnline}
                                  onClick={() => { void store.downloadArtifact(art.id, art.name); }}
                                >
                                  <span>📎 {art.name}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }

                  if (item.title?.trim()) {
                    return (
                      <div key={entry.id} className="m-bubble-system">
                        {item.title}
                      </div>
                    );
                  }
                }

                return null;
              })}

              {pendingDecisions.map((ap) => (
                <div key={ap.id}
                  ref={target?.kind === "approval" && target.id === ap.id ? approvalTarget : undefined}
                  data-approval-target={target?.kind === "approval" && target.id === ap.id || undefined}
                >
                  <MobileApprovalCard approval={ap} store={store} onResolved={() => {
                    // The live list may update before the cached detail. Never offer an acknowledged action twice.
                    setResolvedHere(prev => [...prev, ap.id]);
                    void loadXray(true);
                  }} />
                </div>
              ))}
                </MobileCardInteraction.Provider>
              )}
            </div>
          </div>
          {threadScroll.showLatest && (
            <button
              type="button"
              className="m-scroll-bottom-btn"
              onClick={() => threadScroll.scrollToBottom("smooth")}
            >
              ↓ {tr("回到底部", "Latest")}
            </button>
          )}
        </div>
      )}

      {tab === "overview" && matter && (
        <div className="m-scroll">
          <div className="m-scroll-pad">
            <div className="m-card m-card-pad" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                {sidebarStatus && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <MatterStatusGlyph kind={sidebarStatus.iconKind} />
                    <span className={`m-pill is-${sidebarStatus.statusTone}`}>{sidebarStatus.statusLabel}</span>
                  </span>
                )}
                <span className="m-cell-time">
                  {tr("更新于 {time}", "Updated {time}", {
                    time: formatMobileTime(matter.lastDeliveredAt ?? matter.task.updatedAt),
                  })}
                </span>
              </div>
              <h2 className="m-task-detail-title">{matter.task.title}</h2>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                {owner && (
                  <div className="m-task-owner">
                    <PartnerAvatar agent={owner} size="xs" />
                    <span>{owner.name}</span>
                  </div>
                )}
                {projectName && <span className="m-pill is-muted">{projectName}</span>}
              </div>
            </div>

            {matter.bossSummary && (
              <>
                <div className="m-section-head">
                  <span>{tr("最新进展摘要", "Latest Summary")}</span>
                </div>
                <div className="m-card m-card-pad">
                  <MobileMarkdown text={matter.bossSummary} superseded />
                </div>
              </>
            )}

            {(xray?.subtasks?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>
                    {tr("子任务清单 ({done}/{total})", "Subtasks ({done}/{total})", {
                      done: xray!.subtasks.filter((s) => s.status === "completed").length,
                      total: xray!.subtasks.length,
                    })}
                  </span>
                </div>
                <div className="m-list-group">
                  {xray!.subtasks.map((sub) => {
                    const subAgent = sub.assigneeAgentId ? store.agentsById.get(sub.assigneeAgentId) : undefined;
                    const tone =
                      sub.status === "completed"
                        ? "is-done"
                        : sub.status === "running"
                          ? "is-running"
                          : sub.status === "failed"
                            ? "is-failed"
                            : "is-idle";
                    const glyph =
                      sub.status === "completed"
                        ? "✓"
                        : sub.status === "running"
                          ? "•"
                          : sub.status === "failed"
                            ? "!"
                            : "○";
                    return (
                      <div key={sub.id} className="m-subtask-row">
                        <span className={`m-subtask-icon ${tone}`}>{glyph}</span>
                        <div className="m-cell-body">
                          <span className="m-cell-title" style={{ whiteSpace: "normal" }}>
                            {sub.title}
                          </span>
                          <span className="m-cell-sub">
                            {subAgent?.name ?? tr("协作伙伴", "Collaborator")}
                            {sub.error ? ` · ${sub.error}` : ""}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <div style={{ display: "flex", gap: 10 }}>
              {isRunning && (
                <button
                  type="button"
                  className="m-btn m-btn-danger-soft m-btn-block"
                  onClick={() => { void store.stopMatter(taskId); }}
                >
                  {tr("停止当前执行", "Stop Execution")}
                </button>
              )}
              {canMarkMatterComplete(interactionState) && (
                <button
                  type="button"
                  className="m-btn m-btn-primary m-btn-block"
                  disabled={!store.workstationOnline}
                  onClick={() => { void handleToggleClose(); }}
                >
                  {tr("标记任务完成", "Mark Complete")}
                </button>
              )}
              {interactionState === "closed" && (
                <button
                  type="button"
                  className="m-btn m-btn-secondary m-btn-block"
                  disabled={!store.workstationOnline}
                  onClick={() => { void handleToggleClose(); }}
                >
                  {tr("重新打开任务", "Reopen Task")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "deliverables" && (
        <div className="m-scroll">
          <div className="m-scroll-pad">
            {(xray?.documents?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>{tr("事项文档 ({n})", "Documents ({n})", { n: xray!.documents!.length })}</span>
                </div>
                <div className="m-list-group">
                  {xray!.documents!.map((doc) => (
                    <button
                      key={doc.id}
                      type="button"
                      className="m-list-cell"
                      onClick={() => { void openDocument(doc); }}
                    >
                      <FileIcon />
                      <div className="m-cell-body">
                        <span className="m-cell-title">{doc.title}</span>
                        <span className="m-cell-sub">
                          {tr("版本 v{rev} · {time}", "Rev {rev} · {time}", {
                            rev: doc.currentRevision ?? 1,
                            time: formatMobileTime(doc.updatedAt),
                          })}
                        </span>
                      </div>
                      <ChevronRightIcon />
                    </button>
                  ))}
                </div>
              </>
            )}

            {(xray?.artifacts?.length ?? 0) > 0 && (
              <>
                <div className="m-section-head">
                  <span>{tr("产出文件 ({n})", "Artifacts ({n})", { n: xray!.artifacts.length })}</span>
                </div>
                <div className="m-list-group">
                  {xray!.artifacts.map((art) => (
                    <button
                      key={art.id}
                      ref={target?.kind === "artifact" && target.id === art.id ? artifactTarget : undefined}
                      data-target={target?.kind === "artifact" && target.id === art.id || undefined}
                      type="button"
                      className="m-list-cell"
                      disabled={!store.workstationOnline}
                      onClick={() => { void store.downloadArtifact(art.id, art.name); }}
                    >
                      <FileIcon />
                      <div className="m-cell-body">
                        <span className="m-cell-title">{art.name}</span>
                        <span className="m-cell-sub">
                          {formatMobileBytes(art.size)} · {formatMobileTime(art.createdAt)}
                        </span>
                      </div>
                      <span className="m-pill is-accent">{tr("下载", "Save")}</span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {deliverablesCount === 0 && (
              <div className="m-empty">
                <div className="m-empty-icon">
                  <FileIcon />
                </div>
                <h3>{tr("暂无交付文档或产物", "No Deliverables Yet")}</h3>
                <p>
                  {tr(
                    "伙伴生成的方案文档、报告或附件会自动归集在这里，支持手机直接阅读或下载。",
                    "Documents, reports, and files produced by Partners will appear here for reading and download.",
                  )}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      <MobileComposer
        prefillRef={prefillRef}
        draftSlot={store.draftSlot("task", taskId)}
        placeholder={
          isRunning
            ? tr("继续补充要求或插话指导…", "Send a steer or follow-up…")
            : tr("补充要求、追问或继续推进…", "Reply with follow-up instructions…")
        }
        running={isRunning}
        hintText={
          isRunning
            ? tr("伙伴正在推进中…", "Partner is working…")
            : !store.workstationOnline
              ? tr("追问等待「{name}」上线，文件与审批暂不可用", "Follow-ups wait for {name}. Files and approvals are unavailable.", { name: store.workstationName })
              : undefined
        }
        onSend={handleInstruct}
        onStop={isRunning ? () => { void store.stopMatter(taskId); } : undefined}
        onUploadFiles={store.uploadFiles}
      />

      <MobileBottomSheet
        open={menuOpen && store.workstationOnline}
        title={tr("任务操作", "Task Actions")}
        onClose={() => setMenuOpen(false)}
      >
        <button
          type="button"
          className="m-action-item"
          onClick={() => {
            setMenuOpen(false);
            void loadXray(false);
          }}
        >
          <span>{tr("刷新最新进展", "Refresh Progress")}</span>
        </button>

        {isRunning && (
          <button
            type="button"
            className="m-action-item is-danger"
            onClick={() => {
              setMenuOpen(false);
              void store.stopMatter(taskId);
            }}
          >
            <span>{tr("停止当前执行", "Stop Running Turn")}</span>
          </button>
        )}

        {(canMarkMatterComplete(interactionState) || interactionState === "closed") && (
          <button
            type="button"
            className="m-action-item"
            disabled={!store.workstationOnline}
            onClick={() => { void handleToggleClose(); }}
          >
            <span>
              {interactionState === "closed"
                ? tr("重新打开任务", "Reopen Task")
                : tr("标记任务完成", "Mark Complete")}
            </span>
          </button>
        )}

        {summary && (
          <button
            type="button"
            className="m-action-item"
            onClick={() => {
              setMenuOpen(false);
              void navigator.clipboard?.writeText(summary).then(() => {
                store.showToast(tr("已复制进展摘要", "Summary copied"), "ok");
              }).catch(() => {});
            }}
          >
            <span>{tr("复制进展摘要", "Copy Summary")}</span>
          </button>
        )}
      </MobileBottomSheet>

      <MobileBottomSheet
        open={Boolean(activeDoc)}
        tall
        title={activeDoc ? `${activeDoc.title} · v${activeDoc.currentRevision ?? 1}` : undefined}
        onClose={closeDocument}
      >
        {activeDoc && (activeDoc.contentDeferred
          ? docLoadFailed ? (
            <button type="button" className="m-btn m-btn-secondary" onClick={() => { void openDocument(activeDoc); }}>
              {tr("加载失败，点击重试", "Failed to load. Tap to retry.")}
            </button>
          ) : <p role="status">{tr("正在加载文档…", "Loading document…")}</p>
          : <MobileMarkdown text={activeDoc.content} superseded />)}
      </MobileBottomSheet>
    </section>
  );
}
