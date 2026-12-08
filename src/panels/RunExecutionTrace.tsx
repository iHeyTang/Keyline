import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import type { Run, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import {
  buildRunExecutionTrace,
  formatCompactTokens,
  stripAnsi,
  summarizeExecutionTrace,
  type ExecutionStep,
  type ExecutionStepKind,
  type FileChangeItem,
} from "../../packages/agent/execution-trace.ts";
import { getAgentToolPresentation } from "./agent-tool-presentation";
import { providerDisplayLabel } from "./runtime-provider-picker";
import type { CliLogEntry } from "./PaperclipViews";

export interface RunExecutionTraceProps {
  run: Run;
  provider?: RuntimeProviderRecord;
  cliLogs?: CliLogEntry[];
  finalReplyText?: string;
  onLoadLogs?: (runId: string) => void;
  onOpenLink: (url: string) => void;
  compact?: boolean;
}

function StepKindIcon({ kind }: { kind: ExecutionStepKind }) {
  switch (kind) {
    case "thinking":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2c2.5 0 4.4 1.7 4.4 4.1 0 1.4-.6 2.5-1.6 3.3-.4.3-.6.8-.6 1.3v.5H5.8v-.5c0-.5-.2-1-.6-1.3-1-.8-1.6-1.9-1.6-3.3C3.6 3.9 5.5 2.2 8 2.2Z" />
          <path d="M6.2 13.4h3.6" />
        </svg>
      );
    case "command":
    case "terminal":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m3.5 5 3.2 3-3.2 3" />
          <path d="M8.5 11.2h4" />
        </svg>
      );
    case "file_change":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 2.5H4.8A1.3 1.3 0 0 0 3.5 3.8v8.4a1.3 1.3 0 0 0 1.3 1.3h6.4a1.3 1.3 0 0 0 1.3-1.3V5.5L9.5 2.5Z" />
          <path d="M9.5 2.5v3h3" />
          <path d="M6.2 9.5h3.6M8 7.7v3.6" />
        </svg>
      );
    case "file_read":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 2.5H4.8A1.3 1.3 0 0 0 3.5 3.8v8.4a1.3 1.3 0 0 0 1.3 1.3h6.4a1.3 1.3 0 0 0 1.3-1.3V5.5L9.5 2.5Z" />
          <path d="M6 8.2h4M6 10.6h2.6" />
        </svg>
      );
    case "web_search":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="7.2" cy="7.2" r="4.2" />
          <path d="m10.4 10.4 3.1 3.1" />
        </svg>
      );
    case "plan":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.8 4.2h6.2M6.8 8h6.2M6.8 11.8h6.2" />
          <path d="m2.7 4.2 1 1 1.7-1.8M2.7 8l1 1 1.7-1.8M3.3 11.8h.8" />
        </svg>
      );
    case "mcp":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 2.8v3.1M10 2.8v3.1M4.3 5.9h7.4v1.7a3.7 3.7 0 0 1-7.4 0V5.9ZM8 11.3v2.3" />
        </svg>
      );
    case "error":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.6" />
          <path d="M8 5v3.4M8 10.8v.1" />
        </svg>
      );
    default:
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.9 2.7a3.2 3.2 0 0 0-4.1 4.2L2.8 9.9a1.6 1.6 0 0 0 2.3 2.3l3-3a3.2 3.2 0 0 0 4.2-4.1l-1.9 1.9-2.2-.6-.6-2.2 2.3-1.5Z" />
        </svg>
      );
  }
}

function StatusGlyph({ status }: { status: Run["status"] }) {
  if (status === "running") {
    return <span className="pp-exec-pulse" aria-hidden="true" />;
  }
  if (status === "failed") {
    return (
      <svg className="pp-exec-status-icon" data-tone="warn" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" />
        <path d="M8 5.1v3.2M8 10.8v.1" />
      </svg>
    );
  }
  if (status === "stopped" || status === "interrupted") {
    return (
      <svg className="pp-exec-status-icon" data-tone="muted" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" />
        <rect x="6" y="6" width="4" height="4" rx="0.8" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg className="pp-exec-status-icon" data-tone="ok" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3.6 8.3 2.8 2.8 6-6.2" />
    </svg>
  );
}

function formatPrettyJson(raw?: string): string {
  if (!raw?.trim()) return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function fileChangeBadge(kind: FileChangeItem["kind"]): { symbol: string; label: string; tone: string } {
  switch (kind) {
    case "add": return { symbol: "+", label: "新增", tone: "add" };
    case "delete": return { symbol: "−", label: "删除", tone: "delete" };
    case "rename": return { symbol: "→", label: "重命名", tone: "update" };
    default: return { symbol: "~", label: "修改", tone: "update" };
  }
}

function stepDurationLabel(step: ExecutionStep): string | undefined {
  if (step.startedAt === undefined || step.finishedAt === undefined) return undefined;
  const ms = Math.max(0, step.finishedAt - step.startedAt);
  if (ms < 1_000) return undefined;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function ExecutionStepRow({
  runId,
  step,
  onOpenLink,
}: {
  runId: string;
  step: ExecutionStep;
  onOpenLink: (url: string) => void;
}) {
  const autoOpenError = step.status === "failed" && step.kind === "command" && Boolean(step.output || step.error);
  const [expanded, setExpanded] = useState(autoOpenError);
  const [deferredRead, setDeferredRead] = useState<{ output: string } | { error: string } | undefined>();
  const readingDeferred = useRef(false);

  const isDeferredTool = Boolean(step.tool?.outputDeferred);
  useEffect(() => {
    if (!expanded || !isDeferredTool || !step.tool || deferredRead || readingDeferred.current) return;
    readingDeferred.current = true;
    void (async () => {
      try {
        const result = await invoke<{ output: string }>("agent_tool_output", {
          runId,
          toolCallId: step.tool!.id,
        });
        setDeferredRead(result);
      } catch (err) {
        setDeferredRead({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        readingDeferred.current = false;
      }
    })();
  }, [expanded, isDeferredTool, step.tool, deferredRead, runId]);

  const duration = stepDurationLabel(step);

  // 1. Thinking / Reasoning step
  if (step.kind === "thinking") {
    const text = step.detail?.trim() ?? "";
    const isLong = text.length > 180 || text.split(/\r?\n/).length > 3;
    return (
      <li className="pp-exec-step" data-kind="thinking" data-status={step.status}>
        <span className="pp-exec-step-icon">
          <StepKindIcon kind="thinking" />
        </span>
        <div className="pp-exec-step-main">
          <div className="pp-exec-step-head">
            <span className="pp-exec-step-title">{step.title}</span>
            {step.status === "running" && <span className="pp-exec-pill" data-tone="running">思考中</span>}
            {duration && <span className="pp-exec-step-dur">{duration}</span>}
            {isLong && (
              <button
                type="button"
                className="pp-exec-inline-toggle"
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? "收起" : "展开"}
              </button>
            )}
          </div>
          {text && (
            <p
              className="pp-exec-thought-text"
              data-clamped={(isLong && !expanded) || undefined}
            >
              {text}
            </p>
          )}
        </div>
      </li>
    );
  }

  // 2. Plan / Checklist step
  if (step.kind === "plan" && step.planItems && step.planItems.length > 0) {
    return (
      <li className="pp-exec-step" data-kind="plan" data-status={step.status}>
        <span className="pp-exec-step-icon">
          <StepKindIcon kind="plan" />
        </span>
        <div className="pp-exec-step-main">
          <div className="pp-exec-step-head">
            <span className="pp-exec-step-title">{step.title}</span>
          </div>
          <ul className="pp-exec-plan-list">
            {step.planItems.map((item, idx) => (
              <li key={`${idx}-${item.text}`} className="pp-exec-plan-item" data-state={item.status}>
                <span className="pp-exec-plan-mark" aria-hidden="true">
                  {item.status === "completed" ? "✓" : item.status === "in_progress" ? "●" : "○"}
                </span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
      </li>
    );
  }

  // 3. Error step
  if (step.kind === "error") {
    return (
      <li className="pp-exec-step" data-kind="error" data-status="failed">
        <span className="pp-exec-step-icon">
          <StepKindIcon kind="error" />
        </span>
        <div className="pp-exec-step-main">
          <div className="pp-exec-step-head">
            <span className="pp-exec-step-title">{step.title}</span>
          </div>
          {(step.detail || step.error) && (
            <div className="pp-exec-error-box">{step.detail || step.error}</div>
          )}
        </div>
      </li>
    );
  }

  // 4. Command / File Change / File Read / Web Search / MCP / Generic Tool / Terminal
  const hasRichWebSearch = step.kind === "web_search"
    && step.tool
    && step.tool.name === "web_search"
    && Boolean(step.tool.output || step.tool.outputDeferred);
  const hasDetails = Boolean(
    hasRichWebSearch
    || step.output?.trim()
    || step.error?.trim()
    || (step.kind === "command" && step.command && step.command.includes("\n"))
    || (step.kind !== "command" && step.kind !== "file_change" && step.input?.trim()),
  );

  const headContent = (
    <>
      <span className="pp-exec-step-title" data-mono={step.kind === "command" || undefined}>
        {step.kind === "command" && <span className="pp-exec-cmd-prompt" aria-hidden="true">$</span>}
        {step.title}
      </span>
      {step.subtitle && <span className="pp-exec-step-sub">{step.subtitle}</span>}
      <span className="pp-exec-step-right">
        {step.status === "running" && (
          <span className="pp-exec-pill" data-tone="running">运行中</span>
        )}
        {step.status === "failed" && (
          <span className="pp-exec-pill" data-tone="failed">
            {step.exitCode !== undefined ? `退出 ${step.exitCode}` : "失败"}
          </span>
        )}
        {duration && step.status !== "running" && (
          <span className="pp-exec-step-dur">{duration}</span>
        )}
        {hasDetails && (
          <span className="pp-exec-chevron" data-open={expanded || undefined} aria-hidden="true">›</span>
        )}
      </span>
    </>
  );

  let detailNode = null;
  if (expanded && hasDetails) {
    if (hasRichWebSearch && step.tool) {
      const pres = getAgentToolPresentation(step.tool);
      const loadedOutput = deferredRead && "output" in deferredRead ? deferredRead.output : undefined;
      if (!step.tool.outputDeferred || loadedOutput !== undefined) {
        const Details = pres.Details;
        detailNode = (
          <div className="pp-exec-detail-tray">
            <Details
              tool={loadedOutput !== undefined ? { ...step.tool, output: loadedOutput } : step.tool}
              onOpenLink={onOpenLink}
            />
          </div>
        );
      } else if (deferredRead && "error" in deferredRead) {
        detailNode = (
          <div className="pp-exec-detail-tray pp-exec-detail-inline-err">
            <span>{deferredRead.error}</span>
            <Button variant="text" size="small" onClick={() => setDeferredRead(undefined)}>重试</Button>
          </div>
        );
      } else {
        detailNode = <div className="pp-exec-detail-tray pp-exec-detail-muted">正在读取搜索结果…</div>;
      }
    } else if (step.kind === "command" || step.kind === "terminal") {
      detailNode = (
        <div className="pp-exec-detail-tray">
          {step.command && step.command.includes("\n") && (
            <pre className="pp-exec-pre pp-exec-pre-cmd">{step.command}</pre>
          )}
          {step.output?.trim() && (
            <pre className="pp-exec-pre">{step.output.trim()}</pre>
          )}
          {step.error?.trim() && (!step.output?.trim() || !step.output.includes(step.error)) && (
            <pre className="pp-exec-pre pp-exec-pre-err">{step.error.trim()}</pre>
          )}
        </div>
      );
    } else {
      const inputPretty = formatPrettyJson(step.input);
      const outputPretty = formatPrettyJson(step.output);
      detailNode = (
        <div className="pp-exec-detail-tray">
          {inputPretty && (
            <div className="pp-exec-kv-block">
              <span className="pp-exec-kv-label">参数</span>
              <pre className="pp-exec-pre">{inputPretty}</pre>
            </div>
          )}
          {outputPretty && (
            <div className="pp-exec-kv-block">
              <span className="pp-exec-kv-label">输出</span>
              <pre className="pp-exec-pre">{outputPretty}</pre>
            </div>
          )}
          {step.error?.trim() && (
            <div className="pp-exec-kv-block">
              <span className="pp-exec-kv-label">错误</span>
              <pre className="pp-exec-pre pp-exec-pre-err">{step.error.trim()}</pre>
            </div>
          )}
        </div>
      );
    }
  }

  return (
    <li className="pp-exec-step" data-kind={step.kind} data-status={step.status}>
      <span className="pp-exec-step-icon">
        <StepKindIcon kind={step.kind} />
      </span>
      <div className="pp-exec-step-main">
        {hasDetails ? (
          <button
            type="button"
            className="pp-exec-step-head pp-exec-step-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {headContent}
          </button>
        ) : (
          <div className="pp-exec-step-head">{headContent}</div>
        )}

        {step.kind === "file_change" && step.files && step.files.length > 0 && (
          <div className="pp-exec-file-list">
            {step.files.map((f, idx) => {
              const badge = fileChangeBadge(f.kind);
              return (
                <span key={`${idx}-${f.path}`} className="pp-exec-file-chip" title={`${badge.label}: ${f.path}`}>
                  <span className="pp-exec-file-badge" data-tone={badge.tone}>{badge.symbol}</span>
                  <span className="pp-exec-file-path">{f.path}</span>
                </span>
              );
            })}
          </div>
        )}

        {detailNode}
      </div>
    </li>
  );
}

export function RunExecutionTrace({
  run,
  provider,
  cliLogs,
  finalReplyText,
  onLoadLogs,
  onOpenLink,
  compact = false,
}: RunExecutionTraceProps) {
  const running = run.status === "running";
  const [now, setNow] = useState(Date.now);
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [showRawLogs, setShowRawLogs] = useState(false);
  const requestedLogsRef = useRef(false);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const trace = useMemo(
    () => buildRunExecutionTrace(run, cliLogs, finalReplyText),
    [run, cliLogs, finalReplyText],
  );

  const isExternalRuntime = Boolean(run.runtimeKind && run.runtimeKind !== "builtin_api");
  const open = manualOpen !== null ? manualOpen : running;

  // Hydrate persisted CLI logs once for historical runs that lack structured usage/steps,
  // or whenever the user opens the trace on an external runtime run.
  const shouldHydrateHistorical = Boolean(
    !running
    && isExternalRuntime
    && cliLogs === undefined
    && !run.usage
    && run.tools.length === 0
    && !(run.thinking?.length),
  );

  useEffect(() => {
    if (!onLoadLogs || cliLogs !== undefined || requestedLogsRef.current) return;
    const hasLogsToFetch = isExternalRuntime || (run.cliLogCount ?? 0) > 0;
    if (!hasLogsToFetch) return;
    if (open || showRawLogs || shouldHydrateHistorical) {
      requestedLogsRef.current = true;
      onLoadLogs(run.id);
    }
  }, [onLoadLogs, cliLogs, isExternalRuntime, run.cliLogCount, run.id, open, showRawLogs, shouldHydrateHistorical]);

  // Reset fetch guard if run switches from running -> finished so final logs can be fetched if expanded
  const prevStatusRef = useRef(run.status);
  useEffect(() => {
    if (prevStatusRef.current === "running" && run.status !== "running") {
      requestedLogsRef.current = false;
    }
    prevStatusRef.current = run.status;
  }, [run.status]);

  // Visibility check: show for running turns, any turn with steps, external engines, or turns with usage/logs
  const hasVisibleContent = running
    || trace.steps.length > 0
    || isExternalRuntime
    || trace.hasRawLogs
    || run.status === "failed"
    || Boolean(trace.usage);

  if (!hasVisibleContent) return null;

  const summaryText = summarizeExecutionTrace(run, trace, now);
  const engineLabel = provider
    ? providerDisplayLabel(provider)
    : run.runtimeKind === "acp_local"
      ? "ACP 引擎"
      : run.runtimeKind === "cli_process"
        ? "本地 CLI"
        : "内置 API";

  const tokenPill = trace.usage && (trace.usage.inputTokens !== undefined || trace.usage.outputTokens !== undefined)
    ? `${formatCompactTokens(trace.usage.inputTokens ?? 0)} → ${formatCompactTokens(trace.usage.outputTokens ?? 0)} tok`
    : undefined;

  const usageTooltip = trace.usage
    ? [
      trace.usage.inputTokens !== undefined ? `输入 ${trace.usage.inputTokens.toLocaleString()} tokens` : null,
      trace.usage.cachedInputTokens ? `缓存命中 ${trace.usage.cachedInputTokens.toLocaleString()}` : null,
      trace.usage.outputTokens !== undefined ? `输出 ${trace.usage.outputTokens.toLocaleString()} tokens` : null,
      trace.usage.reasoningTokens ? `推理 ${trace.usage.reasoningTokens.toLocaleString()}` : null,
      trace.usage.costUsd ? `费用 $${trace.usage.costUsd.toFixed(4)}` : null,
    ].filter(Boolean).join(" · ")
    : undefined;

  const shortSession = trace.sessionId ? trace.sessionId.slice(0, 8) : undefined;
  const rawLogLines = cliLogs ?? [];
  const hasMetaFooter = Boolean(
    trace.model
    || shortSession
    || usageTooltip
    || trace.hasRawLogs
    || isExternalRuntime,
  );

  return (
    <section
      className="pp-exec-trace"
      data-open={open || undefined}
      data-status={run.status}
      data-compact={compact || undefined}
      aria-label="执行过程"
    >
      <button
        type="button"
        className="pp-exec-summary"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setManualOpen(next);
          if (next && onLoadLogs && cliLogs === undefined && (isExternalRuntime || (run.cliLogCount ?? 0) > 0)) {
            requestedLogsRef.current = true;
            onLoadLogs(run.id);
          }
        }}
      >
        <StatusGlyph status={run.status} />
        <span className="pp-exec-summary-text">{summaryText}</span>
        {tokenPill && (
          <span className="pp-exec-token-pill" title={usageTooltip}>
            {tokenPill}
          </span>
        )}
        <span className="pp-exec-chevron" data-open={open || undefined} aria-hidden="true">›</span>
      </button>

      {open && (
        <div className="pp-exec-body">
          {trace.steps.length > 0 ? (
            <ol className="pp-exec-timeline" role="list" aria-label="执行步骤">
              {trace.steps.map((step) => (
                <ExecutionStepRow
                  key={step.id}
                  runId={run.id}
                  step={step}
                  onOpenLink={onOpenLink}
                />
              ))}
            </ol>
          ) : (
            <div className="pp-exec-empty-row">
              {running ? (
                <>
                  <span className="pp-exec-pulse" aria-hidden="true" />
                  <span>正在等待 {engineLabel} 返回执行进展…</span>
                </>
              ) : isExternalRuntime && cliLogs === undefined ? (
                <span>正在读取执行记录…</span>
              ) : run.status === "failed" ? (
                <span>本次执行在生成步骤前中断，可在下方查看原因或展开原始输出排查。</span>
              ) : (
                <span>本次由 {engineLabel} 直接完成回复，未调用外部工具或终端命令。</span>
              )}
            </div>
          )}

          {hasMetaFooter && (
            <div className="pp-exec-footer">
              <div className="pp-exec-meta-items">
                <span>{engineLabel}</span>
                {trace.model && <span className="pp-exec-meta-mono">{trace.model}</span>}
                {shortSession && (
                  <span className="pp-exec-meta-mono" title={`会话 ID: ${trace.sessionId}`}>
                    会话 {shortSession}
                  </span>
                )}
                {usageTooltip && <span>{usageTooltip}</span>}
              </div>
              {(trace.hasRawLogs || isExternalRuntime) && (
                <button
                  type="button"
                  className="pp-exec-raw-toggle"
                  onClick={() => {
                    const next = !showRawLogs;
                    setShowRawLogs(next);
                    if (next && onLoadLogs && cliLogs === undefined) {
                      requestedLogsRef.current = true;
                      onLoadLogs(run.id);
                    }
                  }}
                >
                  {showRawLogs
                    ? "收起原始输出"
                    : `原始输出${trace.rawLogCount > 0 ? ` (${trace.rawLogCount})` : ""}`}
                </button>
              )}
            </div>
          )}

          {showRawLogs && (
            <div className="pp-exec-raw-drawer">
              {cliLogs === undefined ? (
                <div className="pp-exec-detail-muted">正在读取原始输出…</div>
              ) : rawLogLines.length > 0 ? (
                <pre className="pp-exec-pre pp-exec-raw-pre">
                  {rawLogLines.map((l) => `[${l.stream}] ${stripAnsi(l.line)}`).join("\n")}
                </pre>
              ) : (
                <div className="pp-exec-detail-muted">暂无原始终端输出</div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
