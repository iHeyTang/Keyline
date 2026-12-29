import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { AgentComposer } from "./AgentComposer";
import { emptyAgentDraft, type AgentDraft } from "./agent-draft";

export type ExternalReaderInputMode = "collapsed" | "external_reply" | "local_followup";

export interface ExternalLocalComposerOverrides {
  className?: string;
  statusBanner?: ReactNode;
  onEscape?: () => void;
}

export interface ExternalMessagesReaderBarProps {
  mode: ExternalReaderInputMode;
  onModeChange: (next: ExternalReaderInputMode) => void;
  platformLabel: string;
  chatTitle: string;
  botLabel: string;
  canReplyExternally: boolean;
  isRunning: boolean;
  stopping: boolean;
  onStopRun: () => void;
  onSendExternalReply: (text: string) => Promise<void>;
  renderLocalComposer: (overrides?: ExternalLocalComposerOverrides) => ReactNode;
}

function ExternalReplyGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.2 2.2 7.3 9.1" />
      <path d="M14.2 2.2 9.8 14.1 7.3 9.1 2.3 6.6 14.2 2.2Z" />
    </svg>
  );
}

function LocalFollowupGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.6 4.2A1.7 1.7 0 0 1 4.3 2.5h7.4a1.7 1.7 0 0 1 1.7 1.7v5.2a1.7 1.7 0 0 1-1.7 1.7H6.8l-2.9 2.4V11.1h-.2a1.7 1.7 0 0 1-1.1-1.6V4.2Z" />
    </svg>
  );
}

function ComposerStripCloseGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
    </svg>
  );
}

export function ExternalMessagesReaderBar({
  mode,
  onModeChange,
  platformLabel,
  chatTitle,
  botLabel,
  canReplyExternally,
  isRunning,
  stopping,
  onStopRun,
  onSendExternalReply,
  renderLocalComposer,
}: ExternalMessagesReaderBarProps) {
  const { tr } = useI18n();
  const [replyDraft, setReplyDraft] = useState<AgentDraft>(() => emptyAgentDraft());
  const [sending, setSending] = useState(false);
  const replyTextareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (mode !== "external_reply") return;
    const raf = window.requestAnimationFrame(() => {
      replyTextareaRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [mode]);

  useEffect(() => {
    if (mode === "external_reply" && !canReplyExternally) {
      onModeChange("collapsed");
    }
  }, [canReplyExternally, mode, onModeChange]);

  const handleSend = async (draftToSend: AgentDraft) => {
    const clean = draftToSend.text.trim();
    if (!clean || sending) return;
    setSending(true);
    try {
      await onSendExternalReply(clean);
      setReplyDraft(emptyAgentDraft());
      onModeChange("collapsed");
    } finally {
      setSending(false);
    }
  };

  if (mode === "external_reply" && canReplyExternally) {
    const replyTargetCopy = tr(
      "以机器人「{bot}」身份回复到「{chat}」",
      "Replying as bot “{bot}” to “{chat}”",
      { bot: botLabel, chat: chatTitle },
    );
    const replyStatusBanner = (
      <div className="pp-ext-composer-strip" data-ext-mode="external_reply" role="status">
        <span className="pp-ext-composer-strip-copy" title={replyTargetCopy}>
          <ExternalReplyGlyph size={12.5} />
          <span>{replyTargetCopy}</span>
        </span>
        <div className="pp-ext-composer-strip-actions">
          <button
            type="button"
            className="pp-ext-composer-strip-switch"
            disabled={sending}
            onClick={() => onModeChange("local_followup")}
          >
            {tr("本地追问", "Ask Locally")}
          </button>
          <button
            type="button"
            className="pp-ext-composer-strip-close"
            disabled={sending}
            aria-label={tr("收起回复框", "Collapse reply box")}
            onClick={() => onModeChange("collapsed")}
          >
            <ComposerStripCloseGlyph />
          </button>
        </div>
      </div>
    );

    return (
      <div className="pp-ext-composer-host" data-mode="reply">
        <AgentComposer
          className="pp-ext-composer pp-ext-reply-composer"
          composer={replyTextareaRef}
          draft={replyDraft}
          onDraftChange={setReplyDraft}
          allowAttachments={false}
          showReviewQueue={false}
          showCommandButtons={false}
          label={tr("回复到{platform}", "Reply to {platform}", { platform: platformLabel })}
          placeholder={tr("输入要发送到{platform}的消息…", "Write a reply to send to {platform}…", { platform: platformLabel })}
          pending={sending}
          available={canReplyExternally && !sending}
          showStop={false}
          submitMode="enter"
          submitLabel={sending
            ? tr("发送中…", "Sending…")
            : tr("发送到{platform}", "Send to {platform}", { platform: platformLabel })}
          submitTooltip={tr(
            "回车发送到{platform} · Shift+回车换行 · Esc 收起",
            "Enter to send to {platform} · Shift+Enter for new line · Esc to close",
            { platform: platformLabel },
          )}
          submitKeyShortcuts="Enter"
          statusBanner={replyStatusBanner}
          secondarySubmitAction={(
            <Button
              variant="text"
              size="small"
              disabled={sending}
              onClick={() => onModeChange("collapsed")}
            >
              {tr("取消", "Cancel")}
            </Button>
          )}
          onEscape={() => {
            if (!sending) onModeChange("collapsed");
          }}
          onSubmit={handleSend}
        />
      </div>
    );
  }

  if (mode === "local_followup") {
    const localFollowupCopy = tr(
      "仅本地向 AI 追问这段记录，不会发回{platform}",
      "Local follow-up with AI only — won't post back to {platform}",
      { platform: platformLabel },
    );
    const localStatusBanner = (
      <div className="pp-ext-composer-strip" data-ext-mode="local_followup" role="status">
        <span className="pp-ext-composer-strip-copy" title={localFollowupCopy}>
          <LocalFollowupGlyph size={12.5} />
          <span>{localFollowupCopy}</span>
        </span>
        <div className="pp-ext-composer-strip-actions">
          {canReplyExternally && (
            <button
              type="button"
              className="pp-ext-composer-strip-switch"
              onClick={() => onModeChange("external_reply")}
            >
              {tr("回复到{platform}", "Reply to {platform}", { platform: platformLabel })}
            </button>
          )}
          <button
            type="button"
            className="pp-ext-composer-strip-close"
            aria-label={tr("收起追问框", "Collapse follow-up box")}
            onClick={() => onModeChange("collapsed")}
          >
            <ComposerStripCloseGlyph />
          </button>
        </div>
      </div>
    );

    return (
      <div className="pp-ext-composer-host" data-mode="followup">
        {renderLocalComposer({
          className: "pp-ext-composer pp-ext-followup-composer",
          statusBanner: localStatusBanner,
          onEscape: () => onModeChange("collapsed"),
        })}
      </div>
    );
  }

  const collapsedState = isRunning
    ? "running"
    : (canReplyExternally ? "actions" : "readonly");

  return (
    <div className="pp-ext-reader-bar-wrap" data-mode="collapsed">
      <div
        className="pp-ext-reader-bar"
        data-state={collapsedState}
        role="toolbar"
        aria-label={tr("外部消息快捷操作", "External message actions")}
      >
        {isRunning ? (
          <>
            <span className="pp-ext-reader-running">
              <span className="pp-conv-live-dot" aria-hidden="true" />
              <span className="pp-ext-reader-running-text">{tr("AI 正在本地分析这段记录…", "AI is analyzing this thread locally…")}</span>
            </span>
            <Button
              variant="glass"
              size="small"
              className="pp-ext-reader-stop"
              disabled={stopping}
              onClick={onStopRun}
            >
              {stopping ? tr("正在停止", "Stopping") : tr("停止", "Stop")}
            </Button>
          </>
        ) : (
          <>
            {canReplyExternally && (
              <button
                type="button"
                className="pp-ext-reader-action is-primary"
                onClick={() => onModeChange("external_reply")}
              >
                <ExternalReplyGlyph size={13.5} />
                <span>{tr("回复到{platform}", "Reply to {platform}", { platform: platformLabel })}</span>
              </button>
            )}
            <button
              type="button"
              className="pp-ext-reader-action"
              onClick={() => onModeChange("local_followup")}
            >
              <LocalFollowupGlyph size={13.5} />
              <span>{tr("本地追问", "Ask Locally")}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
