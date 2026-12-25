import { partnerCreationReply } from "../../packages/agent/partner-creation-reply";
import { stripProactiveHints } from "../../packages/agent/text-sanitize.ts";
import { memo, useMemo, useState, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  MatterDocument,
  MatterSummary,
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
import { browserReferenceName, copyableBrowserText, splitBrowserReferences } from "../shared/composer-syntax";
import { formatShortcutKey } from "../shared/platform-copy";
import { formatBrowserReference, type BrowserReference } from "../../packages/agent/browser/references";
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
  InlinePlanSidebarButton,
} from "./DocumentSidebar";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import { SelectableMessageFrame } from "./ConversationShareSelectBar";
import { DeepRetryButton, TurnDetailsButton } from "./TurnDetailsButton";
import { formatRunInlineRoutingBadge } from "../shared/turn-details-presentation";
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
  canDeepRetry?: boolean;
  onDeepRetryRun?: (run: Run) => Promise<void> | void;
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
  canDeepRetry = false,
  onDeepRetryRun,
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
  const [editDraft, setEditDraft] = useState("");
  const [editRefs, setEditRefs] = useState<BrowserReference[]>([]);
  const editText = [editDraft.trim(), editRefs.map(formatBrowserReference).join("\n")].filter(Boolean).join("\n\n");
  const [resendingEdit, setResendingEdit] = useState(false);
  const [expandedSystemNoticeIds, setExpandedSystemNoticeIds] = useState<Record<string, boolean>>({});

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
    () => <strong className="pp-assistant-name">{runAgentName}</strong>,
    [runAgentName],
  );

  const runDurationLabel = formatRunElapsedDuration(run, tr);
  const inlineRoutingBadge = useMemo(
    () => formatRunInlineRoutingBadge({
      routing: run.routing,
      runtimeProviderId: run.runtimeProviderId,
      runtimeModel: run.runtimeModel,
      usage: run.usage,
      provider: runProvider,
    }),
    [run.routing, run.runtimeProviderId, run.runtimeModel, run.usage, runProvider],
  );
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
                return (
                  <div className="pp-user-inline-edit">
                    {editRefs.length > 0 && (
                      <div className="agent-composer-chips">
                        {editRefs.map((ref) => (
                          <span key={ref.id} className="agent-composer-chip" data-kind="browser" title={ref.host}>
                            <span className="agent-composer-chip-label">@{browserReferenceName(ref)}</span>
                            <button type="button" className="agent-composer-chip-remove" disabled={resendingEdit}
                              aria-label={tr("移除引用 {label}", "Remove reference {label}", { label: ref.label })}
                              onClick={() => setEditRefs((refs) => refs.filter((r) => r.id !== ref.id))}>×</button>
                          </span>
                        ))}
                      </div>
                    )}
                    <textarea
                      className="pp-user-inline-edit-textarea"
                      value={editDraft}
                      autoFocus
                      disabled={resendingEdit}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !resendingEdit) {
                          e.preventDefault();
                          setEditingMsgId(null);
                        } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && editText && onEditResend) {
                          e.preventDefault();
                          setResendingEdit(true);
                          void Promise.resolve(onEditResend(run, editText))
                            .then(() => setEditingMsgId(null))
                            .finally(() => setResendingEdit(false));
                        }
                      }}
                    />
                    <div className="pp-user-inline-edit-foot">
                      <span className="pp-user-inline-edit-hint">
                        {subsequentTurnCount > 0
                          ? tr(
                              "重发将移除本条及之后 {count} 轮对话，避免旧上下文干扰",
                              subsequentTurnCount === 1
                                ? "Resending removes this message and the next {count} turn to avoid stale context"
                                : "Resending removes this message and the next {count} turns to avoid stale context",
                              { count: subsequentTurnCount },
                            )
                          : tr(
                              "重发将替换本轮回复并重新生成（{shortcut} 发送）",
                              "Resending replaces this reply and regenerates ({shortcut} to send)",
                              { shortcut: formatShortcutKey("Enter") },
                            )}
                      </span>
                      <div style={{ display: "inline-flex", gap: 6 }}>
                        <Button
                          variant="text"
                          size="small"
                          disabled={resendingEdit}
                          onClick={() => setEditingMsgId(null)}
                        >
                          {tr("取消", "Cancel")}
                        </Button>
                        <Button
                          variant="filled"
                          size="small"
                          disabled={resendingEdit || !editText}
                          onClick={() => {
                            if (!onEditResend || !editText) return;
                            setResendingEdit(true);
                            void Promise.resolve(onEditResend(run, editText))
                              .then(() => setEditingMsgId(null))
                              .finally(() => setResendingEdit(false));
                          }}
                        >
                          {resendingEdit ? tr("发送中…", "Sending…") : tr("重新发送", "Resend")}
                        </Button>
                      </div>
                    </div>
                  </div>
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
                            setEditDraft(edit.body);
                            setEditRefs(edit.refs);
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
                      {run.status !== "running" && replyIdx === visibleReplies.length - 1 && (
                        <>
                          {isLatestRun && onDeepRetryRun && canDeepRetry && (
                            <DeepRetryButton
                              run={run}
                              provider={runProvider}
                              onDeepRetry={() => onDeepRetryRun(run)}
                            />
                          )}
                          <TurnDetailsButton
                            run={run}
                            provider={runProvider}
                            agent={runAgent}
                          />
                        </>
                      )}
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
                    {run.status !== "running" && replyIdx === visibleReplies.length - 1 && inlineRoutingBadge && (
                      <span className="pp-msg-duration" title={run.routing?.reasonLabel}>{`· ${inlineRoutingBadge}`}</span>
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

          {/* Inline Paperclip-style Plan Pill & DOC Attachment Cards */}
          {runDocs.length > 0 && (
            <div className="pp-inline-doc-stack">
              {runDocs.map((doc) => (
                doc.kind === "plan" ? (
                  <InlinePlanSidebarButton
                    key={doc.id}
                    doc={doc}
                    active={activeDocId === doc.id}
                    onOpen={onOpenDocumentInSidebar}
                  />
                ) : (
                  <InlineDocAttachmentCard
                    key={doc.id}
                    doc={doc}
                    active={activeDocId === doc.id}
                    onOpen={onOpenDocumentInSidebar}
                  />
                )
              ))}
            </div>
          )}

          {/* Inline Top-Level Matter Status Cards Spawned by Secretary Triage */}
          {runMatters.map((matter) => {
            if (matter.task.partnerCreation && visibleReplies.some(({ text }) =>
              text.includes(partnerCreationReply(matter.task.id, matter.task.partnerCreation?.replyRunId)))) return null;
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
                          : matter.matterPhase === "planning" || matter.matterPhase === "triaged"
                            ? "thinking"
                            : matter.matterPhase === "finalizing"
                              ? "responding"
                              : matter.matterPhase === "running" || matter.matterPhase === "recovering"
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
                        "牵头负责人：{owner} · +{count} 位协助",
                        "Lead: {owner} · +{count} supporting",
                        { owner: owner?.name ?? tr("伙伴", "Partner"), count: matter.collaboratorIds.length },
                      )
                    : tr(
                        "牵头负责人：{owner}",
                        "Lead: {owner}",
                        { owner: owner?.name ?? tr("伙伴", "Partner") },
                      )}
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
              <div className="pp-assistant-actions">
                <TurnDetailsButton
                  run={run}
                  provider={runProvider}
                  agent={runAgent}
                />
              </div>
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
