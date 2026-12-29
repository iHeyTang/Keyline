import { partnerCreationReply } from "../../packages/agent/partner-creation-reply";
import { stripProactiveHints } from "../../packages/agent/text-sanitize.ts";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  BackgroundTask,
  MatterDocument,
  MatterSummary,
  PartnerCreationState,
  QuickAction,
  Run,
  RuntimeProviderRecord,
  Snapshot,
} from "../../packages/agent/protocol.ts";
import type { ExternalChannelLink } from "../../packages/agent/connectors/types.ts";
import {
  formatExternalChannelBadge,
  resolveExternalMessageDisplay,
} from "../shared/external-message-origin";
import {
  BUILTIN_SLASH_COMMANDS,
  type ComposerSkillItem,
} from "../../packages/agent/composer-commands.ts";
import { formatRunElapsedDuration } from "../../packages/agent/execution-trace.ts";
import {
  AgentArtifactList,
  type AgentArtifactFile,
} from "./AgentArtifactPreview";
import type { ToolImageTarget } from "./agent-image";
import { UserMessageAttachments, stripLegacyAttachmentDisplayText } from "./UserMessageAttachments";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentRunError } from "./AgentRunError";
import { RuntimeRecoveryCard } from "./RuntimeRecoveryCard";
import { MATTER_PHASE_META, type CliLogEntry } from "./PaperclipViews";
import { PartnerAvatar } from "./PartnerAvatar";
import { TurnAvatarWithEngine } from "./TurnRuntimeBadge";
import { copyableBrowserText, splitBrowserReferences } from "../shared/composer-syntax";
import { formatBrowserReference, isBrowserReference } from "../../packages/agent/browser/references";
import { AgentComposer } from "./AgentComposer";
import { emptyAgentDraft, type AgentDraft } from "./agent-draft";
import { UserMessageText } from "./UserMessageText";
import {
  StreamCard,
  StreamCardBody,
  StreamCardHeader,
  StreamCardPill,
} from "../shared/StreamCard";
import {
  formatRelativeDay,
  InlineDocAttachmentCard,
} from "./DocumentSidebar";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import { SelectableMessageFrame } from "./ConversationShareSelectBar";
import { dedupeTurnArtifacts } from "../shared/matter-artifacts";
import { parseChatSystemNotice, type ChatSystemNotice } from "../shared/chat-system-notice";
import { useI18n } from "../shared/i18n";
import { clockFormatter, ExternalOriginGlyph } from "./workspace-window-helpers";

export interface ExternalSendRequestPayload {
  messageId: string;
  channelId: string;
  platformLabel: string;
  chatTitle: string;
  botLabel: string;
  text: string;
}

export interface ChatTurnRowProps {
  run: Run;
  runMessages: Snapshot["messages"];
  runAgent?: AgentProfile;
  runProvider?: RuntimeProviderRecord;
  runMatters: readonly MatterSummary[];
  runDocs: readonly MatterDocument[];
  logs?: CliLogEntry[];
  agents?: AgentProfile[];
  agentsById: Map<string, AgentProfile>;
  playbooks: QuickAction[];
  skills: ComposerSkillItem[];
  copiedMsgId: string | null;
  activeDocId: string | null;
  activeSidebarArtifactId: string | null;
  activeSidebarTaskId: string | null;
  currentExternalLink?: ExternalChannelLink;
  currentExternalHeaderBadge: ReturnType<typeof formatExternalChannelBadge> | null;
  canManualSendToExternal: boolean;
  currentExternalBotLabel: string;
  sentExternalMsgIds: Record<string, boolean>;
  guidanceMessageIds?: ReadonlySet<string>;
  isHistorical: boolean;
  isLatestRun?: boolean;
  canRecoverRun?: boolean;
  onRecoverRun?: (run: Run, originalUserText: string) => Promise<void> | void;
  canEditResend?: boolean;
  subsequentTurnCount?: number;
  onEditResend?: (run: Run, nextText: string) => Promise<void> | void;
  onOpenAgentById: (agentId: string) => void;
  onOpenLink: (url: string) => void;
  onCopyMessage: (msgId: string, text: string) => void;
  onLoadLogs: (runId: string) => void;
  onPreviewArtifact: (artifact: AgentArtifactFile) => void;
  onPreviewToolImage: (target: ToolImageTarget) => void;
  onOpenDocumentInSidebar: (doc: MatterDocument) => void;
  onOpenMatterInSidebar: (rootTaskId: string) => void;
  onRequestExternalSend: (payload: ExternalSendRequestPayload) => void;
  renderAssistantExtraActions?: (ctx: {
    run: Run;
    message: Snapshot["messages"][number];
    text: string;
    isLatestReply: boolean;
  }) => ReactNode;
  shareSelect?: {
    active: boolean;
    selectedIds: ReadonlySet<string>;
    onToggle: (messageId: string) => void;
  };
}

export const ChatTurnRow = memo(function ChatTurnRow({
  run,
  runMessages,
  runAgent,
  runProvider,
  runMatters,
  runDocs,
  logs,
  agents,
  agentsById,
  playbooks,
  skills,
  copiedMsgId,
  activeDocId,
  activeSidebarArtifactId,
  activeSidebarTaskId,
  currentExternalLink,
  currentExternalHeaderBadge,
  canManualSendToExternal,
  currentExternalBotLabel,
  sentExternalMsgIds,
  guidanceMessageIds,
  isHistorical,
  isLatestRun = true,
  canRecoverRun = false,
  onRecoverRun,
  canEditResend = false,
  subsequentTurnCount = 0,
  onEditResend,
  onOpenAgentById,
  onOpenLink,
  onCopyMessage,
  onLoadLogs,
  onPreviewArtifact,
  onPreviewToolImage,
  onOpenDocumentInSidebar,
  onOpenMatterInSidebar,
  onRequestExternalSend,
  renderAssistantExtraActions,
  shareSelect,
}: ChatTurnRowProps) {
  const { tr } = useI18n();
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editComposerDraft, setEditComposerDraft] = useState<AgentDraft>(() => emptyAgentDraft());
  const [resendingEdit, setResendingEdit] = useState(false);
  const editComposerRef = useRef<HTMLTextAreaElement>(null);
  const [expandedSystemNoticeIds, setExpandedSystemNoticeIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!editingMsgId) return;
    const raf = window.requestAnimationFrame(() => {
      const el = editComposerRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [editingMsgId]);

  const handleEditResendSubmit = async (draftToSend: AgentDraft) => {
    if (!onEditResend || resendingEdit) return;
    const browserRefs = (draftToSend.contextRefs ?? []).filter(isBrowserReference);
    const nextText = [
      draftToSend.text.trim(),
      browserRefs.map(formatBrowserReference).join("\n"),
    ].filter(Boolean).join("\n\n");
    if (!nextText) return;
    setResendingEdit(true);
    try {
      await onEditResend(run, nextText);
      setEditingMsgId(null);
    } finally {
      setResendingEdit(false);
    }
  };

  const { prompts, visibleReplies, combinedReplyText } = useMemo(() => {
    const nextPrompts: Snapshot["messages"] = [];
    const nextVisibleReplies: Snapshot["messages"] = [];
    for (let i = 0; i < runMessages.length; i += 1) {
      const m = runMessages[i]!;
      if (m.role === "user") {
        nextPrompts.push(m);
      } else if (m.role === "assistant") {
        // The same visible body feeds the transcript, copy action and external-send preview.
        const text = stripProactiveHints(m.text, run.status === "running");
        if (text.trim() || m.attachments?.length) nextVisibleReplies.push(text === m.text ? m : { ...m, text });
      }
    }
    const combined = logs && logs.length > 0
      ? nextVisibleReplies.map((m) => m.text).filter(Boolean).join("\n\n")
      : undefined;
    return {
      prompts: nextPrompts,
      visibleReplies: nextVisibleReplies,
      combinedReplyText: combined,
    };
  }, [runMessages, logs, run.status]);

  const visibleArtifacts = useMemo(
    () => dedupeTurnArtifacts(run.artifacts, {
      replyText: combinedReplyText ?? visibleReplies.map((m) => m.text).filter(Boolean).join("\n\n"),
    }),
    [run.artifacts, combinedReplyText, visibleReplies],
  );

  const runAgentName = runAgent?.name ?? tr("伙伴", "Partner");
  const headerLeading = useMemo(
    () => (
      <TurnAvatarWithEngine
        agent={runAgent}
        size="sm"
        animated={run.status === "running"}
        scene={run.status === "running" ? "thinking" : "idle"}
        fallbackLabel="AI"
        run={run}
        provider={runProvider}
        modelId={run.runtimeModel}
        reasoningEffort={run.reasoningEffort}
        canReanswer={false}
      />
    ),
    [runAgent, run, runProvider],
  );

  const runDurationLabel = formatRunElapsedDuration(run, tr);
  const hasAssistantTurn = run.status === "running"
    || visibleReplies.length > 0
    || (run.thinking?.length ?? 0) > 0
    || (run.traceCount ?? 0) > 0
    || run.tools.length > 0
    || runMatters.length > 0
    || runDocs.length > 0
    || run.status === "failed"
    || run.status === "stopped"
    || run.status === "interrupted"
    || run.artifacts.length > 0
    || Boolean(run.runtimeKind && run.runtimeKind !== "builtin_api")
    || (run.cliLogCount ?? 0) > 0;

  const promptNotices = useMemo(() => {
    const map = new Map<string, ChatSystemNotice>();
    for (const msg of prompts) {
      const notice = parseChatSystemNotice(msg);
      if (notice) map.set(msg.id, notice);
    }
    return map;
  }, [prompts]);
  const hasHumanPrompts = prompts.some((msg) => !promptNotices.has(msg.id));

  return (
    <div
      className="agent-turn pp-paperclip-turn"
      data-nav-turn={hasHumanPrompts ? run.id : undefined}
      data-historical={isHistorical ? "true" : undefined}
    >
      {prompts.map((msg) => {
        const systemNotice = promptNotices.get(msg.id);
        if (systemNotice) {
          const isOpen = Boolean(expandedSystemNoticeIds[msg.id]);
          return (
            <div
              key={msg.id}
              data-message-id={msg.id}
              className="pp-thread-system-event"
              data-tone={systemNotice.tone}
              data-expanded={isOpen || undefined}
              role="status"
            >
              <div className="pp-thread-system-bar">
                <span className="pp-thread-system-rule" aria-hidden="true" />
                <button
                  type="button"
                  className="pp-thread-system-trigger"
                  aria-expanded={isOpen}
                  onClick={() => setExpandedSystemNoticeIds((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))}
                >
                  <span className="pp-thread-system-icon" data-tone={systemNotice.tone} aria-hidden="true">
                    {systemNotice.icon === "alert" ? (
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M8 2.4 14 13.2H2L8 2.4Z" />
                        <path d="M8 6.4v3" />
                        <circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none" />
                      </svg>
                    ) : (
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="8" cy="8" r="5.6" />
                        <path d="M8 4.8v3.4l2.2 1.3" />
                      </svg>
                    )}
                  </span>
                  <span className="pp-thread-system-label">{systemNotice.label}</span>
                  <time className="pp-thread-system-time">{formatRelativeDay(msg.createdAt)}</time>
                  <span className="pp-trace-chev" data-open={isOpen || undefined} aria-hidden="true">›</span>
                </button>
                <span className="pp-thread-system-rule" aria-hidden="true" />
              </div>
              {isOpen && (
                <div className="pp-thread-system-detail" role="region" aria-label={tr("通知详情", "Notice details")} tabIndex={0}>
                  {systemNotice.detail}
                </div>
              )}
            </div>
          );
        }
        const display = resolveExternalMessageDisplay(msg, currentExternalLink);
        const originBadge = display.badge;
        const cleanBody = display.bodyText;
        const article = (
          <article
            key={msg.id}
            data-message-id={msg.id}
            className="pp-user-msg-wrap"
            aria-label={originBadge ? `${originBadge.scopeLabel}${originBadge.senderLabel ? ` · ${originBadge.senderLabel}` : ""}` : tr("你", "You")}
          >
            {originBadge && (
              <div className="pp-user-origin-row" title={originBadge.tooltip}>
                <span
                  className="pp-origin-pill"
                  data-platform={originBadge.platformKey}
                  data-scope={originBadge.scopeKind}
                >
                  <ExternalOriginGlyph scopeKind={originBadge.scopeKind} />
                  <span>{originBadge.scopeLabel}</span>
                  {originBadge.chatName && (
                    <>
                      <span className="pp-origin-sep" aria-hidden="true">·</span>
                      <span className="pp-origin-chat">{originBadge.chatName}</span>
                    </>
                  )}
                </span>
                {originBadge.senderLabel && (
                  <span className="pp-origin-sender">{originBadge.senderLabel}</span>
                )}
              </div>
            )}
            {originBadge?.handoffSummary && (
              <div className="pp-origin-handoff">
                {tr("交接摘要：{summary}", "Handoff summary: {summary}", { summary: originBadge.handoffSummary })}
              </div>
            )}
            {Boolean(msg.attachments?.length) && (
              <UserMessageAttachments
                attachments={msg.attachments}
                onOpenPreview={onPreviewArtifact}
              />
            )}
            {(() => {
              const displayBody = stripLegacyAttachmentDisplayText(
                cleanBody,
                Boolean(msg.attachments?.length),
              );
              if (editingMsgId === msg.id) {
                const editHintCopy = subsequentTurnCount > 0
                  ? tr(
                      "重发将移除本条及之后 {count} 轮对话，避免旧上下文干扰",
                      subsequentTurnCount === 1
                        ? "Resending removes this message and the next {count} turn to avoid stale context"
                        : "Resending removes this message and the next {count} turns to avoid stale context",
                      { count: subsequentTurnCount },
                    )
                  : tr(
                      "重发将替换本轮回复并重新生成",
                      "Resending replaces this reply and regenerates",
                    );
                const inlineEditBanner = (
                  <div
                    className="pp-ext-composer-strip pp-inline-edit-strip"
                    data-tone={subsequentTurnCount > 0 ? "warn" : "neutral"}
                    role="status"
                  >
                    <span className="pp-ext-composer-strip-copy" title={editHintCopy}>
                      <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M11.2 2.4a1.6 1.6 0 0 1 2.3 2.3L5.6 12.6 2.5 13.5l.9-3.1 7.8-8Z" />
                      </svg>
                      <span>{editHintCopy}</span>
                    </span>
                    <div className="pp-ext-composer-strip-actions">
                      <button
                        type="button"
                        className="pp-ext-composer-strip-close"
                        disabled={resendingEdit}
                        aria-label={tr("取消编辑", "Cancel editing")}
                        onClick={() => setEditingMsgId(null)}
                      >
                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
                          <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
                        </svg>
                      </button>
                    </div>
                  </div>
                );
                return (
                  <AgentComposer
                    className="pp-inline-edit-composer"
                    composer={editComposerRef}
                    draft={editComposerDraft}
                    onDraftChange={setEditComposerDraft}
                    allowAttachments={false}
                    showReviewQueue={false}
                    showCommandButtons={false}
                    label={tr("编辑消息", "Edit message")}
                    placeholder={tr("修改消息内容…", "Edit your message…")}
                    pending={resendingEdit}
                    available={Boolean(canEditResend && onEditResend) && !resendingEdit}
                    showStop={false}
                    submitMode="enter"
                    submitLabel={resendingEdit ? tr("发送中…", "Sending…") : tr("重新发送", "Resend")}
                    submitTooltip={tr(
                      "回车重新发送 · Shift+回车换行 · Esc 取消",
                      "Enter to resend · Shift+Enter for new line · Esc to cancel",
                    )}
                    submitKeyShortcuts="Enter"
                    statusBanner={inlineEditBanner}
                    secondarySubmitAction={(
                      <Button
                        variant="text"
                        size="small"
                        disabled={resendingEdit}
                        onClick={() => setEditingMsgId(null)}
                      >
                        {tr("取消", "Cancel")}
                      </Button>
                    )}
                    onEscape={() => {
                      if (!resendingEdit) setEditingMsgId(null);
                    }}
                    onSubmit={handleEditResendSubmit}
                  />
                );
              }
              if (!displayBody.trim() && msg.attachments?.length) return null;
              return (
                <div className="pp-chat-user-bubble">
                  {displayBody && (
                    <UserMessageText
                      text={displayBody}
                      agents={agents}
                      commands={BUILTIN_SLASH_COMMANDS}
                      playbooks={playbooks}
                      skills={skills}
                      onOpenAgent={onOpenAgentById}
                      onOpenLink={onOpenLink}
                    />
                  )}
                </div>
              );
            })()}
            <div className="pp-user-foot">
              {cleanBody.trim() && editingMsgId !== msg.id && (
                <div className="pp-user-actions">
                  {canEditResend && onEditResend && !originBadge && (
                    <Tooltip
                      content={tr("编辑并重发", "Edit & resend")}
                      placement="up"
                      renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-msg-action-btn pp-msg-icon-btn"
                          aria-label={tr("编辑并重发", "Edit & resend")}
                          onClick={() => {
                            const body = stripLegacyAttachmentDisplayText(
                              cleanBody,
                              Boolean(msg.attachments?.length),
                            );
                            const edit = splitBrowserReferences(body || cleanBody);
                            setEditComposerDraft({
                              requestId: crypto.randomUUID(),
                              text: edit.body,
                              attachments: [],
                              contextRefs: edit.refs,
                            });
                            setEditingMsgId(msg.id);
                          }}
                        >
                          <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M11.2 2.4a1.6 1.6 0 0 1 2.3 2.3L5.6 12.6 2.5 13.5l.9-3.1 7.8-8Z" />
                          </svg>
                        </button>
                      )}
                    />
                  )}
                  <Tooltip
                    content={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                    placement="up"
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-msg-action-btn pp-msg-icon-btn"
                        data-copied={copiedMsgId === msg.id || undefined}
                        aria-label={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                        onClick={() => { void onCopyMessage(msg.id, copyableBrowserText(cleanBody)); }}
                      >
                        <CopyActionIcon copied={copiedMsgId === msg.id} />
                      </button>
                    )}
                  />
                </div>
              )}
              <time className="pp-msg-rel-time">{formatRelativeDay(msg.createdAt)}</time>
            </div>
          </article>
        );
        return (
          <SelectableMessageFrame
            key={msg.id}
            active={Boolean(shareSelect?.active)}
            selected={Boolean(shareSelect?.selectedIds.has(msg.id))}
            onToggle={() => shareSelect?.onToggle(msg.id)}
          >
            {article}
          </SelectableMessageFrame>
        );
      })}

      {hasAssistantTurn && (
        <div className="agent-reply pp-assistant-turn" aria-label={runAgentName}>
          <RunExecutionTrace
            run={run}
            provider={runProvider}
            cliLogs={logs}
            finalReplyText={combinedReplyText}
            hasVisibleReply={visibleReplies.length > 0}
            onLoadLogs={onLoadLogs}
            onOpenLink={onOpenLink}
            onPreviewArtifact={onPreviewArtifact}
            onPreviewToolImage={onPreviewToolImage}
            headerLeading={headerLeading}
          />

          {visibleReplies.map((msg, replyIdx) => {
            const isGuidanceMsg = Boolean(guidanceMessageIds?.has(msg.id));
            const isMessageIncomplete = run.status === "running"
              && !isGuidanceMsg
              && replyIdx === visibleReplies.length - 1;
            const showMessageFoot = run.status !== "running" || isGuidanceMsg || replyIdx < visibleReplies.length - 1;
            const replyArticle = (
              <article
                key={msg.id}
                data-message-id={msg.id}
                className="pp-assistant-msg"
                aria-label={runAgentName}
              >
                <div className="pp-assistant-body">
                  <AgentMarkdown
                    text={msg.text}
                    incomplete={isMessageIncomplete}
                    superseded={!isLatestRun || replyIdx < visibleReplies.length - 1}
                    onOpenLink={onOpenLink}
                  />
                  {replyIdx === visibleReplies.length - 1
                    && (run.status === "stopped" || (run.status === "interrupted" && !canRecoverRun)) && (
                    <p className="pp-assistant-terminal-note" role="status">
                      {run.error?.trim() || (run.status === "stopped" ? tr("已停止", "Stopped") : tr("运行已中断", "Run interrupted"))}
                    </p>
                  )}
                </div>
                {showMessageFoot && (
                  <div className="pp-assistant-foot">
                    <div className="pp-assistant-actions">
                      <Tooltip
                        content={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                        placement="up"
                        renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-msg-icon-btn"
                            data-copied={copiedMsgId === msg.id || undefined}
                            aria-label={copiedMsgId === msg.id ? tr("已复制", "Copied") : tr("复制", "Copy")}
                            onClick={() => { void onCopyMessage(msg.id, msg.text); }}
                          >
                            <CopyActionIcon copied={copiedMsgId === msg.id} />
                          </button>
                        )}
                      />
                      {run.status !== "running" && renderAssistantExtraActions?.({
                        run,
                        message: msg,
                        text: msg.text,
                        isLatestReply: replyIdx === visibleReplies.length - 1,
                      })}
                      {run.status !== "running" && canManualSendToExternal && currentExternalLink && currentExternalHeaderBadge && msg.text.trim().length > 0 && (
                        <Tooltip
                          content={tr("预览并确认以机器人身份发送到{platform}", "Preview and confirm sending as bot to {platform}", { platform: currentExternalHeaderBadge.platformLabel })}
                          placement="up"
                          delay="slow"
                        renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-msg-action-btn pp-msg-ext-send-btn"
                            data-copied={sentExternalMsgIds[msg.id] || undefined}
                            onClick={() => {
                              onRequestExternalSend({
                                messageId: msg.id,
                                channelId: currentExternalLink.channelId,
                                platformLabel: currentExternalHeaderBadge.platformLabel,
                                chatTitle: currentExternalHeaderBadge.cleanTitle,
                                botLabel: currentExternalBotLabel || runAgent?.name || tr("机器人", "Bot"),
                                text: msg.text,
                              });
                            }}
                          >
                            {sentExternalMsgIds[msg.id] ? (
                              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M3.2 8.4 6.4 11.6 12.8 4.8" />
                              </svg>
                            ) : (
                              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M14.2 2.2 7.3 9.1" />
                                <path d="M14.2 2.2 9.8 14.1 7.3 9.1 2.3 6.6 14.2 2.2Z" />
                              </svg>
                            )}
                            <span>
                              {sentExternalMsgIds[msg.id]
                                ? tr("已发到{platform}", "Sent to {platform}", { platform: currentExternalHeaderBadge.platformLabel })
                                : tr("发到{platform}", "Send to {platform}", { platform: currentExternalHeaderBadge.platformLabel })}
                            </span>
                          </button>
                        )}
                      />
                    )}
                  </div>
                  <div className="pp-msg-meta">
                    <time className="pp-msg-rel-time">{formatRelativeDay(msg.createdAt)}</time>
                    {run.status !== "running" && replyIdx === visibleReplies.length - 1 && runDurationLabel && (
                      <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: runDurationLabel })}</span>
                    )}
                  </div>
                </div>
              )}
              </article>
            );
            return (
              <SelectableMessageFrame
                key={msg.id}
                active={Boolean(shareSelect?.active)}
                selected={Boolean(shareSelect?.selectedIds.has(msg.id))}
                onToggle={() => shareSelect?.onToggle(msg.id)}
              >
                {replyArticle}
              </SelectableMessageFrame>
            );
          })}

          {/* Inline Versioned DOC Attachment Cards */}
          {runDocs.length > 0 && (
            <div className="pp-inline-doc-stack">
              {runDocs.map((doc) => (
                <InlineDocAttachmentCard
                  key={doc.id}
                  doc={doc}
                  active={activeDocId === doc.id}
                  onOpen={onOpenDocumentInSidebar}
                />
              ))}
            </div>
          )}

          {/* Inline Top-Level Matter Status Cards Spawned by Secretary Triage */}
          {runMatters.map((matter) => {
            const legacyPartnerCreation = (matter.task as BackgroundTask & { partnerCreation?: PartnerCreationState }).partnerCreation;
            if (legacyPartnerCreation && visibleReplies.some(({ text }) =>
              text.includes(partnerCreationReply(matter.task.id, legacyPartnerCreation.replyRunId)))) return null;
            const owner = agentsById.get(matter.ownerAgentId);
            const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
            return (
              <StreamCard
                key={matter.task.id}
                as="button"
                category="entity"
                tone={
                  matter.matterPhase === "needs_boss"
                    ? "attention"
                    : matter.matterPhase === "completed"
                      ? "success"
                      : "progress"
                }
                size="wide"
                interactive
                active={activeSidebarTaskId === matter.task.id}
                className="pp-inline-matter-stream-card"
                onClick={() => onOpenMatterInSidebar(matter.task.id)}
              >
                <StreamCardHeader
                  leading={(
                    <PartnerAvatar
                      agent={owner}
                      size="sm"
                      animated={
                        matter.matterPhase === "running"
                        || matter.matterPhase === "planning"
                        || matter.matterPhase === "recovering"
                        || matter.matterPhase === "finalizing"
                        || matter.matterPhase === "needs_boss"
                      }
                      scene={
                        matter.matterPhase === "needs_boss"
                          ? "waiting"
                          : matter.matterPhase === "finalizing"
                            ? "responding"
                            : matter.matterPhase === "running"
                              || matter.matterPhase === "planning"
                              || matter.matterPhase === "triaged"
                              || matter.matterPhase === "recovering"
                              ? "tooling"
                              : matter.matterPhase === "interrupted" || matter.matterPhase === "cancelled"
                                ? "interrupted"
                                : "idle"
                      }
                      fallbackLabel="AI"
                    />
                  )}
                  title={matter.task.title}
                  titleAttr={matter.task.title}
                  subtitle={matter.collaboratorIds.length > 0
                    ? tr(
                        "{owner} · +{count} 位协助",
                        "{owner} · +{count} supporting",
                        { owner: owner?.name ?? tr("伙伴", "Partner"), count: matter.collaboratorIds.length },
                      )
                    : (owner?.name ?? tr("伙伴", "Partner"))}
                  trailing={(
                    <StreamCardPill tone={phaseMeta.tone}>
                      <span className="pp-dot" data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone} />
                      <span>{phaseMeta.label}</span>
                    </StreamCardPill>
                  )}
                />
                {matter.bossSummary && (
                  <StreamCardBody>
                    <p>{matter.bossSummary}</p>
                  </StreamCardBody>
                )}
                <div className="pp-matter-progress-line">
                  {matter.progressTotal > 1 && (
                    <span className="pp-mono">
                      {tr("子任务 {done}/{total}", "Subtasks {done}/{total}", {
                        done: matter.progressDone,
                        total: matter.progressTotal,
                      })}
                    </span>
                  )}
                  <span className="kl-sc-nav-hint">{tr("查看任务 →", "Open task →")}</span>
                </div>
              </StreamCard>
            );
          })}

          {visibleArtifacts.length > 0 && (
            <AgentArtifactList
              artifacts={visibleArtifacts}
              isActive={(id) => activeSidebarArtifactId === id}
              onOpenPreview={onPreviewArtifact}
            />
          )}

          {canRecoverRun && onRecoverRun && (run.status === "interrupted" || run.status === "failed") ? (
            <RuntimeRecoveryCard
              status={run.status}
              error={run.error}
              currentProviderId={run.runtimeProviderId ?? runProvider?.id}
              onContinue={() => onRecoverRun(
                run,
                prompts
                  .filter((p) => !promptNotices.has(p.id))
                  .map((p) => p.text.trim())
                  .filter(Boolean)
                  .join("\n"),
              )}
            />
          ) : (
            <>
              {run.status === "failed" && (
                <div className="agent-run-outcome"><AgentRunError error={run.error} /></div>
              )}
              {(run.status === "stopped" || run.status === "interrupted")
                && visibleReplies.length === 0 && (
                <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                  {run.error?.trim() || (run.status === "stopped" ? tr("已停止", "Stopped") : tr("运行已中断", "Run interrupted"))}
                </div>
              )}
            </>
          )}
          {visibleReplies.length === 0 && run.status !== "running" && (
            <div className="pp-assistant-foot">
              <div className="pp-msg-meta">
                <time className="pp-msg-rel-time">
                  {formatRelativeDay(run.updatedAt || run.createdAt)}
                </time>
                {runDurationLabel && (
                  <span className="pp-msg-duration">{tr("· 耗时 {duration}", "· Took {duration}", { duration: runDurationLabel })}</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {run.restartAfter !== undefined && (
        <div className="agent-restart-divider" role="separator">
          <span>{tr("重新开始", "Restarted")} · <time>{clockFormatter.format(run.restartAfter)}</time></span>
        </div>
      )}
    </div>
  );
});
