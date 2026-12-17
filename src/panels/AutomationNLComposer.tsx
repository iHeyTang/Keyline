import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { SignalFlowDryRunResult } from "../../packages/agent/protocol.ts";
import { useImeCompositionGuard } from "../shared/useImeGuard";

const INSPIRATION_PILLS: readonly string[] = [
  "盯住飞书多维表格里状态为待排查的记录，自动建任务修复并回写待验证",
  "工作日 9:00 汇总昨日重要动态",
  "下载文件夹有新 PDF 发票时提取金额",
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
  return "解析失败，请稍后重试或点击右上角手动新建。";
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
        ? "定时任务"
        : effective.kind === "signal_flow"
          ? "自动化规则"
          : "文件夹监听";
      showSuccessToast(`已启用${kindText}「${effective.title}」`);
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
      aria-label="一句话生成自动化"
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
          aria-label="说说你想让伙伴自动做什么"
          placeholder="说说你想让伙伴自动做什么，例如：工作日早 9 点汇总昨日进展…"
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
            aria-label="清空描述"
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
        <Tooltip content={drafting ? "生成中…" : "回车发送"} placement="up" renderAnchor={(props) => (
          <Button
            {...props}
            variant="filled"
            iconOnly
            type="button"
            className="pp-nl-auto-send-btn"
            disabled={!prompt.trim() || drafting || applying}
            aria-label={drafting ? "生成中" : "发送"}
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
        <div className="pp-nl-auto-pills" role="group" aria-label="快捷示例">
          {INSPIRATION_PILLS.map((example) => (
            <button
              key={example}
              type="button"
              className="pp-nl-auto-pill"
              onClick={() => { void handleGenerate(example); }}
            >
              {example}
            </button>
          ))}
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
                {draft.kind === "schedule" ? "定时执行" : draft.kind === "signal_flow" ? "事件触发" : "文件夹触发"}
              </span>
              <input
                type="text"
                className="pp-nl-auto-title-input"
                aria-label="自动化名称"
                value={editedTitle}
                disabled={applying}
                onChange={(e) => setEditedTitle(e.target.value)}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
              />
              {draft.usedAi && (
                <span className="pp-nl-auto-source-tag">智能解析</span>
              )}
              {draft.kind === "schedule" && draft.schedule?.workflowMode === "team_pipeline" && (
                <span className="pp-nl-auto-source-tag">多伙伴协同</span>
              )}
            </div>
            <p className="pp-nl-auto-summary">{draft.summary}</p>
          </div>

          <div className="pp-nl-auto-grid">
            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">触发条件</span>
              <span
                className={draft.kind === "watcher" ? "pp-nl-auto-cell-value pp-mono" : "pp-nl-auto-cell-value"}
                title={draft.triggerLabel}
              >
                {draft.triggerLabel}
              </span>
            </div>

            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">负责伙伴</span>
              <span className="pp-nl-auto-cell-value">
                <span>{draft.targetAgentName || "自动指派"}</span>
                {draft.projectName && (
                  <span className="pp-nl-auto-inline-tag">{draft.projectName}</span>
                )}
              </span>
            </div>

            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">执行动作</span>
              <span className="pp-nl-auto-cell-value pp-nl-auto-cell-clamp" title={actionPreview}>
                {draft.playbookTitle ? (
                  <span className="pp-nl-auto-playbook-tag">/{draft.playbookTitle}</span>
                ) : (
                  actionPreview
                )}
              </span>
            </div>

            <div className="pp-nl-auto-cell">
              <span className="pp-nl-auto-cell-label">结果去向</span>
              <div className="pp-nl-auto-dest-row">
                <span className="pp-nl-auto-cell-value">
                  {draft.notifyChannelLabel || "任务列表"}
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
                    仅变化时通知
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
                试跑结果：共读取 <strong>{dryRunResult.totalFetched}</strong> 条 · 命中 <strong>{dryRunResult.matchedCount}</strong> 条 · 将触发 <strong>{dryRunResult.wouldDispatchCount}</strong> 条（未建任务）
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
                          {s.matched && s.resolvedTargetPreview ? s.resolvedTargetPreview : (s.skipReason || "跳过")}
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
                微调详情
              </Button>
              {draft.kind === "signal_flow" && draft.signalFlow && (
                <Button
                  variant="glass"
                  size="small"
                  disabled={applying || dryRunning}
                  onClick={() => { void handleDryRunDraft(); }}
                >
                  {dryRunning ? "试跑中…" : "试跑预览"}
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
                取消
              </Button>
              <Button
                variant="filled"
                size="small"
                disabled={applying || !(editedTitle.trim() || draft.title.trim())}
                onClick={() => { void handleApply(); }}
              >
                {applying ? "启用中…" : "确认启用"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
