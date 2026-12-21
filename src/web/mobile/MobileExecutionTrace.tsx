import { useState } from "react";
import type { RunTrace, ThinkingStep, ToolExecution } from "../../../packages/agent/protocol.ts";
import { useI18n } from "../../shared/i18n.ts";
import { cloudBridge } from "../cloud-bridge.ts";

export function MobileExecutionTrace({ runId, scope, count, cliLogCount, tools, thinking }: {
  runId?: string;
  scope: { taskId: string } | { channelId: string };
  count?: number;
  cliLogCount?: number;
  tools?: readonly ToolExecution[];
  thinking?: readonly ThinkingStep[];
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [trace, setTrace] = useState<RunTrace | null>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const visibleTools = (trace?.tools ?? tools ?? []).filter((tool) => tool.name !== "capability_overview");
  const visibleThinking = (trace?.thinking ?? thinking ?? []).filter((step) => step.detail?.trim());
  const total = count ?? visibleTools.length + visibleThinking.length;

  const logCount = trace?.cliLogCount ?? cliLogCount ?? 0;
  if (total === 0 && logCount === 0) return null;

  const load = async () => {
    if (!runId || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      setTrace(await cloudBridge.invokeCloudWorkspaceRpc<RunTrace | null>("run_trace", { runId, ...scope }));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <button
        type="button"
        className="m-trace-toggle"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open && count !== undefined) void load();
        }}
      >
        {open
          ? tr("收起执行过程", "Hide execution details")
          : total ? tr("查看执行过程 ({n})", "View execution details ({n})", { n: total })
            : tr("查看执行过程", "View execution details")}
      </button>
      {open && (
        <div className="m-trace-box">
          {loading && <span role="status">{tr("正在加载执行过程…", "Loading execution details…")}</span>}
          {failed && (
            <button type="button" className="m-trace-toggle" onClick={() => { void load(); }}>
              {tr("加载失败，点此重试", "Failed to load. Tap to retry.")}
            </button>
          )}
          {trace === null && <span>{tr("这轮执行过程暂不可用", "Execution details are unavailable for this turn")}</span>}
          {visibleThinking.map((step) => (
            <div key={step.id} className="m-trace-step">
              <span>{step.detail}</span>
            </div>
          ))}
          {visibleTools.map((tool) => (
            <div key={tool.id} className="m-trace-step">
              <span aria-hidden="true">{tool.status === "running" ? "…" : tool.status === "failed" ? "×" : "✓"}</span>
              <div>
                <span className="m-trace-tool-name">{tool.label || tool.name}</span>
                {tool.error && <div>{tool.error}</div>}
              </div>
            </div>
          ))}
          {logCount > 0 && (
            <div className="m-trace-step">
              {tr("{n} 条运行日志", "{n} run log entries", { n: logCount })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
