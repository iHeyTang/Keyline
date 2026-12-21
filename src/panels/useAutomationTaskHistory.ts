import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AutomationTaskCursor, AutomationTasksPage, BackgroundTask, MatterSummary, TaskSchedule } from "../../packages/agent/protocol.ts";
import { automationTaskHistoryRefreshKey, mergeAutomationTriggeredMatters, parseAutomationRuleKey } from "./automation-view-model";

interface HistoryState extends AutomationTasksPage {
  scope: string;
  loading: boolean;
  loadingOlder?: boolean;
  expanded?: boolean;
  error?: "initial" | "older";
}

export interface AutomationTaskHistoryControls {
  loading: boolean;
  loadingOlder?: boolean;
  hasOlder: boolean;
  error?: HistoryState["error"];
  loadOlder: () => void;
  retry: () => void;
}

const emptyItems: MatterSummary[] = [];

export function useAutomationTaskHistory({
  enabled = true,
  orgId,
  projectId,
  ruleKey,
  limit,
  refreshNonce,
  recentTasks,
  schedules,
}: {
  enabled?: boolean;
  orgId?: string | null;
  projectId?: string;
  ruleKey?: string | null;
  limit: number;
  refreshNonce: number;
  recentTasks: readonly BackgroundTask[];
  schedules: readonly TaskSchedule[];
}) {
  const scope = JSON.stringify([orgId, projectId, ruleKey, limit]);
  const refreshKey = useMemo(() => enabled
    ? automationTaskHistoryRefreshKey(recentTasks, schedules, projectId, ruleKey)
    : "", [enabled, recentTasks, schedules, projectId, ruleKey]);
  const [history, setHistory] = useState<HistoryState>({ scope, loading: true, items: emptyItems });
  const [retryNonce, setRetryNonce] = useState(0);
  const olderRequest = useRef<Promise<AutomationTasksPage> | null>(null);
  const readPage = useCallback(async (cursor?: AutomationTaskCursor): Promise<AutomationTasksPage> => {
    const rule = parseAutomationRuleKey(ruleKey);
    const page = await invoke<AutomationTasksPage | MatterSummary[]>("agent_workspace_rpc", {
      method: "automation_tasks_list",
      args: {
        ...(orgId ? { orgId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(rule ? { ruleKind: rule.kind, ruleId: rule.ruleId } : {}),
        ...(cursor ? { cursor } : {}),
        limit,
        paginated: true,
      },
    });
    return Array.isArray(page) ? { items: page } : page;
  }, [orgId, projectId, ruleKey, limit]);

  useEffect(() => () => { olderRequest.current = null; }, [enabled, scope]);

  useEffect(() => {
    if (!enabled) {
      setHistory({ scope, loading: false, items: emptyItems });
      return;
    }
    let cancelled = false;
    setHistory(previous => previous.scope === scope
      ? { ...previous, loading: true, ...(previous.error === "initial" ? { error: undefined } : {}) }
      : { scope, loading: true, items: emptyItems });
    void readPage().then(page => {
      if (cancelled) return;
      setHistory(previous => previous.expanded || previous.loadingOlder
        // Keep the original page boundary and rows while new runs are arriving.
        ? { ...previous, loading: false, items: mergeAutomationTriggeredMatters(page.items, previous.items) }
        : { ...page, scope, loading: false });
    }, () => {
      if (cancelled) return;
      setHistory(previous => ({
        ...previous,
        loading: false,
        error: previous.items.length ? previous.error : "initial",
      }));
    });
    return () => { cancelled = true; };
  }, [enabled, scope, readPage, refreshNonce, refreshKey, retryNonce]);

  const current: HistoryState = enabled && history.scope === scope ? history : { scope, loading: enabled, items: emptyItems };
  const loadOlder = () => {
    if (!current.nextCursor || current.loading || olderRequest.current) return;
    const request = readPage(current.nextCursor);
    olderRequest.current = request;
    setHistory(previous => ({ ...previous, loadingOlder: true, error: undefined }));
    void request.then(page => {
      if (olderRequest.current !== request) return;
      olderRequest.current = null;
      setHistory(previous => ({
        ...previous,
        items: mergeAutomationTriggeredMatters(previous.items, page.items),
        nextCursor: page.nextCursor,
        loadingOlder: false,
        expanded: true,
      }));
    }, () => {
      if (olderRequest.current !== request) return;
      olderRequest.current = null;
      setHistory(previous => ({ ...previous, loadingOlder: false, error: "older" }));
    });
  };

  const controls: AutomationTaskHistoryControls = {
    loading: current.loading,
    loadingOlder: current.loadingOlder,
    hasOlder: Boolean(current.nextCursor),
    error: current.error,
    loadOlder,
    retry: current.error === "older" ? loadOlder : () => setRetryNonce(n => n + 1),
  };
  const applyDelivery = (receipt: NonNullable<MatterSummary["automationDelivery"]>) => {
    setHistory(previous => ({
      ...previous,
      items: previous.items.map(row => row.task.id === receipt.taskId &&
        (!row.automationDelivery || row.automationDelivery.updatedAt <= receipt.updatedAt)
        ? { ...row, automationDelivery: receipt } : row),
    }));
  };
  return { items: current.items, controls, applyDelivery };
}
