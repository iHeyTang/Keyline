import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  buildRunExecutionTrace,
  classifyMediaStepOutcome,
  filterThinkingForSegmentWindow,
  filterToolsForSegmentWindow,
  formatCompactTokens,
  formatRunElapsedDuration,
  parseMediaToolStep,
  summarizeExecutionTrace,
  type ExecutionStep,
  type ExecutionStepImage,
  type FileChangeItem,
} from "../../../packages/agent/execution-trace.ts";
import type {
  ApprovalRequest,
  Artifact,
  Run,
  RunPhase,
  RunTrace,
  RunTraceSegmentWindow,
  RunUsage,
  ThinkingStep,
  ToolExecution,
} from "../../../packages/agent/protocol.ts";
import { renderHighlightedCode } from "../../shared/code-highlight.tsx";
import { useI18n } from "../../shared/i18n.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import type { MobileToolImageTarget } from "./MobileArtifactPreview.tsx";

const TRACE_CACHE_MAX = 80;
const TOOL_OUTPUT_CACHE_MAX = 120;

const runTraceCache = new Map<string, RunTrace | null>();
const toolOutputCache = new Map<string, { input?: string; output: string }>();

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function clearMobileExecutionTraceCacheForTest(): void {
  runTraceCache.clear();
  toolOutputCache.clear();
}

export function getMobileExecutionTraceCacheSize(): number {
  return runTraceCache.size;
}

export interface MobileTraceProps {
  runId?: string;
  scope?: { taskId: string } | { channelId: string };
  count?: number;
  cliLogCount?: number;
  tools?: readonly ToolExecution[];
  mediaTools?: readonly ToolExecution[];
  segmentWindow?: RunTraceSegmentWindow;
  thinking?: readonly ThinkingStep[];
  approvals?: readonly ApprovalRequest[];
  status?: Run["status"];
  phase?: RunPhase;
  createdAt?: number;
  updatedAt?: number;
  durationMs?: number;
  model?: string;
  usage?: RunUsage;
  workstationOnline?: boolean;
  onPreviewArtifact?: (artifact: Artifact) => void;
  onPreviewToolImage?: (target: MobileToolImageTarget) => void;
}

interface TraceDisclosure {
  trigger?: ReactNode;
  detail?: ReactNode;
}

function formatPrettyJson(raw?: string): { text: string; isJson: boolean } {
  if (!raw?.trim()) return { text: "", isJson: false };
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return { text: JSON.stringify(JSON.parse(trimmed), null, 2), isJson: true };
    } catch {
      return { text: trimmed, isJson: false };
    }
  }
  return { text: trimmed, isJson: false };
}

function fileChangeMark(kind: FileChangeItem["kind"]): { symbol: string; tone: string } {
  switch (kind) {
    case "add": return { symbol: "+", tone: "add" };
    case "delete": return { symbol: "−", tone: "del" };
    case "rename": return { symbol: "→", tone: "upd" };
    default: return { symbol: "~", tone: "upd" };
  }
}

function stepDurationShort(step: ExecutionStep): string | undefined {
  if (step.startedAt === undefined || step.finishedAt === undefined) return undefined;
  const secs = Math.floor(Math.max(0, step.finishedAt - step.startedAt) / 1000);
  if (secs < 1) return undefined;
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${secs % 60}s`;
}

function formatDurationMsShort(ms?: number, tr?: ReturnType<typeof useI18n>["tr"]): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  const secs = Math.round(ms / 1000);
  if (secs < 1) {
    const tenths = Math.max(1, Math.round(ms / 100));
    return tr ? tr(`${(tenths / 10).toFixed(1)} 秒`, `${(tenths / 10).toFixed(1)}s`) : `${(tenths / 10).toFixed(1)}s`;
  }
  if (secs < 60) return tr ? tr(`${secs} 秒`, `${secs}s`) : `${secs}s`;
  const m = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem === 0
    ? (tr ? tr(`${m} 分钟`, `${m}m`) : `${m}m`)
    : (tr ? tr(`${m} 分 ${rem} 秒`, `${m}m ${rem}s`) : `${m}m ${rem}s`);
}

function approvalToneClass(tone?: ExecutionStep["approvalTone"]): string {
  switch (tone) {
    case "ready": return "is-ready";
    case "error": return "is-danger";
    case "warn": return "is-warn";
    case "muted":
    default:
      return "is-muted";
  }
}

function MobileTraceStepRow({
  runId,
  step,
  workstationOnline = true,
  onPreviewArtifact,
  onPreviewToolImage,
}: {
  runId?: string;
  step: ExecutionStep;
  workstationOnline?: boolean;
  onPreviewArtifact?: (artifact: Artifact) => void;
  onPreviewToolImage?: (target: MobileToolImageTarget) => void;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showRawMedia, setShowRawMedia] = useState(false);
  const deferredCacheKey = runId && step.tool?.id ? `${runId}:${step.tool.id}:${step.status}` : "";
  const [deferredDetail, setDeferredDetail] = useState<{ input?: string; output: string } | undefined>(() => (
    deferredCacheKey ? toolOutputCache.get(deferredCacheKey) : undefined
  ));
  const [loadingDeferred, setLoadingDeferred] = useState(false);
  const [deferredError, setDeferredError] = useState("");
  const deferredReqSeqRef = useRef(0);
  const activeDeferredKeyRef = useRef("");
  const latestDeferredKeyRef = useRef(deferredCacheKey);
  latestDeferredKeyRef.current = deferredCacheKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      deferredReqSeqRef.current += 1;
      activeDeferredKeyRef.current = "";
    };
  }, []);

  useEffect(() => {
    deferredReqSeqRef.current += 1;
    activeDeferredKeyRef.current = "";
    setDeferredDetail(deferredCacheKey ? toolOutputCache.get(deferredCacheKey) : undefined);
    setDeferredError("");
    setLoadingDeferred(false);
  }, [deferredCacheKey]);

  const isDeferredTool = Boolean(step.tool?.outputDeferred && runId && step.tool?.id);
  const loadDeferredOutput = useCallback(async (force = false) => {
    if (!runId || !step.tool?.id) return;
    const reqKey = deferredCacheKey;
    if (!force && activeDeferredKeyRef.current === reqKey) return;
    const hit = !force && reqKey ? toolOutputCache.get(reqKey) : undefined;
    if (hit !== undefined) {
      setDeferredDetail(hit);
      return;
    }
    const reqSeq = ++deferredReqSeqRef.current;
    activeDeferredKeyRef.current = reqKey;
    setLoadingDeferred(true);
    setDeferredError("");
    try {
      const res = await cloudBridge.invokeCloudWorkspaceRpc<{ input?: string; output: string }>("tool_output", {
        runId,
        toolCallId: step.tool.id,
      });
      const detail = {
        ...(typeof res?.input === "string" ? { input: res.input } : {}),
        output: res?.output ?? "",
      };
      if (reqKey) setBoundedCache(toolOutputCache, reqKey, detail, TOOL_OUTPUT_CACHE_MAX);
      if (mountedRef.current && reqSeq === deferredReqSeqRef.current && latestDeferredKeyRef.current === reqKey) {
        setDeferredDetail(detail);
      }
    } catch (err) {
      if (mountedRef.current && reqSeq === deferredReqSeqRef.current && latestDeferredKeyRef.current === reqKey) {
        setDeferredError(err instanceof Error ? err.message : tr("读取工具输出失败", "Failed to load tool output"));
      }
    } finally {
      if (mountedRef.current && reqSeq === deferredReqSeqRef.current) {
        activeDeferredKeyRef.current = "";
        setLoadingDeferred(false);
      }
    }
  }, [runId, step.tool?.id, deferredCacheKey, tr]);

  useEffect(() => {
    if (!expanded || !isDeferredTool || deferredDetail !== undefined || !workstationOnline) return;
    void loadDeferredOutput();
  }, [expanded, isDeferredTool, deferredDetail, workstationOnline, loadDeferredOutput]);

  const effectiveInput = deferredDetail?.input !== undefined ? deferredDetail.input : step.input;
  const effectiveOutput = deferredDetail !== undefined ? deferredDetail.output : step.output;
  // Keep useMemo unconditionally above all early returns to satisfy React Rules of Hooks.
  const mediaMeta = useMemo(() => {
    if (step.kind !== "media_gen") return undefined;
    if (deferredDetail !== undefined && step.tool) {
      const reparsed = parseMediaToolStep(
        step.tool.name,
        effectiveInput,
        effectiveOutput,
        step.status,
        tr,
        step.tool.label,
      );
      if (reparsed?.meta) return reparsed.meta;
    }
    return step.mediaMeta;
  }, [step.kind, step.mediaMeta, step.status, step.tool, deferredDetail, effectiveInput, effectiveOutput, tr]);

  const handleOpenStepImage = (img: ExecutionStepImage) => {
    if (img.kind === "artifact" && img.artifactId && onPreviewArtifact) {
      onPreviewArtifact({
        id: img.artifactId,
        name: img.name,
        mimeType: img.mimeType || "image/png",
        size: 0,
        createdAt: 0,
      });
      return;
    }
    if (img.path && runId && onPreviewToolImage) {
      onPreviewToolImage({
        runId,
        ...(step.tool?.id ? { toolCallId: step.tool.id } : {}),
        path: img.path,
        name: img.name,
        ...(img.mimeType ? { mimeType: img.mimeType } : {}),
      });
    }
  };

  if (step.kind === "thinking") {
    const text = step.detail?.trim() ?? "";
    if (!text) return null;
    const isLong = text.length > 140 || text.split(/\r?\n/).length > 2;
    return (
      <div className="m-trace-step" data-kind="thinking">
        <span className="m-trace-glyph" aria-hidden="true">⋯</span>
        <div className="m-trace-step-body">
          <p className="m-trace-thought" data-clamped={(isLong && !expanded) || undefined}>{text}</p>
          {isLong && (
            <button type="button" className="m-dock-link-btn" onClick={() => setExpanded((v) => !v)}>
              {expanded ? tr("收起", "Collapse") : tr("展开", "Expand")}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (step.kind === "approval") {
    const detailText = step.detail?.trim() ?? "";
    const toneClass = approvalToneClass(step.approvalTone);
    return (
      <div className="m-trace-step" data-kind="approval" data-status={step.status}>
        <span className="m-trace-glyph" aria-hidden="true">🛡</span>
        <div className="m-trace-step-body">
          <div className="m-trace-row-head">
            {detailText ? (
              <button
                type="button"
                className="m-trace-row-btn"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <span className="m-trace-tool-name">{step.title}</span>
                <span className="m-trace-row-right">
                  {step.approvalOutcome && <span className={`m-pill ${toneClass}`}>{step.approvalOutcome}</span>}
                  <span className="m-sys-notice-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
                </span>
              </button>
            ) : (
              <div className="m-trace-row-static">
                <span className="m-trace-tool-name">{step.title}</span>
                {step.approvalOutcome && <span className={`m-pill ${toneClass}`}>{step.approvalOutcome}</span>}
              </div>
            )}
          </div>
          {expanded && detailText && (
            <div className="m-trace-detail-box">{detailText}</div>
          )}
        </div>
      </div>
    );
  }

  if (step.kind === "plan" && step.planItems && step.planItems.length > 0) {
    return (
      <div className="m-trace-step" data-kind="plan">
        <span className="m-trace-glyph" aria-hidden="true">☑</span>
        <div className="m-trace-step-body">
          <ul className="m-trace-plan-list">
            {step.planItems.map((item, idx) => (
              <li key={`${idx}-${item.text}`} data-state={item.status}>
                <span aria-hidden="true">{item.status === "completed" ? "✓" : item.status === "in_progress" ? "●" : "○"}</span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  }

  if (step.kind === "error") {
    const msg = step.detail || step.error;
    if (!msg) return null;
    return (
      <div className="m-trace-step" data-kind="error">
        <span className="m-trace-glyph is-danger" aria-hidden="true">×</span>
        <div className="m-trace-step-body">
          <div className="m-trace-err">{msg}</div>
        </div>
      </div>
    );
  }

  const mediaOutcome = mediaMeta ? classifyMediaStepOutcome(step.status, mediaMeta, step.error) : undefined;
  const hasImages = Boolean(step.images && step.images.length > 0);
  const hasMediaStructuredInfo = Boolean(
    mediaMeta && (mediaMeta.promptText || mediaMeta.secondaryText || mediaMeta.warning || mediaMeta.specs.length > 0 || mediaMeta.artifact || mediaMeta.jobId),
  );
  const hasDetails = Boolean(
    hasImages
    || isDeferredTool
    || hasMediaStructuredInfo
    || effectiveOutput?.trim()
    || step.error?.trim()
    || (step.kind === "command" && step.command && step.command.includes("\n"))
    || (step.kind !== "command" && step.kind !== "file_change" && effectiveInput?.trim()),
  );
  const dur = stepDurationShort(step);
  const mediaGlyph = mediaMeta?.kind === "video"
    ? "▶"
    : mediaMeta?.kind === "music"
      ? "♪"
      : mediaMeta?.kind === "speech"
        ? "〰"
        : "✦";
  const statusGlyph = mediaMeta
    ? mediaGlyph
    : (step.status === "running" ? "…" : step.status === "failed" ? "×" : "✓");
  const isMediaFailed = mediaOutcome === "failed";
  const isMediaQueued = mediaOutcome === "queued";
  const isMediaWarnState = mediaOutcome === "poll_unavailable"
    || mediaOutcome === "auth_required"
    || mediaOutcome === "download_expired"
    || mediaOutcome === "not_found";
  const mediaWarnLabel = mediaOutcome === "auth_required"
    ? tr("需重新登录", "Sign in required")
    : mediaOutcome === "download_expired"
      ? tr("取件已过期", "Expired")
      : mediaOutcome === "not_found"
        ? tr("未找到任务", "Not found")
        : tr("暂不可查", "Unavailable");

  const rowInner = (
    <>
      <span className="m-trace-tool-main">
        <span className="m-trace-tool-name" data-mono={step.kind === "command" || undefined}>
          {step.kind === "command" ? `$ ${step.title}` : step.title}
        </span>
        {mediaMeta && (
          <span className="m-media-pill" data-media-kind={mediaMeta.kind} title={mediaMeta.providerLabel}>
            {mediaMeta.modelBadge}
          </span>
        )}
      </span>
      <span className="m-trace-row-right">
        {(step.status === "running" || isMediaQueued) && (
          <span className="m-pill is-busy">
            {isMediaQueued
              ? (mediaMeta?.jobStatus === "in_progress" || mediaMeta?.jobStatus === "processing"
                ? tr("云端生成中", "Processing")
                : tr("排队中", "Queued"))
              : (mediaMeta ? tr("生成中", "Generating") : tr("运行中", "Running"))}
          </span>
        )}
        {isMediaWarnState && (
          <span className="m-pill is-warn">{mediaWarnLabel}</span>
        )}
        {((!mediaMeta && step.status === "failed") || isMediaFailed) && (
          <span className="m-pill is-danger">
            {step.exitCode !== undefined ? tr("退出 {code}", "Exit {code}", { code: step.exitCode }) : tr("失败", "Failed")}
          </span>
        )}
        {dur && step.status !== "running" && <span className="m-trace-dur">{dur}</span>}
        {hasDetails && (
          <span className="m-sys-notice-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
        )}
      </span>
    </>
  );

  const hasRawMediaPayload = Boolean(mediaMeta && (effectiveInput?.trim() || effectiveOutput?.trim()));
  const showRawPayloads = !mediaMeta || showRawMedia || !hasMediaStructuredInfo;
  const inputFormatted = expanded && showRawPayloads && step.kind !== "command" && step.kind !== "file_change"
    ? formatPrettyJson(effectiveInput)
    : { text: "", isJson: false };
  const outputFormatted = expanded && showRawPayloads ? formatPrettyJson(effectiveOutput) : { text: "", isJson: false };
  const isNonImageMediaArtifact = Boolean(mediaMeta?.artifact && !mediaMeta.artifact.mimeType.startsWith("image/"));

  const rowStatus = mediaMeta
    ? (isMediaFailed ? "failed" : isMediaWarnState ? "completed" : step.status)
    : step.status;

  return (
    <div className="m-trace-step" data-kind={step.kind} data-status={rowStatus}>
      <span className={`m-trace-glyph${rowStatus === "failed" ? " is-danger" : ""}`} aria-hidden="true">
        {statusGlyph}
      </span>
      <div className="m-trace-step-body">
        {hasDetails ? (
          <button
            type="button"
            className="m-trace-row-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {rowInner}
          </button>
        ) : (
          <div className="m-trace-row-static">{rowInner}</div>
        )}

        {step.subtitle && <div className="m-trace-sub">{step.subtitle}</div>}

        {step.kind === "file_change" && step.files && step.files.length > 0 && (
          <div className="m-trace-files">
            {step.files.map((f, idx) => {
              const mark = fileChangeMark(f.kind);
              return (
                <span key={`${idx}-${f.path}`} className="m-trace-file-chip">
                  <span className={`m-trace-file-mark is-${mark.tone}`}>{mark.symbol}</span>
                  <span>{f.path}</span>
                </span>
              );
            })}
          </div>
        )}

        {expanded && hasImages && step.images && (
          <div className="m-trace-images">
            {step.images.map((img, idx) => (
              <button
                key={`${idx}-${img.artifactId ?? img.path ?? img.name}`}
                type="button"
                className="m-att-chip"
                disabled={!workstationOnline}
                onClick={() => handleOpenStepImage(img)}
              >
                <span>🖼 {img.name}</span>
              </button>
            ))}
          </div>
        )}

        {expanded && hasDetails && (
          <div className="m-trace-io">
            {mediaMeta && (
              <div className="m-trace-detail-box">
                <div className="m-media-meta-line">
                  <span>{mediaMeta.providerLabel}</span>
                  {mediaMeta.specs.length > 0 && <span> · {mediaMeta.specs.join(" · ")}</span>}
                  {mediaMeta.costLabel && mediaOutcome === "delivered" && <span> · {mediaMeta.costLabel}</span>}
                  {mediaMeta.jobId && (
                    <span className="m-media-job-id" title={mediaMeta.jobId}>
                      {" "}· #{mediaMeta.jobId.length > 14 ? `${mediaMeta.jobId.slice(0, 14)}…` : mediaMeta.jobId}
                    </span>
                  )}
                </div>
                {mediaMeta.warning && (
                  <div className="m-media-warning" role="note">{mediaMeta.warning}</div>
                )}
                {mediaMeta.promptText && (
                  <div className="m-media-prompt">{mediaMeta.promptText}</div>
                )}
                {mediaMeta.secondaryText && (
                  <div className="m-media-prompt">{mediaMeta.secondaryText}</div>
                )}
                {isNonImageMediaArtifact && mediaMeta.artifact && onPreviewArtifact && (
                  <button
                    type="button"
                    className="m-att-chip m-media-artifact-btn"
                    disabled={!workstationOnline}
                    onClick={() => onPreviewArtifact({
                      id: mediaMeta.artifact!.id,
                      name: mediaMeta.artifact!.name,
                      mimeType: mediaMeta.artifact!.mimeType,
                      size: mediaMeta.artifact!.size,
                      createdAt: 0,
                      ...(mediaMeta.artifact!.mediaProvenance ? { mediaProvenance: mediaMeta.artifact!.mediaProvenance } : {}),
                    })}
                  >
                    <span>{mediaGlyph} {mediaMeta.artifact.name}</span>
                  </button>
                )}
                {hasRawMediaPayload && hasMediaStructuredInfo && (
                  <button
                    type="button"
                    className="m-dock-link-btn m-media-raw-toggle"
                    aria-expanded={showRawMedia}
                    onClick={() => setShowRawMedia((prev) => !prev)}
                  >
                    {showRawMedia ? tr("收起原始参数", "Hide raw parameters") : tr("查看原始参数", "View raw parameters")}
                  </button>
                )}
              </div>
            )}
            {step.kind === "command" && step.command && step.command.includes("\n") && (
              <div className="m-trace-io-block">
                <span className="m-trace-io-label">{tr("命令", "Command")}</span>
                <pre className="m-trace-pre">{step.command}</pre>
              </div>
            )}
            {inputFormatted.text && (
              <div className="m-trace-io-block">
                <span className="m-trace-io-label">{tr("入参", "Input")}</span>
                <pre className="m-trace-pre">
                  <code>{inputFormatted.isJson ? renderHighlightedCode(inputFormatted.text, "json") : inputFormatted.text}</code>
                </pre>
              </div>
            )}
            {loadingDeferred && (
              <span className="m-trace-sub" role="status">{tr("正在读取工具输出…", "Loading output…")}</span>
            )}
            {deferredError && (
              <div className="m-trace-err">
                <span>{deferredError}</span>{" "}
                <button type="button" className="m-dock-link-btn" onClick={() => { void loadDeferredOutput(true); }}>
                  {tr("重试", "Retry")}
                </button>
              </div>
            )}
            {outputFormatted.text && (
              <div className="m-trace-io-block">
                <span className="m-trace-io-label">{tr("出参", "Output")}</span>
                <pre className="m-trace-pre">
                  <code>{outputFormatted.isJson ? renderHighlightedCode(outputFormatted.text, "json") : outputFormatted.text}</code>
                </pre>
              </div>
            )}
            {step.error?.trim() && (!outputFormatted.text || !outputFormatted.text.includes(step.error)) && (
              <pre className="m-trace-pre is-err">{step.error.trim()}</pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function MobileExecutionTrace({
  runId,
  scope,
  count,
  cliLogCount,
  tools,
  mediaTools,
  segmentWindow,
  thinking,
  approvals,
  status,
  phase,
  createdAt,
  updatedAt,
  durationMs,
  model,
  usage,
  workstationOnline = true,
  onPreviewArtifact,
  onPreviewToolImage,
  children,
}: MobileTraceProps & { children?: (disclosure: TraceDisclosure) => ReactNode }) {
  const { tr } = useI18n();
  const detailId = useId();
  const scopeKey = scope ? ("taskId" in scope ? `task:${scope.taskId}` : `chat:${scope.channelId}`) : "";
  const cacheKey = runId && scopeKey ? `${scopeKey}:${runId}:${status ?? "done"}` : "";
  const isRunning = status === "running";

  const [open, setOpen] = useState(false);
  const [trace, setTrace] = useState<RunTrace | null | undefined>(() => (
    !isRunning && cacheKey && runTraceCache.has(cacheKey) ? runTraceCache.get(cacheKey) : undefined
  ));
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const traceLoadSeqRef = useRef(0);
  const activeTraceLoadKeyRef = useRef("");
  const latestCacheKeyRef = useRef(cacheKey);
  latestCacheKeyRef.current = cacheKey;
  const traceMountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    traceMountedRef.current = true;
    return () => {
      traceMountedRef.current = false;
      traceLoadSeqRef.current += 1;
      activeTraceLoadKeyRef.current = "";
    };
  }, []);

  const scopeTaskId = scope && "taskId" in scope ? scope.taskId : undefined;
  const scopeChannelId = scope && "channelId" in scope ? scope.channelId : undefined;
  const load = useCallback(async (force = false) => {
    if (!runId || (!scopeTaskId && !scopeChannelId)) return;
    const reqKey = cacheKey;
    const reqRunning = isRunning;
    if (!force && activeTraceLoadKeyRef.current === reqKey) return;
    if (!force && !reqRunning && reqKey && runTraceCache.has(reqKey)) {
      const cached = runTraceCache.get(reqKey);
      if (cached !== null) {
        setTrace(cached);
        return;
      }
    }
    const reqSeq = ++traceLoadSeqRef.current;
    activeTraceLoadKeyRef.current = reqKey;
    setLoading(true);
    setFailed(false);
    try {
      const rpcScope = scopeTaskId ? { taskId: scopeTaskId } : { channelId: scopeChannelId! };
      const result = await cloudBridge.invokeCloudWorkspaceRpc<RunTrace | null>("run_trace", { runId, ...rpcScope });
      if (!reqRunning && reqKey && result !== null) {
        setBoundedCache(runTraceCache, reqKey, result, TRACE_CACHE_MAX);
      }
      if (traceMountedRef.current && reqSeq === traceLoadSeqRef.current && latestCacheKeyRef.current === reqKey) {
        setTrace(result);
      }
    } catch {
      if (traceMountedRef.current && reqSeq === traceLoadSeqRef.current && latestCacheKeyRef.current === reqKey) {
        setFailed(true);
      }
    } finally {
      if (traceMountedRef.current && reqSeq === traceLoadSeqRef.current) {
        activeTraceLoadKeyRef.current = "";
        setLoading(false);
      }
    }
  }, [runId, scopeTaskId, scopeChannelId, cacheKey, isRunning]);

  const prevTraceKeyRef = useRef(cacheKey);
  useEffect(() => {
    if (prevTraceKeyRef.current === cacheKey) return;
    prevTraceKeyRef.current = cacheKey;
    traceLoadSeqRef.current += 1;
    activeTraceLoadKeyRef.current = "";
    setLoading(false);
    setFailed(false);
    const cached = !isRunning && cacheKey && runTraceCache.has(cacheKey)
      ? runTraceCache.get(cacheKey)
      : undefined;
    setTrace(cached);
    if (openRef.current && count !== undefined && (isRunning || cached === undefined)) {
      void load(false);
    }
  }, [cacheKey, isRunning, count, load]);

  const prevRunningCountRef = useRef(count);
  useEffect(() => {
    if (prevRunningCountRef.current === count) return;
    prevRunningCountRef.current = count;
    if (openRef.current && isRunning && count !== undefined && count > 0) {
      void load(true);
    }
  }, [count, isRunning, load]);

  const effectiveTools = useMemo(() => {
    if (trace?.tools) {
      return segmentWindow ? filterToolsForSegmentWindow(trace.tools, segmentWindow) : trace.tools;
    }
    return tools ?? [];
  }, [trace?.tools, segmentWindow, tools]);
  const effectiveThinking = useMemo(() => {
    if (trace?.thinking) {
      return segmentWindow ? filterThinkingForSegmentWindow(trace.thinking, segmentWindow, status) : trace.thinking;
    }
    return thinking ?? [];
  }, [trace?.thinking, segmentWindow, status, thinking]);
  const effectiveCliLogCount = trace?.cliLogCount ?? cliLogCount ?? 0;
  const resolvedApprovals = useMemo(
    () => (approvals ?? []).filter((a) => a.status !== "pending"),
    [approvals],
  );

  const syntheticRun = useMemo<Run>(() => ({
    id: runId ?? "mobile-run",
    channelId: scope && "channelId" in scope ? scope.channelId : "",
    status: status ?? "completed",
    ...(phase ? { phase } : {}),
    createdAt: createdAt ?? 0,
    updatedAt: updatedAt ?? (createdAt && durationMs ? createdAt + durationMs : createdAt ?? 0),
    tools: [...effectiveTools],
    thinking: [...effectiveThinking],
    ...(effectiveCliLogCount ? { cliLogCount: effectiveCliLogCount } : {}),
    ...(model ? { runtimeModel: model } : {}),
    ...(usage ? { usage } : {}),
    artifacts: [],
  }), [runId, scope, status, phase, createdAt, updatedAt, durationMs, effectiveTools, effectiveThinking, effectiveCliLogCount, model, usage]);

  const parsedTrace = useMemo(
    () => buildRunExecutionTrace(syntheticRun, undefined, undefined, { approvals: resolvedApprovals, translate: tr }),
    [syntheticRun, resolvedApprovals, tr],
  );

  const visibleSteps = useMemo(
    () => parsedTrace.steps.filter((s) => !(s.kind === "thinking" && !s.detail?.trim())),
    [parsedTrace.steps],
  );

  const pagedMediaSteps = useMemo(() => {
    if (!mediaTools?.length) return [];
    const mediaRun: Run = { ...syntheticRun, tools: [...mediaTools], thinking: [], cliLogCount: 0 };
    return buildRunExecutionTrace(mediaRun, undefined, undefined, { disableLogStepFallback: true, translate: tr })
      .steps.filter((s) => s.kind === "media_gen");
  }, [mediaTools, syntheticRun, tr]);

  const inlineMediaSteps = useMemo(() => {
    const fromVisible = visibleSteps.filter((s) => s.kind === "media_gen");
    return fromVisible.length > 0 ? fromVisible : pagedMediaSteps;
  }, [visibleSteps, pagedMediaSteps]);

  const total = count !== undefined
    ? Math.max(count + resolvedApprovals.length, visibleSteps.length)
    : visibleSteps.length;

  const statsItems = useMemo(() => {
    const items: string[] = [];
    const resolvedModel = parsedTrace.model || model;
    if (resolvedModel) items.push(resolvedModel);
    const durLabel = durationMs !== undefined
      ? formatDurationMsShort(durationMs, tr)
      : formatRunElapsedDuration(syntheticRun, tr);
    if (durLabel) items.push(tr("耗时 {dur}", "Took {dur}", { dur: durLabel }));
    const u = parsedTrace.usage ?? usage;
    if (u) {
      const totalTokens = (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
      if (totalTokens > 0) items.push(`${formatCompactTokens(totalTokens)} tok`);
      if (typeof u.costUsd === "number" && u.costUsd > 0) {
        items.push(u.costUsd < 0.01 ? `$${u.costUsd.toFixed(4)}` : `$${u.costUsd.toFixed(2)}`);
      }
    }
    return items;
  }, [parsedTrace.model, parsedTrace.usage, model, usage, durationMs, syntheticRun, tr]);

  if (total === 0 && effectiveCliLogCount === 0 && statsItems.length === 0 && inlineMediaSteps.length === 0) {
    return children ? children({}) : null;
  }

  const summaryLabel = visibleSteps.length > 0 && (count === undefined || trace !== undefined)
    ? summarizeExecutionTrace(syntheticRun, parsedTrace, undefined, { includeDuration: false, translate: tr })
    : (total > 0
      ? tr("查看执行过程 ({n})", "View execution details ({n})", { n: total })
      : tr("查看执行过程", "View execution details"));
  const label = open ? tr("收起执行过程", "Hide execution details") : summaryLabel;

  const trigger = (
    <button
      type="button"
      className={children ? "m-trace-toggle is-inline" : "m-trace-toggle"}
      aria-label={label}
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      onClick={() => {
        const nextOpen = !open;
        setOpen(nextOpen);
        if (nextOpen && count !== undefined && (isRunning || trace === undefined)) {
          void load(false);
        }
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

  const detail = open ? (
    <div className="m-trace-box" id={detailId}>
      {statsItems.length > 0 && (
        <div className="m-trace-stats" aria-label={tr("模型与耗时统计", "Model and timing stats")}>
          {statsItems.map((item, idx) => (
            <span key={idx} className="m-trace-stat-pill">{item}</span>
          ))}
        </div>
      )}
      {loading && <span className="m-trace-sub" role="status">{tr("正在加载执行过程…", "Loading execution details…")}</span>}
      {failed && (
        <button type="button" className="m-dock-link-btn" onClick={() => { void load(true); }}>
          {tr("加载失败，点此重试", "Failed to load. Tap to retry.")}
        </button>
      )}
      {trace === null && visibleSteps.length === 0 && (
        <span className="m-trace-sub">{tr("这轮执行过程暂不可用", "Execution details are unavailable for this turn")}</span>
      )}
      {visibleSteps.map((step) => (
        <MobileTraceStepRow
          key={step.id}
          runId={runId}
          step={step}
          workstationOnline={workstationOnline}
          onPreviewArtifact={onPreviewArtifact}
          onPreviewToolImage={onPreviewToolImage}
        />
      ))}
      {effectiveCliLogCount > 0 && (
        <div className="m-trace-step">
          <span className="m-trace-glyph" aria-hidden="true">≡</span>
          <span className="m-trace-sub">{tr("{n} 条运行日志", "{n} run log entries", { n: effectiveCliLogCount })}</span>
        </div>
      )}
    </div>
  ) : inlineMediaSteps.length > 0 ? (
    <div className="m-media-beats" aria-label={tr("媒体生成记录", "Media generations")}>
      {inlineMediaSteps.map((step) => (
        <MobileTraceStepRow
          key={`inline:${step.id}`}
          runId={runId}
          step={step}
          workstationOnline={workstationOnline}
          onPreviewArtifact={onPreviewArtifact}
          onPreviewToolImage={onPreviewToolImage}
        />
      ))}
    </div>
  ) : null;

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
