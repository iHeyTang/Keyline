import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  ConversationMessage,
  Run,
  Snapshot,
} from "../../../packages/agent/protocol.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { MobileCardInteraction } from "./mobile-card-context.ts";
import type { MatterReplyInteractionState } from "../../panels/AgentSnippetCard";
import { useConversationStreamScroll } from "../../panels/conversation-stream-scroll.ts";
import { selectChannelPendingApprovals } from "../../shared/approval-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { buildDirectChatResumePrompt } from "../../shared/runtime-recovery.ts";
import { formatLiveChatPhaseLabel, reconcileEffectiveLiveRuns, resolveChannelLiveChatRun } from "../../panels/partner-sidebar-status.ts";
import { useMobileRefresh } from "./mobile-refresh.ts";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import { formatMobileTime } from "./mobile-helpers.ts";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  BackChevronIcon,
  MobileComposer,
  MobileMarkdown,
  MobileNavBar,
  MobileRecoveryCard,
  RefreshIcon,
  type MobileUploadedAttachment,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

import { MobileAssistantMessage } from "./MobileExecutionTrace.tsx";
import { useMobileConversationHistory } from "./mobile-conversation-history.tsx";

export function MobilePartnerChatStream({
  target,
  agent,
  store,
  messages,
  runsById,
  latestRun,
  latestRunId,
  activeRuns,
  channelApprovals,
  isRunning,
  hasOptimistic,
  historyControl,
  onRecoverRun,
}: {
  target: MobileChatTarget;
  agent?: AgentProfile;
  store: MobileWorkspaceStore;
  messages: readonly ConversationMessage[];
  runsById: ReadonlyMap<string, Run>;
  latestRun?: Run;
  latestRunId?: string;
  activeRuns: readonly Run[];
  channelApprovals: readonly ApprovalRequest[];
  isRunning: boolean;
  hasOptimistic: boolean;
  historyControl?: ReactNode;
  onRecoverRun?: (run: Run, originalUserText: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const executionTraceForChat = (run: Run) => ({
    runId: run.id,
    scope: { channelId: target.channelId },
    count: run.traceCount,
    cliLogCount: run.cliLogCount,
    tools: run.tools,
    thinking: run.thinking,
  });

  const latestRunOriginalPrompt = useMemo(() => {
    if (!latestRun) return "";
    return messages
      .filter((m) => m.runId === latestRun.id && m.role === "user")
      .map((m) => m.text.trim())
      .filter(Boolean)
      .join("\n");
  }, [latestRun, messages]);

  const showLatestRecovery = !isRunning
    && !hasOptimistic
    && Boolean(latestRun)
    && (latestRun!.status === "failed" || latestRun!.status === "interrupted" || latestRun!.status === "stopped");
  const canRetryLatest = Boolean(
    showLatestRecovery
    && store.workstationOnline
    && channelApprovals.length === 0
    && onRecoverRun
    && (latestRun!.status !== "stopped" || Boolean(latestRunOriginalPrompt)),
  );

  return (
    <>
      {historyControl}
      {messages.map((msg, idx) => {
        const attachments = (msg.attachments?.length ?? 0) > 0 && (
          <div className="m-att-list">
            {msg.attachments.map((att) => (
              <button
                key={att.id}
                type="button"
                className="m-att-chip"
                onClick={() => { void store.downloadArtifact(att.id, att.name); }}
              >
                <span>📎 {att.name}</span>
              </button>
            ))}
          </div>
        );
        const time = formatMobileTime(msg.createdAt);
        const run = msg.runId ? runsById.get(msg.runId) : undefined;
        const isLastMsgOfRun = Boolean(msg.runId) && messages[idx + 1]?.runId !== msg.runId;
        const showHistoricalRunError = Boolean(
          isLastMsgOfRun
          && run
          && run.id !== latestRun?.id
          && (
            run.status === "failed"
            || ((run.status === "interrupted" || run.status === "stopped") && msg.role === "user")
          ),
        );

        if (msg.role === "user") {
          return (
            <Fragment key={msg.id}>
              <div className="m-msg-row is-user">
                <div className="m-msg-meta">
                  <strong>{tr("你", "You")}</strong>
                  <time>{time}</time>
                </div>
                <div className="m-bubble-user">
                  <div>{msg.text}</div>
                  {attachments}
                </div>
              </div>
              {showHistoricalRunError && run && (run.status === "failed" || run.status === "interrupted" || run.status === "stopped") && (
                <MobileRecoveryCard status={run.status} error={run.error} canRetry={false} />
              )}
            </Fragment>
          );
        }

        const sender = msg.senderAgentId ? store.agentsById.get(msg.senderAgentId) : agent;
        return (
          <Fragment key={msg.id}>
            <MobileAssistantMessage
              author={(
                <>
                  <PartnerAvatar agent={sender} size="xs" />
                  <strong>{sender?.name || target.title}</strong>
                </>
              )}
              time={time}
              trace={run ? executionTraceForChat(run) : undefined}
            >
              <MobileMarkdown
                text={msg.text}
                streaming={run?.status === "running" && msg === lastMsg}
                superseded={msg.role !== "assistant" || msg !== lastMsg || msg.runId !== latestRunId}
              />
              {attachments}
            </MobileAssistantMessage>
            {showHistoricalRunError && run && run.status === "failed" && (
              <MobileRecoveryCard status="failed" error={run.error} canRetry={false} />
            )}
          </Fragment>
        );
      })}

      {showLatestRecovery && latestRun && (latestRun.status === "failed" || latestRun.status === "interrupted" || latestRun.status === "stopped") && (
        <MobileRecoveryCard
          status={latestRun.status}
          error={latestRun.error}
          canRetry={canRetryLatest}
          onRetry={canRetryLatest && onRecoverRun ? () => onRecoverRun(latestRun, latestRunOriginalPrompt) : undefined}
        />
      )}

      {activeRuns.map((run) => {
        const activeTool = [...(run.tools ?? [])].reverse().find((tool) => tool.status === "running");
        const phase = formatLiveChatPhaseLabel(run.phase);
        return (
          <MobileAssistantMessage
            key={run.id}
            author={(
              <>
                <PartnerAvatar agent={agent} size="xs" dotState="busy" />
                <strong>{target.title}</strong>
              </>
            )}
            time={activeTool ? `${phase} · ${activeTool.label || activeTool.name}` : phase}
            trace={executionTraceForChat(run)}
          >
            {run.draftText?.trim() ? (
              <MobileMarkdown text={run.draftText} streaming />
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--m-text-2)" }}>
                <span className="m-spinner is-sm" />
                <span>{tr("正在思考并处理中…", "Thinking and working…")}</span>
              </div>
            )}
          </MobileAssistantMessage>
        );
      })}
    </>
  );
}

function withEarlierSnapshot(earlier: Snapshot, latest: Snapshot): Snapshot {
  const latestRunIds = new Set(latest.runs.map((run) => run.id));
  const latestMessageIds = new Set(latest.messages.map((message) => message.id));
  return {
    ...latest,
    hasEarlier: earlier.hasEarlier,
    runs: [...earlier.runs.filter((run) => !latestRunIds.has(run.id)), ...latest.runs],
    messages: [...earlier.messages.filter((message) =>
      !latestRunIds.has(message.runId) && !latestMessageIds.has(message.id)), ...latest.messages],
  };
}

function refreshSnapshot(previous: Snapshot | null, latest: Snapshot): Snapshot {
  const firstRun = latest.runs[0];
  if (!firstRun || !previous || previous.channelId !== latest.channelId
    || Boolean(previous.historyLimited) !== Boolean(latest.historyLimited) || !latest.hasEarlier) return latest;
  const firstIndex = previous.runs.findIndex((run) => run.id === firstRun.id);
  if (firstIndex < 0) return latest;
  const earlier = previous.runs.slice(0, firstIndex);
  const earlierIds = new Set(earlier.map((run) => run.id));
  return withEarlierSnapshot({
    ...previous,
    runs: earlier,
    messages: previous.messages.filter((message) => earlierIds.has(message.runId)),
  }, latest);
}

export function MobilePartnerChat({
  target,
  store,
  active,
  onBack,
  onOpenMatter,
}: {
  target: MobileChatTarget;
  store: MobileWorkspaceStore;
  active: boolean;
  onBack: () => void;
  onOpenMatter: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [optimisticMsgs, setOptimisticMsgs] = useState<ConversationMessage[]>([]);
  const prefillRef = useRef<NonNullable<MatterReplyInteractionState["onPrefillPrompt"]>>(null);

  const agent = target.agentId ? store.agentsById.get(target.agentId) : undefined;

  const { fetchChannelSnapshot, showToast } = store;
  const mounted = useRef(true);
  const channel = useRef(target.channelId);
  channel.current = target.channelId;
  const readSnapshot = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const next = await fetchChannelSnapshot(target.channelId);
      if (!mounted.current || channel.current !== target.channelId) return;
      setSnapshot((previous) => refreshSnapshot(previous, next));
      setOptimisticMsgs([]);
    } catch (err) {
      if (!mounted.current || channel.current !== target.channelId) return;
      if (!silent) {
        showToast(
          err instanceof Error ? err.message : tr("加载对话失败", "Failed to load conversation"),
          "error",
        );
      }
    } finally {
      if (mounted.current && channel.current === target.channelId) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [fetchChannelSnapshot, showToast, target.channelId, tr]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { refresh: loadSnapshot, schedule: scheduleRefresh } = useMobileRefresh(
    { kind: "chat", channelId: target.channelId }, active, readSnapshot,
  );

  const runsById = useMemo(() => {
    const map = new Map<string, Run>();
    for (const r of snapshot?.runs ?? []) {
      map.set(r.id, r);
    }
    return map;
  }, [snapshot?.runs]);

  const activeRuns = useMemo(
    () => store.workstationOnline ? (snapshot?.runs ?? []).filter((r) => r.status === "running") : [],
    [store.workstationOnline, snapshot?.runs],
  );

  const liveRuns = useMemo(
    () =>
      reconcileEffectiveLiveRuns({
        liveRuns: store.liveRuns,
        snapshotChannelId: target.channelId,
        snapshotRuns: snapshot?.runs,
        fallbackAgentId: target.agentId,
      }),
    [store.liveRuns, target.channelId, snapshot?.runs, target.agentId],
  );

  const activeChatRun = useMemo(
    () => resolveChannelLiveChatRun(target.channelId, liveRuns),
    [target.channelId, liveRuns],
  );

  const isRunning = store.workstationOnline && (activeRuns.length > 0 || Boolean(activeChatRun));

  const channelApprovals = useMemo(
    () => selectChannelPendingApprovals(store.pendingApprovals, target.channelId),
    [store.pendingApprovals, target.channelId],
  );

  const messages = useMemo(() => {
    const base = snapshot?.messages ?? [];
    if (optimisticMsgs.length === 0) return base;
    return [...base, ...optimisticMsgs];
  }, [snapshot?.messages, optimisticMsgs]);

  const isChatReady = !loading;
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const latestRun = snapshot?.runs?.at(-1) ?? (lastMsg?.runId ? runsById.get(lastMsg.runId) : undefined);
  const latestRunId = latestRun?.id ?? lastMsg?.runId;

  const viewedChannel = useMemo(
    () => store.channels.find((c) => c.id === target.channelId),
    [store.channels, target.channelId],
  );
  const lastMarkedChannelKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!active || loading || isRunning || !store.workstationOnline) return;
    if (!viewedChannel?.lastReplyAt || viewedChannel.lastReplyAt <= (viewedChannel.lastViewedAt ?? 0)) return;
    const key = `${viewedChannel.id}:${viewedChannel.lastReplyAt}`;
    if (lastMarkedChannelKeyRef.current === key) return;
    const markIfVisible = () => {
      if (document.hidden || lastMarkedChannelKeyRef.current === key) return;
      lastMarkedChannelKeyRef.current = key;
      void store.markChannelViewed(viewedChannel.id, viewedChannel.lastReplyAt);
    };
    markIfVisible();
    document.addEventListener("visibilitychange", markIfVisible);
    return () => document.removeEventListener("visibilitychange", markIfVisible);
  }, [active, isRunning, loading, store.markChannelViewed, store.workstationOnline, viewedChannel?.id, viewedChannel?.lastReplyAt, viewedChannel?.lastViewedAt]);
  const activeRunScrollSignature = activeRuns
    .map((r) => `${r.id}:${r.phase ?? ""}:${r.draftText?.length ?? 0}:${r.tools?.length ?? 0}:${r.thinking?.length ?? 0}`)
    .join(",");
  const chatContentVersion = [
    isChatReady ? "ready" : "loading",
    messages.length,
    lastMsg?.id ?? "",
    lastMsg?.text?.length ?? 0,
    activeRunScrollSignature,
    channelApprovals.map((a) => a.id).join(","),
  ].join(":");
  const chatScroll = useConversationStreamScroll({
    resetKey: `${target.channelId}:${isChatReady ? "ready" : "loading"}`,
    contentVersion: chatContentVersion,
  });

  const history = useMobileConversationHistory({
    cursor: snapshot?.hasEarlier ? snapshot.runs[0]?.id : undefined,
    historyLimited: snapshot?.historyLimited,
    identity: target.channelId,
    active,
    scroll: chatScroll,
    async loadEarlier(cursor, beforePrepend) {
      const page = await fetchChannelSnapshot(target.channelId, cursor);
      if (!mounted.current || (page.channelId && page.channelId !== target.channelId)) return;
      if (Boolean(page.historyLimited) !== Boolean(snapshot?.historyLimited)) {
        await loadSnapshot(true);
        return;
      }
      beforePrepend();
      setSnapshot((current) => current?.runs[0]?.id === cursor
        && Boolean(current.historyLimited) === Boolean(page.historyLimited) ? withEarlierSnapshot(page, current) : current);
    },
  });

  const handleSend = async (text: string, attachments: MobileUploadedAttachment[]) => {
    const tempId = `opt_${Date.now()}`;
    setOptimisticMsgs((prev) => [
      ...prev,
      {
        id: tempId,
        runId: "",
        role: "user",
        text,
        attachments: attachments.map((a) => ({
          id: a.stagedAttachmentId,
          name: a.name,
          mimeType: a.mimeType,
          size: a.sizeBytes ?? 0,
          createdAt: Date.now(),
        })),
        createdAt: Date.now(),
        channelId: target.channelId,
      },
    ]);
    chatScroll.scrollToBottom("instant");
    window.requestAnimationFrame(() => chatScroll.scrollToBottom("instant"));
    try {
      await store.sendDirectMessage({
        channelId: target.channelId,
        agentId: target.agentId,
        text,
        attachments,
      });
      scheduleRefresh();
    } catch (err) {
      setOptimisticMsgs((prev) => prev.filter((m) => m.id !== tempId));
      throw err;
    }
  };

  const handleRecoverRun = async (failedRun: Run, originalUserText: string) => {
    const prompt = failedRun.status === "stopped"
      ? originalUserText.trim()
      : buildDirectChatResumePrompt(failedRun.status === "failed" ? "failed" : "interrupted", originalUserText);
    if (!prompt) return;
    try {
      await handleSend(prompt, []);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("重试失败，请稍后重试", "Failed to retry"),
        "error",
      );
    }
  };

  const cardInteraction: MatterReplyInteractionState = {
    busy: !active || !store.workstationOnline || isRunning
      || refreshing || optimisticMsgs.length > 0 || channelApprovals.length > 0,
    onSendPrompt: prompt => handleSend(prompt, []),
    onPrefillPrompt: prompt => prefillRef.current?.(prompt),
  };

  const quickPrompts = [
    tr("帮我总结一下当前项目的最近进展", "Summarize recent progress on this project"),
    tr("检查一下有没有待办或风险需要我拍板", "Check if there are any open items or risks for me"),
    tr("起草一份简短的今日进度同步", "Draft a short progress sync for today"),
  ];

  return (
    <section className="m-pushed-page" aria-label={tr("伙伴对话", "Partner Chat")}>
      <MobileNavBar
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{tr("伙伴", "Partners")}</span>
          </button>
        }
        title={target.title}
        subtitle={
          <>
            <span
              className={`m-live-dot${
                isRunning
                  ? " is-busy"
                  : store.workstationOnline
                    ? ""
                    : " is-off"
              }`}
            />
            <span>
              {isRunning || !store.workstationOnline ? `${store.computerLabel} · ` : ""}
              {isRunning
                ? formatLiveChatPhaseLabel(activeChatRun?.phase ?? activeRuns[0]?.phase)
                : store.workstationOnline ? store.workstationName : tr("离线排队", "Queue Mode")}
            </span>
          </>
        }
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            aria-label={tr("刷新对话", "Refresh chat")}
            onClick={() => { void loadSnapshot(false); }}
          >
            <RefreshIcon spinning={refreshing} />
          </button>
        }
      />

      <div className="m-chat-stream-stage">
        <div
          ref={history.setStream}
          className="m-chat-stream"
          onScroll={history.handleScroll}
        >
          <div ref={chatScroll.contentRef} className="m-chat-stream-inner">
            {loading ? (
          <div className="m-empty">
            <span className="m-spinner" />
            <p>{tr("正在加载对话记录…", "Loading conversation…")}</p>
          </div>
        ) : messages.length === 0 && activeRuns.length === 0 && (snapshot?.runs?.length ?? 0) === 0 ? (
          <div className="m-empty">
            <PartnerAvatar agent={agent} size="lg" />
            <h3>{target.title}</h3>
            <p>
              {agent?.roleTitle || agent?.description
                || tr(
                  "给「{name}」上的伙伴发送消息或照片。",
                  "Send a message or photo to your partner on {name}.",
                  { name: store.workstationName },
                )}
            </p>
            <div className="m-quick-prompts">
              {quickPrompts.map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="m-quick-prompt-btn"
                  onClick={() => { void handleSend(sample, []).catch(err => {
                    store.showToast(err instanceof Error ? err.message : tr("发送失败，请重试", "Failed to send message"), "error");
                  }); }}
                >
                  {sample}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <MobileCardInteraction.Provider value={cardInteraction}>
            <MobilePartnerChatStream
              target={target}
              agent={agent}
              store={store}
              messages={messages}
              runsById={runsById}
              latestRun={latestRun}
              latestRunId={latestRunId}
              activeRuns={activeRuns}
              channelApprovals={channelApprovals}
              isRunning={isRunning}
              hasOptimistic={optimisticMsgs.length > 0}
              historyControl={history.control}
              onRecoverRun={handleRecoverRun}
            />
          </MobileCardInteraction.Provider>
        )}
            {channelApprovals.map((ap) => (
              <MobileApprovalCard
                key={ap.id}
                approval={ap}
                store={store}
                onOpenMatter={onOpenMatter}
              />
            ))}
          </div>
        </div>

        {chatScroll.showLatest && (
          <button
            type="button"
            className="m-scroll-bottom-btn"
            onClick={() => chatScroll.scrollToBottom("smooth")}
          >
            ↓ {tr("回到底部", "Latest")}
          </button>
        )}
      </div>

      <MobileComposer
        prefillRef={prefillRef}
        draftSlot={store.draftSlot("chat", target.channelId)}
        placeholder={tr("给 {name} 发消息…", "Message {name}…", { name: target.title })}
        running={isRunning}
        hintText={!store.workstationOnline
          ? tr("消息等待「{name}」上线后发送", "Messages wait for {name}", { name: store.workstationName })
          : undefined}
        onSend={handleSend}
        onStop={isRunning ? () => { void store.stopDirectRun(target.channelId); } : undefined}
        onUploadFiles={store.uploadFiles}
      />
    </section>
  );
}
