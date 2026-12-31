import type { DeviceScopedApproval } from "../../shared/device-bundle-cache.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { MobileMessageAttachments } from "./MobileAttachments.tsx";
import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  Artifact,
  ConversationMessage,
  MatterDocument,
  MatterSummary,
  Run,
  Snapshot,
} from "../../../packages/agent/protocol.ts";
import { isExternalChannel } from "../../panels/chat-channel-model.ts";
import { agentInternalLink } from "../../panels/agent-links.ts";
import type { MatterReplyInteractionState } from "../../panels/AgentSnippetCard";
import { useConversationStreamScroll } from "../../panels/conversation-stream-scroll.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import {
  formatLiveChatPhaseLabel,
  reconcileEffectiveActiveAsyncCommands,
  reconcileEffectiveLiveRuns,
  resolveChannelLiveChatRun,
} from "../../panels/partner-sidebar-status.ts";
import { selectChannelPendingApprovals } from "../../shared/approval-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { dedupeTurnArtifacts } from "../../shared/matter-artifacts.ts";
import { resolveMatterSidebarStatus } from "../../shared/matter-disposition.ts";
import { MatterStatusGlyph } from "../../shared/MatterStatusGlyph.tsx";
import { buildDirectChatResumePrompt } from "../../shared/runtime-recovery.ts";
import { MobileApprovalDeck } from "./MobileApprovalCard.tsx";
import {
  isMobilePreviewableArtifact,
  MobileArtifactPreviewSheet,
  MobileToolImagePreviewSheet,
  type MobileToolImageTarget,
} from "./MobileArtifactPreview.tsx";
import { MobileCardInteraction, MobileCardWorkspace } from "./mobile-card-context.ts";
import { useMobileConversationHistory } from "./mobile-conversation-history.tsx";
import { MobileAssistantMessage } from "./MobileExecutionTrace.tsx";
import { formatMobileTime, mobileCardSummary } from "./mobile-helpers.ts";
import { MobileAsyncCommandDock, MobileWakeupWatchDock } from "./MobileLiveDocks.tsx";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  BackChevronIcon,
  ChevronRightIcon,
  ExternalMessagesIcon,
  MobileComposer,
  MobileMarkdown,
  MobileNavBar,
  MobileRecoveryCard,
  MobileScrollToBottomButton,
  ChevronDownIcon,
  type MobileUploadedAttachment,
} from "./MobilePrimitives.tsx";
import { MobileDocumentSheet, MobileInlineDocCard } from "./MobileThreadExtras.tsx";
import { useMobileRefresh } from "./mobile-refresh.ts";
import { MobileUserBubbleRow } from "./MobileUserMessage.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobilePartnerChatStream({
  target,
  agent,
  store,
  messages,
  runsById,
  runDocsByRunId,
  runMattersByRunId,
  latestRun,
  latestRunId,
  activeRuns,
  channelApprovals,
  isRunning,
  hasOptimistic,
  historyControl,
  onRecoverRun,
  onOpenDocument,
  onOpenMatter,
  onOpenLink,
  onPreviewArtifact,
  onPreviewToolImage,
}: {
  target: MobileChatTarget;
  agent?: AgentProfile;
  store: MobileWorkspaceStore;
  messages: readonly ConversationMessage[];
  runsById: ReadonlyMap<string, Run>;
  runDocsByRunId?: ReadonlyMap<string, readonly MatterDocument[]>;
  runMattersByRunId?: ReadonlyMap<string, readonly MatterSummary[]>;
  latestRun?: Run;
  latestRunId?: string;
  activeRuns: readonly Run[];
  channelApprovals: readonly ApprovalRequest[];
  isRunning: boolean;
  hasOptimistic: boolean;
  historyControl?: ReactNode;
  onRecoverRun?: (run: Run, originalUserText: string) => Promise<void> | void;
  onOpenDocument?: (doc: MatterDocument) => void;
  onOpenMatter?: (taskId: string) => void;
  onOpenLink?: (href: string) => void;
  onPreviewArtifact?: (artifact: Artifact) => void;
  onPreviewToolImage?: (target: MobileToolImageTarget) => void;
}) {
  const { tr } = useI18n();
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const executionTraceForChat = (run: Run) => ({
    runId: run.id,
    scope: { channelId: target.channelId },
    count: run.traceCount,
    cliLogCount: run.cliLogCount,
    tools: run.tools,
    mediaTools: run.mediaTools,
    thinking: run.thinking,
    status: run.status,
    phase: run.phase,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    runtimeKind: run.runtimeKind,
    runtimeProviderId: run.runtimeProviderId,
    model: run.runtimeModel,
    usage: run.usage,
    workstationOnline: store.workstationOnline,
    onPreviewArtifact,
    onPreviewToolImage,
  });

  const replyTextByRunId = useMemo(() => {
    const map = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role !== "assistant" || !msg.runId) continue;
      const prev = map.get(msg.runId);
      map.set(msg.runId, prev ? `${prev}\n\n${msg.text}` : msg.text);
    }
    return map;
  }, [messages]);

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

  const renderArtifactChips = (arts: readonly Artifact[]) => (
    <MobileMessageAttachments
      artifacts={arts}
      workstationOnline={store.workstationOnline}
      onPreview={onPreviewArtifact}
      onDownload={store.downloadArtifact}
    />
  );

  const renderRunOutputs = (run: Run | undefined, artifacts: readonly Artifact[]) => {
    if (!run) return null;
    const docs = runDocsByRunId?.get(run.id) ?? [];
    const matters = runMattersByRunId?.get(run.id) ?? [];
    if (docs.length === 0 && matters.length === 0 && artifacts.length === 0) return null;

    return (
      <div className="m-chat-run-outputs">
        {docs.length > 0 && (
          <div className="m-inline-doc-list">
            {docs.map((doc) => (
              <MobileInlineDocCard
                key={doc.id}
                doc={doc}
                onOpen={(d) => onOpenDocument?.(d)}
              />
            ))}
          </div>
        )}

        {matters.length > 0 && (
          <div className="m-inline-matter-list">
            {matters.map((matter) => {
              const status = resolveMatterSidebarStatus(matter);
              const brief = mobileCardSummary(matter.bossSummary || "");
              return (
                <button
                  key={matter.task.id}
                  type="button"
                  className="m-inline-entity-card is-matter"
                  onClick={() => onOpenMatter?.(matter.task.id)}
                >
                  <span className="m-task-glyph-col">
                    <MatterStatusGlyph kind={status.iconKind} />
                  </span>
                  <div className="m-cell-body">
                    <div className="m-cell-top">
                      <span className="m-cell-title">{matter.task.title}</span>
                      <span className={`m-pill is-${status.statusTone}`}>{status.statusLabel}</span>
                    </div>
                    {brief && <span className="m-cell-sub">{brief}</span>}
                    {matter.progressTotal > 1 ? (
                      <span className="m-cell-sub">
                        {tr("子任务 {done}/{total}", "Subtasks {done}/{total}", { done: matter.progressDone, total: matter.progressTotal })}
                      </span>
                    ) : !brief ? (
                      <span className="m-cell-sub">{tr("关联任务", "Linked task")}</span>
                    ) : null}
                  </div>
                  <ChevronRightIcon />
                </button>
              );
            })}
          </div>
        )}

        {renderArtifactChips(artifacts)}
      </div>
    );
  };

  return (
    <>
      {historyControl}
      {messages.map((msg, idx) => {
        const msgAttachments = msg.attachments ?? [];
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
        const outputRun = isLastMsgOfRun ? run : undefined;
        const existingAttIds = new Set(msgAttachments.map((a) => a.id));
        const outputArtifacts = outputRun ? dedupeTurnArtifacts((outputRun.artifacts ?? []).filter((a) => !existingAttIds.has(a.id)), {
          replyText: replyTextByRunId.get(outputRun.id) ?? "",
          matterDocs: runDocsByRunId?.get(outputRun.id) ?? [],
        }) : [];
        const isUser = msg.role === "user";
        const attachments = renderArtifactChips(isUser ? msgAttachments : [...msgAttachments, ...outputArtifacts]);
        const runOutputs = renderRunOutputs(outputRun, isUser ? outputArtifacts : []);

        if (isUser) {
          return (
            <Fragment key={msg.id}>
              <MobileUserBubbleRow
                text={msg.text}
                externalOrigin={msg.externalOrigin}
                hasAttachments={msgAttachments.length > 0}
                footer={time && <time>{time}</time>}
                agents={store.agents}
                attachments={attachments}
              />
              {runOutputs}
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
              replyAt={msg.role === "assistant" ? Math.max(msg.createdAt, run?.updatedAt ?? 0) : undefined}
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
                onOpenLink={onOpenLink}
              />
              {attachments}
              {runOutputs}
            </MobileAssistantMessage>
            {showHistoricalRunError && run && run.status === "failed" && (
              <MobileRecoveryCard status="failed" error={run.error} canRetry={false} />
            )}
          </Fragment>
        );
      })}

      {showLatestRecovery && latestRun && (latestRun.status === "failed" || latestRun.status === "interrupted" || latestRun.status === "stopped") && (
        <div data-reply-at={latestRun.status === "stopped" ? undefined : latestRun.updatedAt}>
          <MobileRecoveryCard
            status={latestRun.status}
            error={latestRun.error}
            canRetry={canRetryLatest}
            onRetry={canRetryLatest && onRecoverRun ? () => onRecoverRun(latestRun, latestRunOriginalPrompt) : undefined}
          />
        </div>
      )}

      {activeRuns.map((run) => {
        const activeTool = [...(run.tools ?? [])].reverse().find((tool) => tool.status === "running");
        const phase = formatLiveChatPhaseLabel(run.phase);
        const traceProps = executionTraceForChat(run);
        const hasVisibleTools = Boolean(run.tools?.length || run.thinking?.length);
        return (
          <MobileAssistantMessage
            key={run.id}
            author={(
              <>
                <PartnerAvatar agent={agent} size="xs" dotState="busy" />
                <strong>{target.title}</strong>
              </>
            )}
            fallbackSubtitle={activeTool ? `${phase} · ${activeTool.label || activeTool.name}` : phase}
            time={hasVisibleTools ? phase : undefined}
            trace={traceProps}
          >
            {run.draftText?.trim() ? (
              <MobileMarkdown text={run.draftText} streaming onOpenLink={onOpenLink} />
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
  backLabel,
  onBack,
  home,
  snapshots: sessionSnapshots,
  onOpenMatter,
}: {
  target: MobileChatTarget;
  store: MobileWorkspaceStore;
  active: boolean;
  backLabel?: string;
  onBack?: () => void;
  home?: {
    leading: ReactNode;
    onChoosePartner: () => void;
    snapshots: Map<string, Snapshot>;
  };
  snapshots?: Map<string, Snapshot>;
  onOpenMatter: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const deviceId = target.deviceId;
  const device = store.workstations?.find(item => item.deviceId === deviceId);
  const deviceSummary = deviceId ? store.deviceSummaries?.[deviceId] : undefined;
  const workstationOnline = deviceId ? Boolean(device?.online) : !store.isAllDevicesMode && store.workstationOnline;
  const workstationName = device ? deviceDisplayName(device) : store.workstationName;
  const channels = deviceSummary?.channels ?? store.channels;
  const viewedChannel = channels.find(channel => channel.id === target.channelId);
  const title = target.title || viewedChannel?.title || tr("对话", "Conversation");
  const agentId = target.agentId ?? viewedChannel?.primaryAgentId;
  const scopedLiveRuns = deviceSummary?.liveRuns ?? store.liveRuns;
  const scopedAsyncCommands = deviceSummary?.activeAsyncCommands ?? store.activeAsyncCommands;
  const draftSlot = store.draftSlot("chat", target.channelId, deviceId);
  const downloadArtifact = useCallback((id: string, name?: string) =>
    store.downloadArtifact(id, name, deviceId), [store.downloadArtifact, deviceId]);
  const snapshots = home?.snapshots ?? sessionSnapshots;
  const initialSnapshot = snapshots?.get(draftSlot.key);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(initialSnapshot ?? null);
  const [channelDocs, setChannelDocs] = useState<MatterDocument[]>([]);
  const [activeDoc, setActiveDoc] = useState<MatterDocument | null>(null);
  const [docLoadFailed, setDocLoadFailed] = useState(false);
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);
  const [previewToolImage, setPreviewToolImage] = useState<MobileToolImageTarget | null>(null);
  const [loading, setLoading] = useState(!initialSnapshot);
  const [refreshing, setRefreshing] = useState(false);
  const [optimisticMsgs, setOptimisticMsgs] = useState<ConversationMessage[]>([]);
  const prefillRef = useRef<NonNullable<MatterReplyInteractionState["onPrefillPrompt"]>>(null);
  const docRequest = useRef(0);

  const agent = agentId
    ? deviceSummary?.agents.find(item => item.id === agentId) ?? store.agentsById.get(agentId)
    : undefined;
  const workspaceCard = useContext(MobileCardWorkspace);

  const closeDocument = useCallback(() => {
    docRequest.current += 1;
    setActiveDoc(null);
  }, []);

  const openDocument = useCallback(async (doc: MatterDocument) => {
    const request = ++docRequest.current;
    setActiveDoc(doc);
    setDocLoadFailed(false);
    if (!doc.contentDeferred && doc.content) return;
    try {
      const full = await store.fetchDocument(doc.id, undefined, deviceId);
      if (docRequest.current !== request) return;
      if (full?.id !== doc.id) throw new Error("Document is unavailable");
      setActiveDoc(full);
    } catch {
      if (docRequest.current === request) setDocLoadFailed(true);
    }
  }, [store, deviceId]);

  const handleOpenChatLink = useCallback((href: string) => {
    const link = agentInternalLink(href);
    if (link?.kind === "doc") {
      const matched = channelDocs.find((d) => d.id === link.id);
      if (matched) {
        void openDocument(matched);
        return;
      }
    }
    workspaceCard.onOpenLink(href);
  }, [channelDocs, openDocument, workspaceCard]);

  const workspaceCardValue = useMemo(
    () => ({ ...workspaceCard, onOpenLink: handleOpenChatLink }),
    [workspaceCard, handleOpenChatLink],
  );

  const { fetchChannelSnapshot, fetchChannelDocuments, showToast } = store;
  const mounted = useRef(true);
  const channel = useRef(target.channelId);
  channel.current = target.channelId;
  const readSnapshot = useCallback(async (silent = false) => {
    if (!workstationOnline) {
      setLoading(false);
      return;
    }
    if (!silent) setRefreshing(true);
    try {
      const [next, docs] = await Promise.all([
        fetchChannelSnapshot(target.channelId, undefined, deviceId),
        fetchChannelDocuments(target.channelId, deviceId).catch(() => null),
      ]);
      if (!mounted.current || channel.current !== target.channelId) return;
      if (snapshots) {
        snapshots.delete(draftSlot.key);
        snapshots.set(draftSlot.key, next);
        if (snapshots.size > 12) {
          const oldest = snapshots.keys().next().value;
          if (oldest !== undefined) snapshots.delete(oldest);
        }
      }
      setSnapshot((previous) => refreshSnapshot(previous, next));
      if (docs !== null) setChannelDocs(docs);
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
  }, [fetchChannelSnapshot, fetchChannelDocuments, showToast, target.channelId, tr, snapshots, draftSlot.key, workstationOnline, deviceId]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      docRequest.current += 1;
    };
  }, []);

  useEffect(() => {
    setChannelDocs([]);
    setPreviewArtifact(null);
    setPreviewToolImage(null);
    closeDocument();
  }, [target.channelId, closeDocument]);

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

  const runDocsByRunId = useMemo(() => {
    const map = new Map<string, MatterDocument[]>();
    for (const doc of channelDocs) {
      if (!doc.sourceRunId) continue;
      const list = map.get(doc.sourceRunId) ?? [];
      list.push(doc);
      map.set(doc.sourceRunId, list);
    }
    return map;
  }, [channelDocs]);

  const runMattersByRunId = useMemo(() => {
    const map = new Map<string, MatterSummary[]>();
    for (const matter of store.matters) {
      const srcRunId = matter.task.sourceRunId;
      if (!srcRunId) continue;
      const list = map.get(srcRunId) ?? [];
      list.push(matter);
      map.set(srcRunId, list);
    }
    return map;
  }, [store.matters]);

  const activeRuns = useMemo(
    () => workstationOnline ? (snapshot?.runs ?? []).filter((r) => r.status === "running") : [],
    [workstationOnline, snapshot?.runs],
  );

  const directAsyncCommands = useMemo(
    () => reconcileEffectiveActiveAsyncCommands({
      bundleCommands: scopedAsyncCommands,
      snapshotChannelId: snapshot?.channelId ?? target.channelId,
      snapshotCommands: snapshot?.activeAsyncCommands,
    }).filter((c) => !c.rootTaskId && c.channelId === target.channelId),
    [scopedAsyncCommands, snapshot?.channelId, snapshot?.activeAsyncCommands, target.channelId],
  );

  const directWakeupWatches = useMemo(
    () => (snapshot?.activeWakeupWatches ?? []).filter(
      (w) => w.status === "active" && !w.rootTaskId && w.channelId === target.channelId,
    ),
    [snapshot?.activeWakeupWatches, target.channelId],
  );

  const liveRuns = useMemo(
    () =>
      reconcileEffectiveLiveRuns({
        liveRuns: scopedLiveRuns,
        snapshotChannelId: target.channelId,
        snapshotRuns: snapshot?.runs,
        fallbackAgentId: agentId,
      }),
    [scopedLiveRuns, target.channelId, snapshot?.runs, agentId],
  );

  const activeChatRun = useMemo(
    () => resolveChannelLiveChatRun(target.channelId, liveRuns),
    [target.channelId, liveRuns],
  );

  const isRunning = workstationOnline && (activeRuns.length > 0 || Boolean(activeChatRun));

  const channelApprovals = useMemo(
    () => selectChannelPendingApprovals(
      deviceId ? (store.pendingApprovals as DeviceScopedApproval[]).filter(approval =>
        (approval.requestDeviceId ?? approval.sourceDeviceId ?? store.bridge?.workstation?.deviceId) === deviceId)
        : store.pendingApprovals, target.channelId),
    [store.pendingApprovals, target.channelId, deviceId, store.bridge?.workstation?.deviceId],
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

  const isExternalChat = target.channelId.startsWith("ext:") || Boolean(viewedChannel && isExternalChannel(viewedChannel));
  const latestExternalExcerpt = useMemo(() => {
    if (!isExternalChat) return "";
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const clean = mobileCardSummary(messages[i]?.text ?? "");
      if (clean) return clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
    }
    return "";
  }, [isExternalChat, messages]);
  const handlePromoteExternalChat = useCallback(() => {
    if (!isExternalChat || !workspaceCard.onOpenNewTask) return;
    const header = tr("跟进外部消息「{title}」：", "Follow up on external chat “{title}”: ", { title });
    const text = latestExternalExcerpt ? `${header}\n${latestExternalExcerpt}` : header;
    workspaceCard.onOpenNewTask({
      agentId,
      title,
      text,
    });
  }, [isExternalChat, workspaceCard, tr, title, agentId, latestExternalExcerpt]);
  const activeRunScrollSignature = activeRuns
    .map((r) => `${r.id}:${r.phase ?? ""}:${r.draftText?.length ?? 0}:${r.tools?.length ?? 0}:${r.thinking?.length ?? 0}`)
    .join(",");
  const chatContentVersion = [
    isChatReady ? "ready" : "loading",
    messages.length,
    lastMsg?.id ?? "",
    lastMsg?.text?.length ?? 0,
    channelDocs.length,
    activeRunScrollSignature,
    channelApprovals.map((a) => a.id).join(","),
  ].join(":");
  const chatScroll = useConversationStreamScroll({
    resetKey: `${target.channelId}:${isChatReady ? "ready" : "loading"}`,
    contentVersion: chatContentVersion,
  });

  const streamRef = useRef<HTMLDivElement | null>(null);
  const history = useMobileConversationHistory({
    cursor: workstationOnline && snapshot?.hasEarlier ? snapshot.runs[0]?.id : undefined,
    historyLimited: snapshot?.historyLimited,
    identity: target.channelId,
    active,
    scroll: chatScroll,
    async loadEarlier(cursor, beforePrepend) {
      const page = await fetchChannelSnapshot(target.channelId, cursor, deviceId);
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

  const lastReadAck = useRef<string | undefined>(undefined);
  const setChatStream = useCallback((element: HTMLDivElement | null) => {
    streamRef.current = element;
    history.setStream(element);
  }, [history.setStream]);

  useEffect(() => {
    const replyAt = viewedChannel?.lastReplyAt;
    const stream = streamRef.current;
    if (!active || loading || isRunning || !workstationOnline || !viewedChannel || !stream
      || !replyAt || replyAt <= (viewedChannel.lastViewedAt ?? 0)) return;
    const lastReply = Array.from(stream.querySelectorAll<HTMLElement>("[data-reply-at]"))
      .filter((element) => Number(element.dataset.replyAt) >= replyAt).at(-1);
    const ackKey = `${viewedChannel.id}:${replyAt}`;
    if (!lastReply || lastReadAck.current === ackKey) return;
    let visible = false;
    const markIfVisible = () => {
      if (!visible || lastReadAck.current === ackKey || document.hidden || document.querySelector("dialog[open]")
        || document.documentElement.dataset.mobileSheetOpen === "true") return;
      lastReadAck.current = ackKey;
      void store.markChannelViewed(viewedChannel.id, replyAt, deviceId);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRect.height >= Math.min(40, entry.boundingClientRect.height);
      markIfVisible();
    }, { root: stream, threshold: Math.min(1, 40 / Math.max(1, lastReply.getBoundingClientRect().height)) });
    observer.observe(lastReply);
    document.addEventListener("visibilitychange", markIfVisible);
    const overlays = new MutationObserver(markIfVisible);
    overlays.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["open", "data-mobile-sheet-open"] });
    return () => {
      observer.disconnect();
      overlays.disconnect();
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [active, loading, isRunning, workstationOnline, store.markChannelViewed, viewedChannel, snapshot, deviceId]);

  const handleSend = async (text: string, attachments: MobileUploadedAttachment[]) => {
    if (!workstationOnline) throw new Error(tr("请等「{name}」上线后再发送", "Wait for {name} to come online before sending", { name: workstationName }));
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
        deviceId,
        agentId,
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
    busy: !active || !workstationOnline || isRunning
      || refreshing || optimisticMsgs.length > 0 || channelApprovals.length > 0,
    onSendPrompt: prompt => handleSend(prompt, []),
    onPrefillPrompt: prompt => prefillRef.current?.(prompt),
  };

  const quickPrompts = [
    tr("帮我总结一下当前空间的最近进展", "Summarize recent progress in this space"),
    tr("检查一下有没有待办或风险需要我拍板", "Check if there are any open items or risks for me"),
    tr("起草一份简短的今日进度同步", "Draft a short progress sync for today"),
  ];

  return (
    <section className={home ? "m-pushed-page m-partner-home" : "m-pushed-page"} aria-label={isExternalChat ? tr("外部对话", "External Chat") : tr("伙伴对话", "Partner Chat")}>
      <MobileNavBar
        left={home ? home.leading : (
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{backLabel || (isExternalChat ? tr("外部消息", "External") : tr("任务", "Tasks"))}</span>
          </button>
        )}
        title={home ? (
          <button type="button" className="m-partner-title-switch" aria-label={tr("切换伙伴", "Switch partner")}
            aria-haspopup="dialog" onClick={home.onChoosePartner}>
            <span>{title}</span><ChevronDownIcon />
          </button>
        ) : title}
        subtitle={
          <>
            <span
              className={`m-live-dot${
                isRunning
                  ? " is-busy"
                  : workstationOnline
                    ? ""
                    : " is-off"
              }`}
            />
            <span>
              {isRunning || !workstationOnline ? `${workstationName} · ` : ""}
              {isRunning
                ? formatLiveChatPhaseLabel(activeChatRun?.phase ?? activeRuns[0]?.phase)
                : workstationOnline
                  ? [workstationName, home && store.activeOrg?.name].filter(Boolean).join(" · ")
                  : tr("离线", "Offline")}
            </span>
          </>
        }
        right={
          isExternalChat && workspaceCard.onOpenNewTask ? (
            <button
              type="button"
              className="m-nav-text-btn"
              onClick={handlePromoteExternalChat}
            >
              {tr("转为任务", "To Task")}
            </button>
          ) : undefined
        }
      />

      <div className="m-chat-stream-stage">
        <div
          ref={setChatStream}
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
              isExternalChat ? (
                <div className="m-empty">
                  <div className="m-empty-icon">
                    <ExternalMessagesIcon />
                  </div>
                  <h3>{title}</h3>
                  <p>
                    {tr(
                      "暂无同步记录。外部平台收到新消息后会自动汇总显示在这里。",
                      "No synced messages yet. New messages from this external chat will appear here automatically.",
                    )}
                  </p>
                </div>
              ) : (
                <div className="m-empty">
                  <PartnerAvatar agent={agent} size="lg" />
                  <h3>{title}</h3>
                  <p>
                    {agent?.description
                      || tr(
                        "给「{name}」上的伙伴发送消息或照片。",
                        "Send a message or photo to your partner on {name}.",
                        { name: workstationName },
                      )}
                  </p>
                  <div className="m-quick-prompts">
                    {quickPrompts.map((sample) => (
                      <button
                        key={sample}
                        type="button"
                        className="m-quick-prompt-btn"
                        disabled={!workstationOnline}
                        onClick={() => {
                          void handleSend(sample, []).catch((err) => {
                            store.showToast(err instanceof Error ? err.message : tr("发送失败，请重试", "Failed to send message"), "error");
                          });
                        }}
                      >
                        {sample}
                      </button>
                    ))}
                  </div>
                </div>
              )
            ) : (
              <MobileCardWorkspace.Provider value={workspaceCardValue}>
                <MobileCardInteraction.Provider value={cardInteraction}>
                  <MobilePartnerChatStream
                    target={{ ...target, title, agentId }}
                    agent={agent}
                    store={{ ...store, workstationOnline, downloadArtifact }}
                    messages={messages}
                    runsById={runsById}
                    runDocsByRunId={runDocsByRunId}
                    runMattersByRunId={runMattersByRunId}
                    latestRun={latestRun}
                    latestRunId={latestRunId}
                    activeRuns={activeRuns}
                    channelApprovals={channelApprovals}
                    isRunning={isRunning}
                    hasOptimistic={optimisticMsgs.length > 0}
                    historyControl={history.control}
                    onRecoverRun={handleRecoverRun}
                    onOpenDocument={(doc) => { void openDocument(doc); }}
                    onOpenMatter={onOpenMatter}
                    onOpenLink={handleOpenChatLink}
                    onPreviewArtifact={setPreviewArtifact}
                    onPreviewToolImage={setPreviewToolImage}
                  />
                </MobileCardInteraction.Provider>
              </MobileCardWorkspace.Provider>
            )}
            <MobileApprovalDeck
              approvals={channelApprovals}
              store={store}
              contextTitle={title}
              onOpenMatter={onOpenMatter}
            />
          </div>
        </div>

        {chatScroll.showLatest && (
          <MobileScrollToBottomButton onClick={() => chatScroll.scrollToBottom("smooth")} />
        )}
      </div>

      <MobileComposer
        prefillRef={prefillRef}
        draftSlot={draftSlot}
        placeholder={tr("给 {name} 发消息…", "Message {name}…", { name: title })}
        running={isRunning}
        active={active}
        topAccessory={(directAsyncCommands.length > 0 || directWakeupWatches.length > 0) ? (
          <>
            <MobileAsyncCommandDock
              commands={directAsyncCommands}
              partnerName={agent?.name ?? title}
              workstationOnline={workstationOnline}
              onFetchStatus={store.fetchAsyncCommandStatus}
              onCancelCommand={async (jobId) => {
                try {
                  await store.cancelAsyncCommand(jobId);
                  await loadSnapshot(true);
                } catch (err) {
                  store.showToast(
                    err instanceof Error ? err.message : tr("取消后台命令失败", "Failed to cancel background command"),
                    "error",
                  );
                }
              }}
            />
            <MobileWakeupWatchDock
              watches={directWakeupWatches}
              partnerName={agent?.name ?? title}
              workstationOnline={workstationOnline}
              onCheckWatchNow={async (watchId, triggerId) => {
                try {
                  const res = await store.checkWakeupWatchNow(watchId, triggerId);
                  await loadSnapshot(true);
                  return res;
                } catch (err) {
                  store.showToast(
                    err instanceof Error ? err.message : tr("立即检测失败", "Failed to check watch"),
                    "error",
                  );
                  return null;
                }
              }}
              onTriggerWatchNow={async (watchId) => {
                try {
                  await store.triggerWakeupWatchNow(watchId, deviceId);
                  await loadSnapshot(true);
                } catch (err) {
                  store.showToast(
                    err instanceof Error ? err.message : tr("立即唤醒失败", "Failed to trigger wakeup"),
                    "error",
                  );
                }
              }}
              onCancelWatch={async (watchId, triggerId) => {
                try {
                  await store.cancelWakeupWatch(watchId, triggerId, deviceId);
                  await loadSnapshot(true);
                } catch (err) {
                  store.showToast(
                    err instanceof Error ? err.message : tr("取消监听失败", "Failed to cancel watch"),
                    "error",
                  );
                }
              }}
            />
          </>
        ) : undefined}
        sendDisabled={!workstationOnline}
        hintText={!workstationOnline
          ? tr("「{name}」离线 · {history} · 上线后可发送", "{name} offline · {history} · Send when back online", {
              name: workstationName,
              history: snapshot ? tr("显示缓存记录", "Showing cached history") : tr("历史暂不可读取", "History unavailable"),
            })
          : undefined}
        onSend={handleSend}
        onStop={isRunning ? () => { void store.stopDirectRun(target.channelId, deviceId); } : undefined}
        onUploadFiles={files => store.uploadFiles(files, deviceId)}
        onTranscribeAudio={store.transcribeAudio}
      />

      <MobileDocumentSheet
        doc={activeDoc}
        loadFailed={docLoadFailed}
        workstationOnline={workstationOnline}
        onClose={closeDocument}
        onRetryLoad={(doc) => { void openDocument(doc); }}
        onOpenLink={handleOpenChatLink}
      />

      <MobileArtifactPreviewSheet
        artifact={previewArtifact}
        workstationOnline={workstationOnline}
        deviceId={deviceId}
        onClose={() => setPreviewArtifact(null)}
        onDownload={downloadArtifact}
        onOpenLink={handleOpenChatLink}
      />

      <MobileToolImagePreviewSheet
        target={previewToolImage}
        workstationOnline={workstationOnline}
        deviceId={deviceId}
        onClose={() => setPreviewToolImage(null)}
      />
    </section>
  );
}
