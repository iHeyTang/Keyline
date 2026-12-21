import { useId, useState, type ReactNode } from "react";
import type { RunTrace, ThinkingStep, ToolExecution } from "../../../packages/agent/protocol.ts";
import { useI18n } from "../../shared/i18n.ts";
import { cloudBridge } from "../cloud-bridge.ts";

interface MobileTraceProps {
  runId?: string;
  scope?: { taskId: string } | { channelId: string };
  count?: number;
  cliLogCount?: number;
  tools?: readonly ToolExecution[];
  thinking?: readonly ThinkingStep[];
}

interface TraceDisclosure {
  trigger?: ReactNode;
  detail?: ReactNode;
}

export function MobileExecutionTrace({
  runId, scope, count, cliLogCount, tools, thinking, children,
}: MobileTraceProps & { children?: (disclosure: TraceDisclosure) => ReactNode }) {
  const { tr } = useI18n();
  const detailId = useId();
  const [open, setOpen] = useState(false);
  const [trace, setTrace] = useState<RunTrace | null>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const visibleTools = (trace?.tools ?? tools ?? []).filter((tool) => tool.name !== "capability_overview");
  const visibleThinking = (trace?.thinking ?? thinking ?? []).filter((step) => step.detail?.trim());
  const total = count ?? visibleTools.length + visibleThinking.length;
  const logCount = trace?.cliLogCount ?? cliLogCount ?? 0;

  if (total === 0 && logCount === 0) return children ? children({}) : null;

  const load = async () => {
    if (!runId || !scope || loading) return;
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

  const label = open
    ? tr("收起执行过程", "Hide execution details")
    : total ? tr("查看执行过程 ({n})", "View execution details ({n})", { n: total })
      : tr("查看执行过程", "View execution details");
  const trigger = (
    <button
      type="button"
      className={children ? "m-trace-toggle is-inline" : "m-trace-toggle"}
      aria-label={label}
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      onClick={() => {
        setOpen(!open);
        if (!open && count !== undefined) void load();
      }}
    >
      {children && (
        <svg className="m-trace-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M6.5 4h6.75M6.5 8h6.75M6.5 12h6.75" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          <circle cx="3" cy="4" r="0.9" fill="currentColor" />
          <circle cx="3" cy="8" r="0.9" fill="currentColor" />
          <circle cx="3" cy="12" r="0.9" fill="currentColor" />
        </svg>
      )}
      <span className="m-trace-label">{label}</span>
    </button>
  );
  const detail = open && (
    <div className="m-trace-box" id={detailId}>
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
  );

  return children ? children({ trigger, detail }) : <div>{trigger}{detail}</div>;
}

export function MobileAssistantMessage({ author, time, trace, children }: {
  author: ReactNode;
  time: ReactNode;
  trace?: MobileTraceProps;
  children: ReactNode;
}) {
  return (
    <MobileExecutionTrace key={trace?.runId} {...trace}>
      {({ trigger, detail }) => (
        <div className="m-msg-row is-assistant">
          <div className={trigger ? "m-msg-meta has-trace" : "m-msg-meta"}>
            {author}
            {trigger}
            <time>{time}</time>
          </div>
          <div className="m-bubble-assistant">
            {detail}
            {children}
          </div>
        </div>
      )}
    </MobileExecutionTrace>
  );
}
