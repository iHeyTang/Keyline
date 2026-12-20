import { useEffect, useRef, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import "./styles/partner-creation.css";

export function QuickCreatePartnerModal({
  open,
  onClose,
  onStart,
  onOpenDetailedConfig,
}: {
  open: boolean;
  onClose: () => void;
  onStart: (brief: string, requestId: string) => Promise<unknown>;
  onOpenDetailedConfig: () => void;
}) {
  const { tr } = useI18n();
  const ime = useImeCompositionGuard();
  const [brief, setBrief] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const requestId = useRef("");
  const examples = [
    [tr("日常小助手", "Daily helper"), tr(
      "用 Keyline 自带的 AI，建一位独立处理简单任务的伙伴，帮我起个有趣的名字。",
      "Use Keyline AI for an independent assistant who handles simple tasks. Give them a playful name.",
    )],
    [tr("行业简报", "Industry brief"), tr(
      "每天追踪 AI 行业动态与竞品更新，提炼简报。",
      "Track AI industry news and competitor updates daily and prepare a short brief.",
    )],
    [tr("文案搭档", "Writing partner"), tr(
      "帮我润色文章、周报与对外沟通文案，保留事实和关键数据。",
      "Polish articles, weekly reports and external messages without changing facts or key numbers.",
    )],
  ];

  useEffect(() => {
    if (!open) return;
    requestId.current = "";
    setBrief("");
    setError("");
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  function changeBrief(value: string) {
    if (value.trim() !== brief.trim()) requestId.current = "";
    setBrief(value);
    setError("");
  }

  async function submit() {
    const text = brief.trim();
    if (!text || sending) return;
    setSending(true);
    setError("");
    try {
      requestId.current ||= crypto.randomUUID();
      await onStart(text, requestId.current);
      onClose();
    } catch (failure) {
      setError((typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "")
        || tr("未能创建任务，请重试。", "Could not start the task. Please try again."));
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal
      open={open}
      title={tr("新建伙伴", "New partner")}
      className="pc-start"
      onCancel={() => { if (!sending) onClose(); }}
      actions={(
        <>
          <Button
            variant="text"
            className="pc-manual"
            disabled={sending}
            onClick={() => {
              onClose();
              onOpenDetailedConfig();
            }}
          >
            {tr("手动配置", "Manual setup")}
          </Button>
          <Button variant="text" disabled={sending} onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button variant="filled" className="pc-submit" disabled={sending || !brief.trim()} onClick={() => void submit()}>
            {sending ? tr("正在创建任务…", "Starting task…") : tr("发送并建任务", "Start task")}
          </Button>
        </>
      )}
    >
      <label className="pc-start-field">
        {tr("想让新伙伴帮你做什么？", "What should your new partner do?")}
        <textarea
          ref={input}
          className="keyline-input"
          value={brief}
          disabled={sending}
          rows={3}
          maxLength={2000}
          placeholder={tr("可以指定执行引擎、工作目录、名字或回复偏好…", "You can specify a runtime, folder, name or style…")}
          onChange={(event) => changeBrief(event.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={ime.onBlur}
          onKeyDown={(event) => {
            if (ime.shouldIgnoreKeyDown(event)) return;
            if (event.key === "Enter" && !event.altKey && !event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) void submit();
            }
          }}
        />
      </label>
      <div className="pc-examples" role="group" aria-label={tr("示例", "Examples")}>
        {examples.map(([label, text]) => (
          <Button
            key={label}
            variant="glass"
            disabled={sending}
            onClick={() => { changeBrief(text); input.current?.focus(); }}
          >
            {label}
          </Button>
        ))}
      </div>
      <p className="pc-note">{tr(
        "发送后可在任务里查看进度、修改名片。确认创建后才会保存伙伴。",
        "Track progress and edit the draft in Tasks. Your partner is saved only after you confirm.",
      )}</p>
      {error && <p className="pc-error" role="alert">{error}</p>}
    </Modal>
  );
}
