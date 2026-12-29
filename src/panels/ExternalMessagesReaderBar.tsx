import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";

export type ExternalReaderInputMode = "collapsed" | "external_reply" | "local_followup";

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
  renderLocalComposer: () => ReactNode;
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
  const [replyText, setReplyText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const replyTextareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (mode !== "external_reply") {
      setSendError("");
      return;
    }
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

  const handleSend = async () => {
    const clean = replyText.trim();
    if (!clean || sending) return;
    setSending(true);
    setSendError("");
    try {
      await onSendExternalReply(clean);
      setReplyText("");
      onModeChange("collapsed");
    } catch (failure) {
      const message = failure instanceof Error && failure.message
        ? failure.message
        : (typeof failure === "string" && failure.trim()
          ? failure.trim()
          : tr("发送失败，请稍后重试。", "Failed to send message. Please try again."));
      setSendError(message);
    } finally {
      setSending(false);
    }
  };

  const handleReplyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && !sending) {
      event.preventDefault();
      onModeChange("collapsed");
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void handleSend();
    }
  };

  const isMac = typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");
  const sendShortcutLabel = isMac ? "⌘↵" : "Ctrl+Enter";

  if (mode === "external_reply" && canReplyExternally) {
    return (
      <div className="pp-ext-reader-bar-wrap" data-mode="reply">
        <div
          className="pp-ext-reply-box"
          role="region"
          aria-label={tr("回复到{platform}", "Reply to {platform}", { platform: platformLabel })}
        >
          <div className="pp-ext-reply-head">
            <span className="pp-ext-reply-head-copy">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14.2 2.2 7.3 9.1" />
                <path d="M14.2 2.2 9.8 14.1 7.3 9.1 2.3 6.6 14.2 2.2Z" />
              </svg>
              <span>
                {tr(
                  "以机器人「{bot}」身份回复到「{chat}」",
                  "Replying as bot “{bot}” to “{chat}”",
                  { bot: botLabel, chat: chatTitle },
                )}
              </span>
            </span>
            <button
              type="button"
              className="pp-ext-reply-close"
              disabled={sending}
              aria-label={tr("收起回复框", "Collapse reply box")}
              onClick={() => onModeChange("collapsed")}
            >
              ×
            </button>
          </div>
          <textarea
            ref={replyTextareaRef}
            className="pp-ext-reply-textarea"
            rows={3}
            disabled={sending}
            value={replyText}
            placeholder={tr("输入要发送到{platform}的消息…", "Write a reply to send to {platform}…", { platform: platformLabel })}
            onChange={(e) => {
              setReplyText(e.target.value);
              if (sendError) setSendError("");
            }}
            onKeyDown={handleReplyKeyDown}
          />
          {sendError && (
            <div className="pp-ext-reply-error" role="alert">{sendError}</div>
          )}
          <div className="pp-ext-reply-foot">
            <span className="pp-ext-reply-hint">
              {tr("{shortcut} 发送 · Esc 收起", "{shortcut} Send · Esc to close", { shortcut: sendShortcutLabel })}
            </span>
            <div className="pp-ext-reply-actions">
              <Button
                variant="text"
                size="small"
                disabled={sending}
                onClick={() => onModeChange("collapsed")}
              >
                {tr("取消", "Cancel")}
              </Button>
              <Button
                variant="filled"
                size="small"
                disabled={sending || !replyText.trim()}
                onClick={() => { void handleSend(); }}
              >
                {sending
                  ? tr("发送中…", "Sending…")
                  : tr("发送到{platform}", "Send to {platform}", { platform: platformLabel })}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (mode === "local_followup") {
    return (
      <div className="pp-ext-followup-wrap">
        <div className="pp-ext-followup-head">
          <span className="pp-ext-followup-note">
            {tr(
              "仅本地向 AI 追问这段记录，不会发回{platform}",
              "Local follow-up with AI only — won't post back to {platform}",
              { platform: platformLabel },
            )}
          </span>
          <button
            type="button"
            className="pp-ext-followup-collapse"
            onClick={() => onModeChange("collapsed")}
          >
            {tr("收起", "Collapse")}
          </button>
        </div>
        {renderLocalComposer()}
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
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M14.2 2.2 7.3 9.1" />
                  <path d="M14.2 2.2 9.8 14.1 7.3 9.1 2.3 6.6 14.2 2.2Z" />
                </svg>
                <span>{tr("回复到{platform}", "Reply to {platform}", { platform: platformLabel })}</span>
              </button>
            )}
            <button
              type="button"
              className="pp-ext-reader-action"
              onClick={() => onModeChange("local_followup")}
            >
              <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.6 4.2A1.7 1.7 0 0 1 4.3 2.5h7.4a1.7 1.7 0 0 1 1.7 1.7v5.2a1.7 1.7 0 0 1-1.7 1.7H6.8l-2.9 2.4V11.1h-.2a1.7 1.7 0 0 1-1.1-1.6V4.2Z" />
              </svg>
              <span>{tr("本地追问", "Ask Locally")}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
