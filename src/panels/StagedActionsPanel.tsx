import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  MatterSignalOrigin,
  StagedActionBatchResult,
  StagedActionRecord,
  StagedActionType,
} from "../../packages/agent/protocol.ts";
import { tr, useI18n } from "../shared/i18n";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function getActionTypeLabel(actionType: StagedActionType): string {
  switch (actionType) {
    case "workspace_apply": return tr("应用本地改动", "Apply local changes");
    case "git_create_pr": return tr("推送分支并提 PR", "Push branch & open PR");
    case "feishu_bitable_update": return tr("更新飞书表格", "Update Feishu Bitable");
    case "feishu_bitable_create": return tr("新增飞书记录", "Add Feishu record");
    case "feishu_doc_comment": return tr("飞书文档评论", "Comment on Feishu Doc");
    case "connector_reply": return tr("发送外部消息", "Send external message");
    case "github_issue_comment": return tr("GitHub 评论", "GitHub comment");
    case "project_wiki_write": return tr("写入项目 Wiki", "Write project Wiki");
    case "micro_tool_run": return tr("运行小工具", "Run Micro-Tool");
    default: return actionType;
  }
}

function getStatusLabel(status: StagedActionRecord["status"]): string {
  switch (status) {
    case "staged": return tr("待确认", "Pending");
    case "executing": return tr("执行中…", "Running…");
    case "executed": return tr("已执行", "Done");
    case "failed": return tr("执行失败", "Failed");
    case "cancelled": return tr("已取消", "Cancelled");
  }
}

export interface StagedActionsPanelProps {
  matterId?: string;
  standaloneAction?: StagedActionRecord;
  signalOrigin?: MatterSignalOrigin;
  compact?: boolean;
  className?: string;
  refreshSeq?: number;
  onOpenLink?: (url: string) => void;
  onChanged?: () => void;
}

export function shouldRenderStagedActionsCard(input: {
  actionsCount: number;
  hasSignalOrigin: boolean;
  hasFeedback: boolean;
}): boolean {
  return input.actionsCount > 0 || input.hasSignalOrigin || input.hasFeedback;
}

export function StagedActionsPanel({
  matterId,
  standaloneAction,
  signalOrigin,
  compact = false,
  className,
  refreshSeq = 0,
  onOpenLink,
  onChanged,
}: StagedActionsPanelProps) {
  const { tr } = useI18n();
  const targetKey = standaloneAction
    ? `standalone:${standaloneAction.id}`
    : matterId
      ? `matter:${matterId}`
      : "";
  const [actionsState, setActionsState] = useState<{ targetKey: string; items: StagedActionRecord[] }>(() => ({
    targetKey,
    items: standaloneAction ? [standaloneAction] : [],
  }));
  const [running, setRunning] = useState(false);
  const [closeAfter, setCloseAfter] = useState(Boolean(matterId));
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editDrafts, setEditDrafts] = useState<Record<string, string>>({});
  const [feedbackState, setFeedbackState] = useState<{
    targetKey: string;
    value: { tone: "ok" | "err"; text: string };
  } | null>(null);
  const [ignoredOriginTargetKey, setIgnoredOriginTargetKey] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;

  const actions = standaloneAction
    ? (actionsState.targetKey === targetKey && actionsState.items.length > 0 ? actionsState.items : [standaloneAction])
    : (actionsState.targetKey === targetKey ? actionsState.items : []);
  const feedback = feedbackState && feedbackState.targetKey === targetKey ? feedbackState.value : null;
  const ignoredOrigin = ignoredOriginTargetKey === targetKey;

  const setActions = useCallback(
    (updater: StagedActionRecord[] | ((prev: StagedActionRecord[]) => StagedActionRecord[])) => {
      if (targetKeyRef.current !== targetKey) return;
      setActionsState((prev) => {
        const base = prev.targetKey === targetKey ? prev.items : (standaloneAction ? [standaloneAction] : []);
        const nextItems = typeof updater === "function" ? updater(base) : updater;
        return { targetKey, items: nextItems };
      });
    },
    [standaloneAction, targetKey],
  );

  const setFeedback = useCallback(
    (value: { tone: "ok" | "err"; text: string } | null) => {
      if (targetKeyRef.current !== targetKey) return;
      setFeedbackState(value ? { targetKey, value } : null);
    },
    [targetKey],
  );

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (standaloneAction) {
      setActionsState({ targetKey, items: [standaloneAction] });
      return;
    }
    if (!matterId) {
      setActionsState({ targetKey, items: [] });
      return;
    }
    try {
      const list = await workspaceRpc<StagedActionRecord[]>("staged_actions_list", {
        matterId,
        limit: 50,
      });
      if (loadSeqRef.current !== seq || targetKeyRef.current !== targetKey) return;
      setActionsState({ targetKey, items: Array.isArray(list) ? list : [] });
    } catch {
      // Non-fatal
    }
  }, [matterId, standaloneAction, targetKey]);

  useEffect(() => {
    setCloseAfter(Boolean(matterId));
    setExpandedId(null);
    setEditDrafts({});
    setFeedbackState(null);
    setIgnoredOriginTargetKey(null);
  }, [targetKey, matterId]);

  useEffect(() => {
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load, refreshSeq]);

  const activeActions = actions.filter((a) => a.status === "staged" || a.status === "failed");
  const selectedActive = activeActions.filter((a) => a.selected);
  const completedActions = actions.filter((a) => a.status === "executed");

  if (!shouldRenderStagedActionsCard({
    actionsCount: actions.length,
    hasSignalOrigin: Boolean(signalOrigin),
    hasFeedback: Boolean(feedback),
  })) {
    return null;
  }

  const handleToggleSelected = async (act: StagedActionRecord) => {
    if (running) return;
    const next = !act.selected;
    setActions((prev) => prev.map((item) => (item.id === act.id ? { ...item, selected: next } : item)));
    try {
      await workspaceRpc("staged_action_update", { actionId: act.id, selected: next });
    } catch {
      void load();
    }
  };

  const handleSaveParams = async (act: StagedActionRecord) => {
    const raw = editDrafts[act.id];
    if (raw === undefined) return;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setFeedback({ tone: "err", text: tr("参数必须是合法 JSON 对象。", "Parameters must be a valid JSON object.") });
        return;
      }
      const updated = await workspaceRpc<StagedActionRecord>("staged_action_update", {
        actionId: act.id,
        params: parsed,
      });
      setActions((prev) => prev.map((item) => (item.id === act.id ? updated : item)));
      setExpandedId(null);
      setFeedback({
        tone: "ok",
        text: tr("已更新「{title}」执行参数。", "Updated parameters for \"{title}\".", { title: act.title }),
      });
    } catch (err) {
      setFeedback({
        tone: "err",
        text: tr("参数 JSON 解析失败：{error}", "Failed to parse parameter JSON: {error}", {
          error: err instanceof Error ? err.message : String(err),
        }),
      });
    }
  };

  const handleExecuteBatch = async () => {
    if (running) return;
    setRunning(true);
    setFeedback(null);
    try {
      if (standaloneAction) {
        const res = await workspaceRpc<{ ok: boolean; action: StagedActionRecord; error?: string }>(
          "staged_action_execute",
          { actionId: standaloneAction.id },
        );
        setActions([res.action]);
        setFeedback(res.ok
          ? {
            tone: "ok",
            text: tr("已执行「{title}」。", "Executed \"{title}\".", { title: res.action.title }),
          }
          : { tone: "err", text: res.error || tr("执行失败。", "Execution failed.") });
      } else if (matterId) {
        const res = await workspaceRpc<StagedActionBatchResult>("staged_actions_execute_batch", {
          matterId,
          closeMatterOnSuccess: closeAfter,
          closeNote: tr("确认执行收尾动作清单并完结任务", "Confirmed wrap-up actions and closed task"),
        });
        await load();
        if (res.failedCount > 0) {
          setFeedback({
            tone: "err",
            text: tr(
              "已执行 {executed} 项，{failed} 项失败，可针对失败项修改参数后单步重试。",
              "Executed {executed}, {failed} failed. Edit parameters on failed items to retry individually.",
              { executed: res.executedCount, failed: res.failedCount },
            ),
          });
        } else {
          setFeedback({
            tone: "ok",
            text: res.matterClosed
              ? tr(
                "已成功执行 {count} 项收尾动作并自动完结任务。",
                res.executedCount === 1
                  ? "Executed 1 wrap-up action and closed the task."
                  : "Executed {count} wrap-up actions and closed the task.",
                { count: res.executedCount },
              )
              : tr(
                "已成功执行 {count} 项收尾动作。",
                res.executedCount === 1
                  ? "Executed 1 wrap-up action."
                  : "Executed {count} wrap-up actions.",
                { count: res.executedCount },
              ),
          });
        }
      }
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  const handleRetrySingle = async (act: StagedActionRecord) => {
    if (running) return;
    setRunning(true);
    setFeedback(null);
    try {
      const res = await workspaceRpc<{ ok: boolean; action: StagedActionRecord; error?: string }>(
        "staged_action_execute",
        { actionId: act.id },
      );
      setActions((prev) => prev.map((item) => (item.id === act.id ? res.action : item)));
      setFeedback(res.ok
        ? {
          tone: "ok",
          text: tr("已成功执行「{title}」。", "Executed \"{title}\".", { title: act.title }),
        }
        : { tone: "err", text: res.error || tr("重试失败。", "Retry failed.") });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  const handleCancelAll = async () => {
    if (running) return;
    setRunning(true);
    setFeedback(null);
    try {
      if (standaloneAction) {
        await workspaceRpc("staged_action_cancel", { actionId: standaloneAction.id });
      } else if (matterId) {
        await workspaceRpc("staged_action_cancel", { matterId });
      }
      await load();
      setFeedback({ tone: "ok", text: tr("已取消待确认动作。", "Cancelled pending actions.") });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  const handleIgnoreSignalOrigin = async () => {
    if (!signalOrigin || running) return;
    try {
      await workspaceRpc("signal_flow_entity_set_status", {
        sourceId: signalOrigin.sourceId,
        entityKey: signalOrigin.entityKey,
        status: "ignored",
      });
      if (targetKeyRef.current === targetKey) {
        setIgnoredOriginTargetKey(targetKey);
      }
      setFeedback({
        tone: "ok",
        text: tr(
          "已将该外部来源标记为忽略，后续轮询不再重复触发。",
          "Marked this external source as ignored. Future polls will skip it.",
        ),
      });
      onChanged?.();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div
      className={className ? `pp-staged-card ${className}` : "pp-staged-card"}
      data-compact={compact || undefined}
    >
      {signalOrigin && (
        <div className="pp-staged-origin" data-has-actions={actions.length > 0 || undefined}>
          <div className="pp-staged-origin-lead">
            <span className="pp-staged-origin-badge">{tr("触发来源", "Trigger Source")}</span>
            <span className="pp-staged-origin-title">
              {signalOrigin.flowTitle ? `${signalOrigin.flowTitle} · ` : ""}
              {signalOrigin.title || signalOrigin.entityKey}
            </span>
            {signalOrigin.sourceUrl && (
              <button
                type="button"
                className="pp-auto-inline-link"
                onClick={() => onOpenLink ? onOpenLink(signalOrigin.sourceUrl!) : window.open(signalOrigin.sourceUrl, "_blank")}
              >
                {tr("查看原记录 ↗", "View original ↗")}
              </button>
            )}
          </div>
          {!ignoredOrigin ? (
            <button
              type="button"
              className="pp-staged-muted-btn"
              onClick={() => { void handleIgnoreSignalOrigin(); }}
            >
              {tr("忽略该来源（不再触发）", "Ignore source (don't trigger again)")}
            </button>
          ) : (
            <span className="pp-staged-footer-hint">{tr("已标记忽略", "Ignored")}</span>
          )}
        </div>
      )}

      {actions.length > 0 && (
        <>
          <div className="pp-staged-head">
            <div className="pp-staged-head-title">
              {tr("待确认收尾动作清单", "Pending Wrap-up Actions")}
              {activeActions.length > 0 && (
                <span className="pp-staged-head-count" data-tone="pending">
                  {tr("{count} 项待拍板", "{count} Needs Decision", { count: activeActions.length })}
                </span>
              )}
              {activeActions.length === 0 && completedActions.length > 0 && (
                <span className="pp-staged-head-count" data-tone="done">
                  {tr("已全部执行（{count} 项）", "All executed ({count})", { count: completedActions.length })}
                </span>
              )}
            </div>
          </div>

          <div className="pp-staged-list">
            {actions.map((act) => {
              const isEditable = act.status === "staged" || act.status === "failed";
              const isExpanded = expandedId === act.id;
              return (
                <div key={act.id} className="pp-staged-item">
                  <div className="pp-staged-item-row">
                    {isEditable && !standaloneAction && (
                      <input
                        type="checkbox"
                        className="pp-staged-checkbox"
                        checked={act.selected}
                        disabled={running}
                        onChange={() => { void handleToggleSelected(act); }}
                      />
                    )}
                    <div className="pp-staged-item-body">
                      <div className="pp-staged-item-head">
                        <span className="pp-staged-type-tag">
                          {getActionTypeLabel(act.actionType)}
                        </span>
                        <span className="pp-staged-item-title">{act.title}</span>
                        <span className="pp-staged-status-pill" data-status={act.status}>
                          {getStatusLabel(act.status)}
                        </span>
                      </div>
                      {act.summary && (
                        <div className="pp-staged-item-summary">{act.summary}</div>
                      )}
                      {act.error && (
                        <div className="pp-staged-item-error">{tr("错误：{error}", "Error: {error}", { error: act.error })}</div>
                      )}
                      {act.status === "executed" && act.result && typeof act.result.prUrl === "string" && (
                        <div style={{ marginTop: 3 }}>
                          <button
                            type="button"
                            className="pp-auto-inline-link"
                            onClick={() => onOpenLink ? onOpenLink(String(act.result!.prUrl)) : window.open(String(act.result!.prUrl), "_blank")}
                          >
                            {tr("已创建 PR：{url} ↗", "PR created: {url} ↗", { url: String(act.result.prUrl) })}
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="pp-staged-item-actions">
                      {isEditable && (
                        <button
                          type="button"
                          className="pp-staged-muted-btn"
                          onClick={() => {
                            if (isExpanded) {
                              setExpandedId(null);
                            } else {
                              setEditDrafts((prev) => ({
                                ...prev,
                                [act.id]: JSON.stringify(act.params, null, 2),
                              }));
                              setExpandedId(act.id);
                            }
                          }}
                        >
                          {isExpanded ? tr("收起", "Collapse") : tr("编辑参数", "Edit Params")}
                        </button>
                      )}
                      {act.status === "failed" && (
                        <Button
                          variant="glass"
                          size="small"
                          disabled={running}
                          onClick={() => { void handleRetrySingle(act); }}
                        >
                          {tr("重试", "Retry")}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="pp-staged-editor">
                      <textarea
                        className="pp-staged-editor-textarea"
                        value={editDrafts[act.id] ?? JSON.stringify(act.params, null, 2)}
                        onChange={(e) => setEditDrafts((prev) => ({ ...prev, [act.id]: e.target.value }))}
                        rows={6}
                      />
                      <div className="pp-staged-editor-actions">
                        <Button variant="glass" size="small" onClick={() => setExpandedId(null)}>{tr("取消", "Cancel")}</Button>
                        <Button variant="filled" size="small" onClick={() => { void handleSaveParams(act); }}>{tr("保存参数", "Save Params")}</Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {activeActions.length > 0 && (
            <div className="pp-staged-footer">
              {matterId && !standaloneAction ? (
                <label className="pp-staged-close-check">
                  <input
                    type="checkbox"
                    className="pp-staged-checkbox"
                    style={{ marginTop: 0 }}
                    checked={closeAfter}
                    onChange={(e) => setCloseAfter(e.target.checked)}
                  />
                  {tr("全部执行成功后自动完结此任务", "Auto-close this task once all actions succeed")}
                </label>
              ) : (
                <span className="pp-staged-footer-hint">{tr("由本地确定性执行，不消耗模型额度", "Runs deterministically locally — uses no model quota")}</span>
              )}
              <div className="pp-staged-footer-actions">
                <Button variant="glass" size="small" disabled={running} onClick={() => { void handleCancelAll(); }}>
                  {tr("全部取消", "Cancel All")}
                </Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={running || (!standaloneAction && selectedActive.length === 0)}
                  onClick={() => { void handleExecuteBatch(); }}
                >
                  {running
                    ? tr("执行中…", "Running…")
                    : standaloneAction
                      ? tr("批准并执行", "Approve & Run")
                      : tr("批准并执行已选动作 ({count})", "Approve & Run Selected ({count})", { count: selectedActive.length })}
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {feedback && (
        <div className="pp-staged-feedback" data-tone={feedback.tone}>
          {feedback.text}
        </div>
      )}
    </div>
  );
}
