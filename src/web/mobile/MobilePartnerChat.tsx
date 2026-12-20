import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type {
  ConversationMessage,
  Run,
  Snapshot,
} from "../../../packages/agent/protocol.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import type { MatterReplyInteractionState } from "../../panels/AgentSnippetCard";
import { AI_ACCOUNT_LIMIT } from "../../../packages/agent/service-entitlements.ts";
import { KEYLINE_RUNTIME_ID } from "../../../packages/agent/runtime-catalog.ts";
import { LiveAiUpgrade } from "../../shared/PlanGuide";
import { useConversationStreamScroll } from "../../panels/conversation-stream-scroll.ts";
import { selectChannelPendingApprovals } from "../../shared/approval-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { formatLiveChatPhaseLabel, reconcileEffectiveLiveRuns, resolveChannelLiveChatRun } from "../../panels/partner-sidebar-status.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import { formatMobileTime } from "./mobile-helpers.ts";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  BackChevronIcon,
  MobileCardInteraction,
  MobileComposer,
  MobileMarkdown,
  MobileNavBar,
  RefreshIcon,
  type MobileUploadedAttachment,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

function RunTraceCollapsible({ run }: { run?: Run }) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  if (!run) return null;
  const tools = (run.tools ?? []).filter((t) => t.name !== "capability_overview");
  const thinking = (run.thinking ?? []).filter((s) => Boolean(s.detail?.trim()));
  const total = tools.length + thinking.length;
  if (total === 0) return null;

  return (
    <div>
      <button
        type="button"
        className="m-trace-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>
          {open
            ? tr("收起思考与工具 ({n})", "Hide trace ({n})", { n: total })
            : tr("查看思考与工具 ({n})", "View trace ({n})", { n: total })}
        </span>
      </button>
      {open && (
        <div className="m-trace-box">
          {thinking.map((step) => (
            <div key={`t-${step.id}`} className="m-trace-step">
              <span>💭</span>
              <span>{step.detail}</span>
            </div>
          ))}
          {tools.map((tool) => (
            <div key={tool.id} className="m-trace-step">
              <span>{tool.status === "running" ? "⏳" : tool.status === "failed" ? "⚠️" : "✓"}</span>
              <div>
                <span className="m-trace-tool-name">{tool.label || tool.name}</span>
                {tool.error && <div style={{ color: "var(--m-danger)" }}>{tool.error}</div>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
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
  const parentInteraction = useContext(MobileCardInteraction);
  const prefillRef = useRef<NonNullable<MatterReplyInteractionState["onPrefillPrompt"]>>(null);

  const agent = target.agentId ? store.agentsById.get(target.agentId) : undefined;

  const loadSnapshot = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const next = await store.fetchChannelSnapshot(target.channelId);
      setSnapshot(next);
      setOptimisticMsgs([]);
    } catch (err) {
      if (!silent) {
        store.showToast(
          err instanceof Error ? err.message : tr("加载对话失败", "Failed to load conversation"),
          "error",
        );
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [store, target.channelId, tr]);

  const hasOpened = useRef(false);
  const wasActive = useRef(false);
  useEffect(() => {
    if (active && !wasActive.current) {
      if (hasOpened.current) {
        cloudBridge.scheduleChannelSnapshotRefresh(target.channelId);
      } else {
        hasOpened.current = true;
        void loadSnapshot(true);
      }
    }
    wasActive.current = active;
  }, [active, loadSnapshot, target.channelId]);

  useEffect(() => {
    if (!active) return;
    const offAgent = cloudBridge.addEventListener("agent-event", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const snap = payload as Snapshot;
      if (snap.channelId && snap.channelId !== target.channelId) return;
      if (Array.isArray(snap.messages)) {
        setSnapshot(snap);
        setOptimisticMsgs([]);
      }
    });
    const offWs = cloudBridge.addEventListener("cloud-workspace-updated", (payload) => {
      const channelIds = (payload as { channelIds?: string[] } | undefined)?.channelIds;
      if (!channelIds?.length || channelIds.includes(target.channelId)) {
        cloudBridge.scheduleChannelSnapshotRefresh(target.channelId);
      }
    });
    return () => {
      offAgent();
      offWs();
    };
  }, [active, target.channelId]);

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
  const latestRun = lastMsg?.runId ? runsById.get(lastMsg.runId) : undefined;
  const latestRunId = snapshot?.runs?.at(-1)?.id ?? lastMsg?.runId;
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
          id: a.cloudAttachmentId,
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
      cloudBridge.scheduleChannelSnapshotRefresh(target.channelId);
    } catch (err) {
      setOptimisticMsgs((prev) => prev.filter((m) => m.id !== tempId));
      throw err;
    }
  };

  const cardInteraction: MatterReplyInteractionState = {
    ...parentInteraction,
    busy: parentInteraction.busy || !active || !store.workstationOnline || isRunning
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
          ref={chatScroll.streamRef}
          className="m-chat-stream"
          onScroll={chatScroll.handleScroll}
        >
          <div ref={chatScroll.contentRef} className="m-chat-stream-inner">
            {loading ? (
          <div className="m-empty">
            <span className="m-spinner" />
            <p>{tr("正在加载对话记录…", "Loading conversation…")}</p>
          </div>
        ) : messages.length === 0 && activeRuns.length === 0 ? (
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
            {messages.map((msg) => {
              const isUser = msg.role === "user";
              const run = msg.runId ? runsById.get(msg.runId) : undefined;
              const senderAgent = !isUser
                ? (msg.senderAgentId ? store.agentsById.get(msg.senderAgentId) : agent)
                : undefined;
              const senderName = isUser
                ? tr("你", "You")
                : senderAgent?.name || target.title;

              return (
                <div key={msg.id} className={`m-msg-row ${isUser ? "is-user" : "is-assistant"}`}>
                  <div className="m-msg-meta">
                    {!isUser && <PartnerAvatar agent={senderAgent} size="xs" />}
                    <strong>{senderName}</strong>
                    <time>{formatMobileTime(msg.createdAt)}</time>
                  </div>
                  {isUser ? (
                    <div className="m-bubble-user">
                      <div>{msg.text}</div>
                      {(msg.attachments?.length ?? 0) > 0 && (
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
                      )}
                    </div>
                  ) : (
                    <div className="m-bubble-assistant">
                      <RunTraceCollapsible run={run} />
                      <MobileMarkdown
                        text={msg.text}
                        streaming={run?.status === "running" && msg === lastMsg}
                        superseded={msg.role !== "assistant" || msg !== lastMsg || msg.runId !== latestRunId}
                      />
                      {(msg.attachments?.length ?? 0) > 0 && (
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
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {!isRunning && latestRun?.status === "failed" && latestRun.error === AI_ACCOUNT_LIMIT &&
              latestRun.runtimeProviderId === KEYLINE_RUNTIME_ID && (
                <div className="m-bubble-system">
                  <div>{tr("Keyline AI 剩余额度不足，请缩短上下文或等待额度重置。", "Insufficient Keyline AI allowance. Shorten the context or wait for a reset.")}</div>
                  <LiveAiUpgrade />
                </div>
              )}
            {activeRuns.map((run) => {
              const activeTool = [...(run.tools ?? [])].reverse().find((t) => t.status === "running");
              return (
                <div key={run.id} className="m-msg-row is-assistant">
                  <div className="m-msg-meta">
                    <PartnerAvatar agent={agent} size="xs" dotState="busy" />
                    <strong>{target.title}</strong>
                    <time>
                      {formatLiveChatPhaseLabel(run.phase)}
                      {activeTool ? ` · ${activeTool.label || activeTool.name}` : ""}
                    </time>
                  </div>
                  <div className="m-bubble-assistant">
                    <RunTraceCollapsible run={run} />
                    {run.draftText?.trim() ? (
                      <MobileMarkdown text={run.draftText} streaming />
                    ) : (
                      <div style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--m-text-2)" }}>
                        <span className="m-spinner is-sm" />
                        <span>{tr("正在思考并处理中…", "Thinking and working…")}</span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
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
        hintText={
          isRunning
            ? tr("伙伴正在回复中…", "Partner is responding…")
            : !store.workstationOnline
              ? tr("消息等待「{name}」上线后发送", "Messages wait for {name}", { name: store.workstationName })
              : undefined
        }
        onSend={handleSend}
        onStop={isRunning ? () => { void store.stopDirectRun(target.channelId); } : undefined}
        onUploadFiles={store.uploadFiles}
      />
    </section>
  );
}
