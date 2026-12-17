import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  MatterSignalOrigin,
  StagedActionBatchResult,
  StagedActionRecord,
  StagedActionType,
} from "../../packages/agent/protocol.ts";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

const ACTION_TYPE_LABELS: Record<StagedActionType, string> = {
  workspace_apply: "应用本地改动",
  git_create_pr: "推送分支并提 PR",
  feishu_bitable_update: "更新飞书表格",
  feishu_bitable_create: "新增飞书记录",
  feishu_doc_comment: "飞书文档评论",
  connector_reply: "发送外部消息",
  github_issue_comment: "GitHub 评论",
  project_wiki_write: "写入项目 Wiki",
  micro_tool_run: "运行小工具",
};

const STATUS_LABEL: Record<StagedActionRecord["status"], string> = {
  staged: "待确认",
  executing: "执行中…",
  executed: "已执行",
  failed: "执行失败",
  cancelled: "已取消",
};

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
        setFeedback({ tone: "err", text: "参数必须是合法 JSON 对象。" });
        return;
      }
      const updated = await workspaceRpc<StagedActionRecord>("staged_action_update", {
        actionId: act.id,
        params: parsed,
      });
      setActions((prev) => prev.map((item) => (item.id === act.id ? updated : item)));
      setExpandedId(null);
      setFeedback({ tone: "ok", text: `已更新「${act.title}」执行参数。` });
    } catch (err) {
      setFeedback({ tone: "err", text: `参数 JSON 解析失败：${err instanceof Error ? err.message : String(err)}` });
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
          ? { tone: "ok", text: `已执行「${res.action.title}」。` }
          : { tone: "err", text: res.error || "执行失败。" });
      } else if (matterId) {
        const res = await workspaceRpc<StagedActionBatchResult>("staged_actions_execute_batch", {
          matterId,
          closeMatterOnSuccess: closeAfter,
          closeNote: "确认执行收尾动作清单并完结任务",
        });
        await load();
        if (res.failedCount > 0) {
          setFeedback({
            tone: "err",
            text: `已执行 ${res.executedCount} 项，${res.failedCount} 项失败，可针对失败项修改参数后单步重试。`,
          });
        } else {
          setFeedback({
            tone: "ok",
            text: res.matterClosed
              ? `已成功执行 ${res.executedCount} 项收尾动作并自动完结任务。`
              : `已成功执行 ${res.executedCount} 项收尾动作。`,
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
        ? { tone: "ok", text: `已成功执行「${act.title}」。` }
        : { tone: "err", text: res.error || "重试失败。" });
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
      setFeedback({ tone: "ok", text: "已取消待确认动作。" });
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
      setFeedback({ tone: "ok", text: "已将该外部来源标记为忽略，后续轮询不再重复触发。" });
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
            <span className="pp-staged-origin-badge">触发来源</span>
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
                查看原记录 ↗
              </button>
            )}
          </div>
          {!ignoredOrigin ? (
            <button
              type="button"
              className="pp-staged-muted-btn"
              onClick={() => { void handleIgnoreSignalOrigin(); }}
            >
              忽略该来源（不再触发）
            </button>
          ) : (
            <span className="pp-staged-footer-hint">已标记忽略</span>
          )}
        </div>
      )}

      {actions.length > 0 && (
        <>
          <div className="pp-staged-head">
            <div className="pp-staged-head-title">
              待确认收尾动作清单
              {activeActions.length > 0 && (
                <span className="pp-staged-head-count" data-tone="pending">
                  {activeActions.length} 项待拍板
                </span>
              )}
              {activeActions.length === 0 && completedActions.length > 0 && (
                <span className="pp-staged-head-count" data-tone="done">
                  已全部执行（{completedActions.length} 项）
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
                          {ACTION_TYPE_LABELS[act.actionType] ?? act.actionType}
                        </span>
                        <span className="pp-staged-item-title">{act.title}</span>
                        <span className="pp-staged-status-pill" data-status={act.status}>
                          {STATUS_LABEL[act.status]}
                        </span>
                      </div>
                      {act.summary && (
                        <div className="pp-staged-item-summary">{act.summary}</div>
                      )}
                      {act.error && (
                        <div className="pp-staged-item-error">错误：{act.error}</div>
                      )}
                      {act.status === "executed" && act.result && typeof act.result.prUrl === "string" && (
                        <div style={{ marginTop: 3 }}>
                          <button
                            type="button"
                            className="pp-auto-inline-link"
                            onClick={() => onOpenLink ? onOpenLink(String(act.result!.prUrl)) : window.open(String(act.result!.prUrl), "_blank")}
                          >
                            已创建 PR：{String(act.result.prUrl)} ↗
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
                          {isExpanded ? "收起" : "编辑参数"}
                        </button>
                      )}
                      {act.status === "failed" && (
                        <Button
                          variant="glass"
                          size="small"
                          disabled={running}
                          onClick={() => { void handleRetrySingle(act); }}
                        >
                          重试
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
                        <Button variant="glass" size="small" onClick={() => setExpandedId(null)}>取消</Button>
                        <Button variant="filled" size="small" onClick={() => { void handleSaveParams(act); }}>保存参数</Button>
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
                  全部执行成功后自动完结此任务
                </label>
              ) : (
                <span className="pp-staged-footer-hint">由本地确定性执行，不消耗模型额度</span>
              )}
              <div className="pp-staged-footer-actions">
                <Button variant="glass" size="small" disabled={running} onClick={() => { void handleCancelAll(); }}>
                  全部取消
                </Button>
                <Button
                  variant="filled"
                  size="small"
                  disabled={running || (!standaloneAction && selectedActive.length === 0)}
                  onClick={() => { void handleExecuteBatch(); }}
                >
                  {running
                    ? "执行中…"
                    : standaloneAction
                      ? "批准并执行"
                      : `批准并执行已选动作 (${selectedActive.length})`}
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
