import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { SignalFlowDryRunResult } from "../../packages/agent/protocol.ts";
import { useI18n, tr } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";

const INSPIRATION_PILLS: readonly { zh: string; en: string }[] = [
  {
    zh: "盯住飞书多维表格里状态为待排查的记录，自动建任务修复并回写待验证",
    en: "Watch Feishu Bitable records marked To Investigate, auto-create a Task to fix them, and update status to Pending Verification",
  },
  {
    zh: "工作日 9:00 汇总昨日重要动态",
    en: "Summarize yesterday's key updates every weekday at 9:00",
  },
  {
    zh: "下载文件夹有新 PDF 发票时提取金额",
    en: "Extract invoice amounts whenever a new PDF arrives in Downloads",
  },
];

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorMessageText(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (
    err
    && typeof err === "object"
    && "message" in err
    && typeof (err as { message?: unknown }).message === "string"
    && (err as { message: string }).message.trim()
  ) {
    return (err as { message: string }).message.trim();
  }
  return tr("解析失败，请稍后重试或点击右上角手动新建。", "Failed to parse. Please try again or create manually from the top right.");
}

export interface AutomationNLComposerProps {
  activeProjectId?: string;
  channelId?: string;
  hideInspirationPills?: boolean;
  externalPromptRequest?: { id: number; prompt: string } | null;
  onAutomationApplied: (result: { kind: "schedule" | "watcher" | "signal_flow"; title: string }) => Promise<void> | void;
  onFineTuneAutomationDraft: (draft: AutomationDraft) => void;
}

export function AutomationNLComposer({
  activeProjectId,
  channelId,
  hideInspirationPills = false,
  externalPromptRequest,
  onAutomationApplied,
  onFineTuneAutomationDraft,
}: AutomationNLComposerProps) {
  const { tr: t, isEn } = useI18n();
  const [prompt, setPrompt] = useState("");
  const [draft, setDraft] = useState<AutomationDraft | null>(null);
  const [editedTitle, setEditedTitle] = useState("");
  const [onlyOnChange, setOnlyOnChange] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<SignalFlowDryRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successToast, setSuccessToast] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastExternalRequestIdRef = useRef<number | null>(null);
  const ime = useImeCompositionGuard();

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const showSuccessToast = (message: string) => {
    setSuccessToast(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setSuccessToast(null);
      toastTimerRef.current = null;
    }, 3600);
  };

  const buildEffectiveDraft = (): AutomationDraft | null => {
    if (!draft) return null;
    const finalTitle = editedTitle.trim() || draft.title;
    if (draft.kind === "schedule" && draft.schedule) {
      return {
        ...draft,
        title: finalTitle,
        schedule: {
          ...draft.schedule,
          onlyNotifyOnChange: onlyOnChange,
        },
      };
    }
    return {
      ...draft,
      title: finalTitle,
    };
  };

  const handleGenerate = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? prompt).trim();
    if (!text || drafting || applying) return;
    if (overridePrompt !== undefined) setPrompt(overridePrompt);
    setDrafting(true);
    setError(null);
    setDryRunResult(null);
    setSuccessToast(null);
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
      const result = await workspaceRpc<AutomationDraft>("automation_draft_from_text", {
        prompt: text,
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
        timeZone,
      });
      setDraft(result);
      setEditedTitle(result.title);
      setOnlyOnChange(Boolean(result.schedule?.onlyNotifyOnChange));
    } catch (failure) {
      setError(errorMessageText(failure));
    } finally {
      setDrafting(false);
    }
  };

  useEffect(() => {
    if (!externalPromptRequest || !externalPromptRequest.prompt.trim()) return;
    if (lastExternalRequestIdRef.current === externalPromptRequest.id) return;
    lastExternalRequestIdRef.current = externalPromptRequest.id;
    void handleGenerate(externalPromptRequest.prompt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalPromptRequest]);

  const handleApply = async () => {
    const effective = buildEffectiveDraft();
    if (!effective || applying) return;
    setApplying(true);
    setError(null);
    try {
      await workspaceRpc("automation_apply_draft", {
        draft: effective,
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
        ...(channelId ? { channelId } : {}),
      });
      setDraft(null);
      setEditedTitle("");
      setPrompt("");
      const kindText = effective.kind === "schedule"
        ? t("定时任务", "scheduled task")
        : effective.kind === "signal_flow"
          ? t("自动化规则", "automation rule")
          : t("文件夹监听", "folder watcher");
      showSuccessToast(t("已启用{kind}「{title}」", 'Enabled {kind} "{title}"', { kind: kindText, title: effective.title }));
      setDryRunResult(null);
      await Promise.resolve(onAutomationApplied({ kind: effective.kind, title: effective.title }));
    } catch (failure) {
      setError(errorMessageText(failure));
    } finally {
      setApplying(false);
    }
  };

  const handleFineTune = () => {
    const effective = buildEffectiveDraft();
    if (!effective || applying) return;
    setDraft(null);
    setError(null);
    onFineTuneAutomationDraft(effective);
  };

  const handleCancelDraft = () => {
    if (applying) return;
    setDraft(null);
    setError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleDryRunDraft = async () => {
    const effective = buildEffectiveDraft();
    if (!effective || effective.kind !== "signal_flow" || !effective.signalFlow || dryRunning) return;
    setDryRunning(true);
    setError(null);
    setDryRunResult(null);
    try {
      const res = await workspaceRpc<SignalFlowDryRunResult>("signal_flow_dry_run", {
        flow: { ...effective.signalFlow, title: effective.title },
        limit: 4,
      });
      setDryRunResult(res);
      if (!res.ok && res.error) setError(res.error);
    } catch (failure) {
      setError(errorMessageText(failure));
    } finally {
      setDryRunning(false);
    }
  };

  const showInspirationPills = !hideInspirationPills && !prompt.trim() && !draft && !drafting;
  const actionPreview = draft
    ? (draft.playbookTitle
      ? `/${draft.playbookTitle}`
      : draft.kind === "schedule"
        ? (draft.schedule?.text || draft.title)
        : draft.kind === "signal_flow"
          ? draft.summary
          : (draft.watcher?.promptTemplate || draft.title))
    : "";

  return (
    <section
      className="pp-nl-auto-card"
      data-has-draft={draft ? "true" : undefined}
      aria-label={t("一句话生成自动化", "Create automation in one sentence")}
    >
      <div className="pp-nl-auto-bar">
        <span className="pp-nl-auto-glyph" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8.8 1.8 3.6 9h4.1l-.5 5.2L12.4 7H8.3l.5-5.2Z" />
          </svg>
        </span>
        <input
          ref={inputRef}
          type="text"
          className="pp-nl-auto-input"
          value={prompt}
          disabled={drafting || applying}
          aria-label={t("说说你想让伙伴自动做什么", "Describe what you want your Partner to automate")}
          placeholder={t("说说你想让伙伴自动做什么，例如：工作日早 9 点汇总昨日进展…", "Describe what you want a Partner to automate, e.g. Summarize yesterday's progress every weekday at 9 AM…")}
          onChange={(e) => {
            setPrompt(e.target.value);
            if (error) setError(null);
          }}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={ime.onBlur}
          onKeyDown={(e) => {
            if (ime.shouldIgnoreKeyDown(e)) return;
            if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              void handleGenerate();
            } else if (e.key === "Escape" && draft) {
              e.preventDefault();
              handleCancelDraft();
            }
          }}
        />
        {prompt.trim() && !drafting && !applying && (
          <button
            type="button"
            className="pp-nl-auto-clear"
            aria-label={t("清空描述", "Clear prompt")}
            onClick={() => {
              setPrompt("");
              setDraft(null);
              setError(null);
              requestAnimationFrame(() => inputRef.current?.focus());
            }}
          >
            ×
          </button>
        )}
        <Tooltip content={drafting ? t("生成中…", "Generating…") : t("回车发送", "Press Enter to send")} placement="up" renderAnchor={(props) => (
          <Button
            {...props}
            variant="filled"
            iconOnly
            type="button"
            className="pp-nl-auto-send-btn"
            disabled={!prompt.trim() || drafting || applying}
            aria-label={drafting ? t("生成中", "Generating") : t("发送", "Send")}
            aria-keyshortcuts="Enter"
            onClick={() => { void handleGenerate(); }}
          >
            {drafting ? (
              <span className="pp-nl-auto-spinner" aria-hidden="true" />
            ) : (
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M8 12.5v-9m-3.5 3.5L8 3.5 11.5 7" />
              </svg>
            )}
          </Button>
        )} />
      </div>

      {showInspirationPills && (
        <div className="pp-nl-auto-pills" role="group" aria-label={t("快捷示例", "Quick examples")}>
          {INSPIRATION_PILLS.map((pill) => {
            const example = t(pill.zh, pill.en);
            return (
              <button
                key={pill.zh}
                type="button"
                className="pp-nl-auto-pill"
                onClick={() => { void handleGenerate(example); }}
              >
                {example}
              </button>
            );
          })}
        </div>
      )}

      {error && (
        <div className="pp-nl-auto-error" role="alert">
          {error}
        </div>
      )}

      {successToast && (
        <div className="pp-nl-auto-toast" role="status" aria-live="polite">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.2 8.4 6.4 11.6 12.8 4.8" />
          </svg>
          <span>{successToast}</span>
        </div>
      )}

      {draft && (
        <div className="pp-nl-auto-preview">
          <div className="pp-nl-auto-preview-head">
            <div className="pp-nl-auto-preview-title-row">
              <span className="pp-nl-auto-kind-badge" data-kind={draft.kind}>
                {draft.kind === "schedule" ? t("定时执行", "Scheduled") : draft.kind === "signal_flow" ? t("事件触发", "Event Trigger") : t("文件夹触发", "Folder Watch")}
              </span>
              <input
                type="text"
                className="pp-nl-auto-title-input"
                aria-label={t("自动化名称", "Automation name")}
                value={editedTitle}
                disabled={applying}
                onChange={(e) => setEditedTitle(e.target.value)}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
              />
              {draft.usedAi && (
                <span className="pp-nl-auto-source-tag">{t("智能解析", "AI Parsed")}</span>
              )}
              {draft.kind === "schedule" && draft.schedule?.workflowMode === "team_pipeline" && (
                <span className="pp-nl-auto-source-tag">{t("多伙伴协同", "Multi-Partner")}</span>
              )}
            </div>
            <p className="pp-nl-auto-summary">{draft.summary}</p>
          </div>

          <div className="pp-nl-auto-grid">
            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">{t("触发条件", "Trigger")}</span>
              <span
                className={draft.kind === "watcher" ? "pp-nl-auto-cell-value pp-mono" : "pp-nl-auto-cell-value"}
                title={draft.triggerLabel}
              >
                {draft.triggerLabel}
              </span>
            </div>

            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">{t("负责伙伴", "Partner")}</span>
              <span className="pp-nl-auto-cell-value">
                <span>{draft.targetAgentName || t("自动指派", "Auto-assign")}</span>
                {draft.projectName && (
                  <span className="pp-nl-auto-inline-tag">{draft.projectName}</span>
                )}
              </span>
            </div>

            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">{t("执行动作", "Action")}</span>
              <span className="pp-nl-auto-cell-value pp-nl-auto-cell-clamp" title={actionPreview}>
                {draft.playbookTitle ? (
                  <span className="pp-nl-auto-playbook-tag">/{draft.playbookTitle}</span>
                ) : (
                  actionPreview
                )}
              </span>
            </div>

            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">{t("结果去向", "Destination")}</span>
              <div className="pp-nl-auto-dest-row">
                <span className="pp-nl-auto-cell-value">
                  {draft.notifyChannelLabel || t("任务列表", "Task List")}
                </span>
                {draft.kind === "schedule" && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={onlyOnChange}
                    className="pp-nl-auto-toggle-pill"
                    data-active={onlyOnChange ? "true" : undefined}
                    disabled={applying}
                    onClick={() => setOnlyOnChange((v) => !v)}
                  >
                    <span className="pp-nl-auto-toggle-dot" aria-hidden="true" />
                    {t("仅变化时通知", "Notify only on changes")}
                  </button>
                )}
              </div>
            </div>
          </div>

          {draft.warnings && draft.warnings.length > 0 && (
            <div className="pp-nl-auto-warnings" role="note">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 2.2 14.2 13H1.8L8 2.2Z" />
                <path d="M8 6.3v3.2" />
                <circle cx="8" cy="11.3" r="0.6" fill="currentColor" stroke="none" />
              </svg>
              <div className="pp-nl-auto-warning-list">
                {draft.warnings.map((w) => (
                  <span key={w}>{w}</span>
                ))}
              </div>
            </div>
          )}

          {dryRunResult && (
            <div className="pp-auto-dryrun-box">
              <div className="pp-auto-dryrun-summary">
                {isEn ? (
                  <>
                    Dry run: fetched <strong>{dryRunResult.totalFetched}</strong> · matched <strong>{dryRunResult.matchedCount}</strong> · would trigger <strong>{dryRunResult.wouldDispatchCount}</strong> (no tasks created)
                  </>
                ) : (
                  <>
                    试跑结果：共读取 <strong>{dryRunResult.totalFetched}</strong> 条 · 命中 <strong>{dryRunResult.matchedCount}</strong> 条 · 将触发 <strong>{dryRunResult.wouldDispatchCount}</strong> 条（未建任务）
                  </>
                )}
              </div>
              {dryRunResult.samples.length > 0 && (
                <div className="pp-auto-dryrun-samples">
                  {dryRunResult.samples.map((s, idx) => (
                    <div key={idx} className="pp-auto-dryrun-item">
                      <div className="pp-auto-dryrun-item-head">
                        <span className="pp-auto-dryrun-item-title">{s.signal.title || s.signal.entityKey}</span>
                        <span
                          className="pp-auto-dryrun-item-status"
                          data-matched={(s.matched && (s.dedupAction === "new" || s.dedupAction === "update_linked")) || undefined}
                        >
                          {s.matched && s.resolvedTargetPreview ? s.resolvedTargetPreview : (s.skipReason || t("跳过", "Skipped"))}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="pp-nl-auto-footer">
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Button
                variant="glass"
                size="small"
                disabled={applying}
                onClick={handleFineTune}
              >
                {t("微调详情", "Fine-tune Details")}
              </Button>
              {draft.kind === "signal_flow" && draft.signalFlow && (
                <Button
                  variant="glass"
                  size="small"
                  disabled={applying || dryRunning}
                  onClick={() => { void handleDryRunDraft(); }}
                >
                  {dryRunning ? t("试跑中…", "Dry running…") : t("试跑预览", "Dry Run")}
                </Button>
              )}
            </div>
            <div className="pp-nl-auto-footer-right">
              <Button
                variant="text"
                size="small"
                disabled={applying}
                onClick={handleCancelDraft}
              >
                {t("取消", "Cancel")}
              </Button>
              <Button
                variant="filled"
                size="small"
                disabled={applying || !(editedTitle.trim() || draft.title.trim())}
                onClick={() => { void handleApply(); }}
              >
                {applying ? t("启用中…", "Enabling…") : t("确认启用", "Enable")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
