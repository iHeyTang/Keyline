import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  buildRunExecutionTrace,
  classifyMediaStepOutcome,
  filterThinkingForSegmentWindow,
  filterToolsForSegmentWindow,
  formatCompactTokens,
  formatRunElapsedDuration,
  parseMediaToolStep,
  parseSubagentProgressPayload,
  resolveNativeMediaEngineLabel,
  resolveUsageBreakdown,
  summarizeExecutionTrace,
  summarizeRunTraceDigest,
  type ExecutionStep,
  type ExecutionStepImage,
  type FileChangeItem,
  type MediaStepCategory,
} from "../../../packages/agent/execution-trace.ts";
import type {
  ApprovalRequest,
  Artifact,
  Run,
  RunPhase,
  RunTrace,
  RunTraceDigest,
  RunTraceSegmentWindow,
  RunUsage,
  ThinkingStep,
  ToolExecution,
} from "../../../packages/agent/protocol.ts";
import { renderHighlightedCode } from "../../shared/code-highlight.tsx";
import { useI18n } from "../../shared/i18n.ts";
import { MediaModelIcon } from "../../shared/MediaModelIcon.tsx";
import { cloudBridge } from "../cloud-bridge.ts";
import type { MobileToolImageTarget } from "./MobileArtifactPreview.tsx";
import { MobileBottomSheet } from "./MobilePrimitives.tsx";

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
  traceDigest?: RunTraceDigest;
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
  runtimeKind?: Run["runtimeKind"];
  runtimeProviderId?: string;
  model?: string;
  usage?: RunUsage;
  workstationOnline?: boolean;
  presentation?: "sheet" | "inline";
  plannedSubtasks?: ReactNode;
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

function MobileMediaGlyph({ kind }: { kind: MediaStepCategory }) {
  switch (kind) {
    case "image":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8.6 2.3 9.85 5.65 13.2 6.9 9.85 8.15 8.6 11.5 7.35 8.15 4 6.9 7.35 5.65 8.6 2.3Z" />
          <path d="M3.4 10.6 3.9 11.8 5.1 12.3 3.9 12.8 3.4 14 2.9 12.8 1.7 12.3 2.9 11.8 3.4 10.6Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "video":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="3.2" width="12" height="9.6" rx="2" />
          <path d="M6.7 6.2 10.4 8 6.7 9.8V6.2Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "music":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 11.6V4.2l6.8-1.4v7.4" />
          <circle cx="4.5" cy="11.8" r="1.7" />
          <circle cx="11.3" cy="10.4" r="1.7" />
        </svg>
      );
    case "speech":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" aria-hidden="true">
          <path d="M2.6 6.8v2.4M5.3 4.6v6.8M8 3.2v9.6M10.7 5.2v5.6M13.4 6.8v2.4" />
        </svg>
      );
    default:
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.3" />
          <path d="M8 5v3.2l2.1 1.4" />
        </svg>
      );
  }
}

function MobileTraceStepRow({
  runId,
  step,
  nativeEngineLabel,
  inline = false,
  workstationOnline = true,
  onPreviewArtifact,
  onPreviewToolImage,
}: {
  runId?: string;
  step: ExecutionStep;
  nativeEngineLabel?: string;
  inline?: boolean;
  workstationOnline?: boolean;
  presentation?: "sheet" | "inline";
  onPreviewArtifact?: (artifact: Artifact) => void;
  onPreviewToolImage?: (target: MobileToolImageTarget) => void;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showRawMedia, setShowRawMedia] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copyTimerRef = useRef<number | null>(null);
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
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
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
    if (inline || !expanded || !isDeferredTool || deferredDetail !== undefined || !workstationOnline) return;
    void loadDeferredOutput();
  }, [inline, expanded, isDeferredTool, deferredDetail, workstationOnline, loadDeferredOutput]);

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
        nativeEngineLabel,
      );
      if (reparsed?.meta) return reparsed.meta;
    }
    return step.mediaMeta;
  }, [step.kind, step.mediaMeta, step.status, step.tool, deferredDetail, effectiveInput, effectiveOutput, tr, nativeEngineLabel]);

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
    const approvalInner = (
      <>
        <span className="m-trace-glyph" aria-hidden="true">🛡</span>
        <span className="m-trace-tool-name m-trace-tool-main">{step.title}</span>
        <span className="m-trace-row-right">
          {step.approvalOutcome && <span className={`m-pill ${toneClass}`}>{step.approvalOutcome}</span>}
          {detailText && <span className="m-sys-notice-chev" data-open={expanded || undefined} aria-hidden="true">›</span>}
        </span>
      </>
    );
    return (
      <div className="m-trace-step" data-kind="approval" data-inline-glyph="true" data-status={step.status}>
        {detailText ? (
          <button
            type="button"
            className="m-trace-row-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {approvalInner}
          </button>
        ) : (
          <div className="m-trace-row-static">{approvalInner}</div>
        )}
        {expanded && detailText && (
          <div className="m-trace-step-sub">
            <div className="m-trace-detail-box">{detailText}</div>
          </div>
        )}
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

  if (step.kind === "subagent") {
    const progress = (deferredDetail?.output ? parseSubagentProgressPayload(deferredDetail.output) : null)
      ?? step.subagent
      ?? parseSubagentProgressPayload(step.tool?.output);
    const isSubRunning = (progress?.status ?? step.status) === "running";
    const isSubFailed = (progress?.status ?? step.status) === "failed";
    const subDur = progress?.durationMs ? formatDurationMsShort(progress.durationMs, tr) : stepDurationShort(step);
    const subSteps = progress?.steps ?? [];
    const activeAction = isSubRunning ? (progress?.activeLabel ?? step.subtitle) : undefined;
    const fullOutput = progress?.output;
    const subError = progress?.error ?? step.error;
    const canExpand = !inline && (subSteps.length > 0 || Boolean(fullOutput?.trim()) || Boolean(subError?.trim()) || isDeferredTool);
    const handleToggle = () => {
      const next = !expanded;
      setExpanded(next);
      if (next && isDeferredTool && workstationOnline && !deferredDetail && !loadingDeferred) {
        void loadDeferredOutput();
      }
    };
    const head = (
      <>
        <span className={`m-trace-glyph${isSubFailed ? " is-danger" : ""}`} aria-hidden="true">↳</span>
        <span className="m-trace-tool-main m-subagent-row-main">
          <span className="m-trace-tool-name">{step.title}</span>
          {activeAction && <span className="m-subagent-live-action">{activeAction}</span>}
        </span>
        <span className="m-trace-row-right">
          {progress?.asyncMode === "detached" && (
            <span className="m-trace-dur">{tr("已转后台", "Detached")}</span>
          )}
          {progress?.asyncMode === "async" && (
            <span className="m-trace-dur">{tr("后台节点", "Async")}</span>
          )}
          {isSubRunning && <span className="m-pill is-busy">{subDur ?? tr("执行中", "Running")}</span>}
          {isSubFailed && <span className="m-pill is-danger">{tr("失败", "Failed")}</span>}
          {!isSubRunning && !isSubFailed && subDur && <span className="m-trace-dur">{subDur}</span>}
          {canExpand && <span className="m-sys-notice-chev" data-open={expanded || undefined} aria-hidden="true">›</span>}
        </span>
      </>
    );
    return (
      <div
        className="m-trace-step m-subagent-step"
        data-kind="subagent"
        data-inline-glyph="true"
        data-status={progress?.status ?? step.status}
        data-open={expanded || undefined}
      >
        {canExpand ? (
          <button type="button" className="m-trace-row-btn" aria-expanded={expanded} onClick={handleToggle}>
            {head}
          </button>
        ) : (
          <div className="m-trace-row-static">{head}</div>
        )}
        {expanded && canExpand && (
          <div className="m-trace-step-sub m-subagent-body">
            {subSteps.length > 0 && (
              <ul className="m-subagent-steps">
                {subSteps.map((s) => (
                  <li key={s.id} className="m-subagent-subitem" data-status={s.status}>
                    <span className="m-subagent-submark" aria-hidden="true">
                      {s.status === "running" ? "●" : s.status === "failed" ? "×" : "✓"}
                    </span>
                    <span>{s.label}</span>
                  </li>
                ))}
              </ul>
            )}
            {subError && <div className="m-trace-err">{subError}</div>}
            {loadingDeferred && <div className="m-trace-sub">{tr("正在读取完整输出…", "Loading full output…")}</div>}
            {deferredError && <div className="m-trace-err">{deferredError}</div>}
            {!isSubRunning && fullOutput?.trim() && (
              <pre className="m-subagent-output">{fullOutput}</pre>
            )}
          </div>
        )}
      </div>
    );
  }

  const mediaOutcome = mediaMeta ? classifyMediaStepOutcome(step.status, mediaMeta, step.error) : undefined;
  const visibleStepImages = mediaMeta
    ? (step.images ?? []).filter((img) => img.kind !== "artifact")
    : (step.images ?? []);
  const hasImages = visibleStepImages.length > 0;
  const hasMediaStructuredInfo = Boolean(
    mediaMeta && (mediaMeta.promptText || mediaMeta.secondaryText || mediaMeta.warning || mediaMeta.jobId),
  );
  // Inline media beats stay a pure non-expandable 1-line strip; full prompt & raw params live in the execution drawer.
  const hasDetails = !inline && Boolean(
    hasImages
    || isDeferredTool
    || hasMediaStructuredInfo
    || effectiveOutput?.trim()
    || step.error?.trim()
    || (step.kind === "command" && step.command && step.command.includes("\n"))
    || (step.kind !== "command" && step.kind !== "file_change" && effectiveInput?.trim()),
  );
  const dur = stepDurationShort(step);
  const statusGlyph = step.status === "running" ? "…" : step.status === "failed" ? "×" : "✓";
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
  const rowStatus = mediaMeta
    ? (isMediaFailed ? "failed" : isMediaWarnState ? "completed" : step.status)
    : step.status;
  const inlineMediaError = inline && isMediaFailed ? step.error?.trim() : undefined;
  const isPreviewPrompt = Boolean(isDeferredTool && deferredDetail === undefined);
  const shortJobId = mediaMeta?.jobId
    ? (mediaMeta.jobId.length > 18 ? `${mediaMeta.jobId.slice(0, 18)}…` : mediaMeta.jobId)
    : undefined;
  const pillProviderPrefix = mediaMeta?.badgeProvider?.trim();
  const pillModelText = mediaMeta && pillProviderPrefix
    ? (mediaMeta.modelLabel
      ?? (mediaMeta.modelBadge.startsWith(`${pillProviderPrefix} · `)
        ? mediaMeta.modelBadge.slice(pillProviderPrefix.length + 3)
        : undefined))
    : undefined;

  const handleCopyPrompt = () => {
    if (!mediaMeta?.promptText || (isPreviewPrompt && loadingDeferred)) return;
    const writePromise = typeof navigator !== "undefined" && navigator.clipboard?.writeText
      ? navigator.clipboard.writeText(mediaMeta.promptText)
      : Promise.reject(new Error("Clipboard unavailable"));
    void writePromise.then(() => {
      if (!mountedRef.current) return;
      setCopyState("copied");
      if (copyTimerRef.current !== null && typeof window !== "undefined") window.clearTimeout(copyTimerRef.current);
      if (typeof window !== "undefined") copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), 1600);
    }).catch(() => {
      if (!mountedRef.current) return;
      setCopyState("failed");
      if (copyTimerRef.current !== null && typeof window !== "undefined") window.clearTimeout(copyTimerRef.current);
      if (typeof window !== "undefined") copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), 2200);
    });
  };

  const rowInner = (
    <>
      <span
        className={`m-trace-glyph${mediaMeta ? " m-media-glyph" : ""}${rowStatus === "failed" ? " is-danger" : ""}`}
        data-media-kind={mediaMeta?.kind}
        aria-hidden="true"
      >
        {mediaMeta ? <MobileMediaGlyph kind={mediaMeta.kind} /> : statusGlyph}
      </span>
      <span className="m-trace-tool-main">
        <span className="m-trace-tool-name" data-mono={step.kind === "command" || undefined}>
          {step.kind === "command" ? `$ ${step.title}` : step.title}
        </span>
        {mediaMeta && (
          <span
            className="m-media-pill"
            data-media-kind={mediaMeta.kind}
            data-provider={mediaMeta.provider}
            title={mediaMeta.providerLabel}
          >
            <span className="m-media-pill-icon" aria-hidden="true">
              <MediaModelIcon meta={mediaMeta} size={11} />
            </span>
            <span className="m-media-pill-text">
              {pillProviderPrefix && pillModelText ? (
                <>
                  <span className="m-media-pill-provider">{pillProviderPrefix}</span>
                  <span className="m-media-pill-sep" aria-hidden="true">·</span>
                  <span className="m-media-pill-model">{pillModelText}</span>
                </>
              ) : (
                <span className="m-media-pill-model">{mediaMeta.modelBadge}</span>
              )}
            </span>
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
  const inputFormatted = !inline && expanded && showRawPayloads && step.kind !== "command" && step.kind !== "file_change"
    ? formatPrettyJson(effectiveInput)
    : { text: "", isJson: false };
  const outputFormatted = !inline && expanded && showRawPayloads ? formatPrettyJson(effectiveOutput) : { text: "", isJson: false };
  const showSubtitle = Boolean(step.subtitle && !(inline && mediaMeta));
  const hasSubBlock = Boolean(
    showSubtitle
    || (step.kind === "file_change" && step.files && step.files.length > 0)
    || (!inline && expanded && (hasImages || hasDetails)),
  );

  return (
    <div
      className="m-trace-step"
      data-kind={step.kind}
      data-inline-glyph="true"
      data-media-kind={mediaMeta?.kind}
      data-status={rowStatus}
    >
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

      {inlineMediaError && (
        <p className="m-media-inline-error" role="status">{inlineMediaError}</p>
      )}

      {hasSubBlock && (
        <div className="m-trace-step-sub">
          {showSubtitle && <div className="m-trace-sub">{step.subtitle}</div>}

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

          {!inline && expanded && hasImages && (
            <div className="m-trace-images">
              {visibleStepImages.map((img, idx) => (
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

          {!inline && expanded && hasDetails && (
            <div className="m-trace-io">
              {mediaMeta && (
                <div className="m-media-details">
                  {mediaMeta.promptText && (
                    <div className="m-media-prompt-block">
                      <div className="m-media-prompt-head">
                        <span className="m-media-prompt-label">{mediaMeta.promptLabel ?? tr("提示词", "Prompt")}</span>
                        <button
                          type="button"
                          className="m-dock-link-btn m-media-copy-btn"
                          disabled={Boolean(isPreviewPrompt && loadingDeferred)}
                          data-copied={copyState === "copied" || undefined}
                          data-copy-error={copyState === "failed" || undefined}
                          onClick={handleCopyPrompt}
                        >
                          <span aria-live="polite">
                            {isPreviewPrompt && loadingDeferred
                              ? tr("加载全文中…", "Loading…")
                              : copyState === "copied"
                                ? (isPreviewPrompt ? tr("已复制摘要", "Preview copied") : tr("已复制", "Copied"))
                                : copyState === "failed"
                                  ? tr("复制失败", "Copy failed")
                                  : (isPreviewPrompt ? tr("复制摘要", "Copy preview") : tr("复制", "Copy"))}
                          </span>
                        </button>
                      </div>
                      <div className="m-media-prompt">{mediaMeta.promptText}</div>
                    </div>
                  )}
                  {mediaMeta.secondaryText && (
                    <div className="m-media-prompt-block">
                      <span className="m-media-prompt-label">{mediaMeta.secondaryLabel ?? tr("附加说明", "Details")}</span>
                      <div className="m-media-prompt">{mediaMeta.secondaryText}</div>
                    </div>
                  )}
                  {mediaMeta.warning && (
                    <p className="m-media-warning" role="note">{mediaMeta.warning}</p>
                  )}
                  {(hasRawMediaPayload || shortJobId) && (
                    <div className="m-media-raw-bar">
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
                      {shortJobId && (
                        <span className="m-media-job-id" title={mediaMeta.jobId}>
                          {hasRawMediaPayload && hasMediaStructuredInfo ? "· " : ""}#{shortJobId}
                        </span>
                      )}
                    </div>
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
                <div className="m-trace-err">{step.error.trim()}</div>
              )}
            </div>
          )}
        </div>
      )}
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
  traceDigest,
  approvals,
  status,
  phase,
  createdAt,
  updatedAt,
  durationMs,
  runtimeKind,
  runtimeProviderId,
  model,
  usage,
  workstationOnline = true,
  presentation = "sheet",
  plannedSubtasks,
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

  const runningSig = `${count ?? ""}:${updatedAt ?? ""}`;
  const prevRunningSigRef = useRef(runningSig);
  useEffect(() => {
    if (prevRunningSigRef.current === runningSig) return;
    prevRunningSigRef.current = runningSig;
    if (!openRef.current || !isRunning || count === undefined) return;
    if (count > 0) {
      void load(true);
    } else {
      setTrace(undefined);
    }
  }, [runningSig, count, isRunning, load]);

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

  const nativeEngineLabel = useMemo(
    () => (typeof resolveNativeMediaEngineLabel === "function"
      ? resolveNativeMediaEngineLabel({ runtimeProviderId, runtimeKind })
      : undefined),
    [runtimeProviderId, runtimeKind],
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
    ...(runtimeKind ? { runtimeKind } : {}),
    ...(runtimeProviderId ? { runtimeProviderId } : {}),
    ...(model ? { runtimeModel: model } : {}),
    ...(usage ? { usage } : {}),
    artifacts: [],
  }), [runId, scope, status, phase, createdAt, updatedAt, durationMs, effectiveTools, effectiveThinking, effectiveCliLogCount, runtimeKind, runtimeProviderId, model, usage]);

  const parsedTrace = useMemo(
    () => buildRunExecutionTrace(syntheticRun, undefined, undefined, { approvals: resolvedApprovals, translate: tr, nativeEngineLabel }),
    [syntheticRun, resolvedApprovals, tr, nativeEngineLabel],
  );

  const visibleSteps = useMemo(
    () => parsedTrace.steps.filter((s) => !(s.kind === "thinking" && !s.detail?.trim())),
    [parsedTrace.steps],
  );

  const pagedMediaSteps = useMemo(() => {
    if (!mediaTools?.length) return [];
    const mediaRun: Run = { ...syntheticRun, tools: [...mediaTools], thinking: [], cliLogCount: 0 };
    return buildRunExecutionTrace(mediaRun, undefined, undefined, { disableLogStepFallback: true, translate: tr, nativeEngineLabel })
      .steps.filter((s) => s.kind === "media_gen");
  }, [mediaTools, syntheticRun, tr, nativeEngineLabel]);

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
      const totalTokens = resolveUsageBreakdown(u, runtimeProviderId ?? (runtimeKind === "builtin_api" ? "keyline" : undefined)).effectiveTotalTokens;
      if (totalTokens > 0) items.push(`${formatCompactTokens(totalTokens)} tok`);
      if (typeof u.costUsd === "number" && u.costUsd > 0) {
        items.push(u.costUsd < 0.01 ? `$${u.costUsd.toFixed(4)}` : `$${u.costUsd.toFixed(2)}`);
      }
    }
    return items;
  }, [parsedTrace.model, parsedTrace.usage, model, usage, durationMs, syntheticRun, runtimeProviderId, runtimeKind, tr]);

  if (total === 0 && effectiveCliLogCount === 0 && statsItems.length === 0 && inlineMediaSteps.length === 0 && !plannedSubtasks) {
    return children ? children({}) : null;
  }

  const isSheetMode = presentation === "sheet";
  const digestLabel = !isRunning ? summarizeRunTraceDigest(traceDigest, tr) : traceDigest?.activeLabel;
  const summaryLabel = visibleSteps.length > 0 && (count === undefined || trace !== undefined)
    ? summarizeExecutionTrace(syntheticRun, parsedTrace, undefined, { includeDuration: false, translate: tr })
    : (digestLabel
      ?? (total > 0
        ? tr("查看执行过程 ({n})", "View execution details ({n})", { n: total })
        : tr("查看执行过程", "View execution details")));
  const label = isSheetMode
    ? summaryLabel
    : (open ? tr("收起执行过程", "Hide execution details") : summaryLabel);

  const trigger = (
    <button
      type="button"
      className={!isSheetMode && children ? "m-trace-toggle is-inline" : "m-trace-toggle"}
      aria-label={label}
      aria-haspopup={isSheetMode ? "dialog" : undefined}
      aria-expanded={open}
      aria-controls={!isSheetMode && open ? detailId : undefined}
      data-running={isRunning || undefined}
      onClick={() => {
        const nextOpen = !open;
        setOpen(nextOpen);
        if (nextOpen && count !== undefined && (isRunning || trace === undefined)) {
          void load(false);
        }
      }}
    >
      {isRunning ? (
        <span className="m-autowork-dot" aria-hidden="true" />
      ) : (
        <svg className="m-trace-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M6.5 4h6.75M6.5 8h6.75M6.5 12h6.75" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          <circle cx="3" cy="4" r="0.9" fill="currentColor" />
          <circle cx="3" cy="8" r="0.9" fill="currentColor" />
          <circle cx="3" cy="12" r="0.9" fill="currentColor" />
        </svg>
      )}
      <span className="m-trace-label">{label}</span>
      {isSheetMode && <span className="m-sys-notice-chev" aria-hidden="true">›</span>}
    </button>
  );

  const traceBody = open ? (
    <div className={isSheetMode ? "m-trace-box is-sheet" : "m-trace-box"} id={detailId}>
      {!isSheetMode && statsItems.length > 0 && (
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
          nativeEngineLabel={nativeEngineLabel}
          workstationOnline={workstationOnline}
          onPreviewArtifact={onPreviewArtifact}
          onPreviewToolImage={onPreviewToolImage}
        />
      ))}
      {plannedSubtasks}
      {effectiveCliLogCount > 0 && (
        <div className="m-trace-step">
          <span className="m-trace-glyph" aria-hidden="true">≡</span>
          <span className="m-trace-sub">{tr("{n} 条运行日志", "{n} run log entries", { n: effectiveCliLogCount })}</span>
        </div>
      )}
    </div>
  ) : null;

  const inlineMediaNode = inlineMediaSteps.length > 0 ? (
    <div className="m-media-beats" aria-label={tr("媒体生成记录", "Media generations")}>
      {inlineMediaSteps.map((step) => (
        <MobileTraceStepRow
          key={`inline:${step.id}`}
          runId={runId}
          step={step}
          nativeEngineLabel={nativeEngineLabel}
          inline
          workstationOnline={workstationOnline}
          onPreviewArtifact={onPreviewArtifact}
          onPreviewToolImage={onPreviewToolImage}
        />
      ))}
    </div>
  ) : null;

  const sheetSubtitle = statsItems.length > 0 ? (
    <div className="m-trace-stats" aria-label={tr("模型与耗时统计", "Model and timing stats")}>
      {statsItems.map((item, idx) => (
        <span key={idx} className="m-trace-stat-pill">{item}</span>
      ))}
    </div>
  ) : undefined;

  const detail = isSheetMode ? (
    <>
      {inlineMediaNode}
      <MobileBottomSheet
        open={open}
        tall
        title={tr("执行过程", "Execution Trace")}
        subtitle={sheetSubtitle}
        onClose={() => setOpen(false)}
      >
        {traceBody}
      </MobileBottomSheet>
    </>
  ) : (
    open ? traceBody : inlineMediaNode
  );

  return children ? children({ trigger, detail }) : <div>{trigger}{detail}</div>;
}

export function MobileAssistantMessage({
  author,
  fallbackSubtitle,
  time,
  trace,
  replyAt,
  children,
}: {
  author: ReactNode;
  fallbackSubtitle?: ReactNode;
  time?: ReactNode;
  trace?: MobileTraceProps;
  replyAt?: number;
  children: ReactNode;
}) {
  const hasTime = Boolean(time && String(time).trim().length > 0);
  return (
    <MobileExecutionTrace key={trace?.runId} {...trace}>
      {({ trigger, detail }) => (
        <div className="m-msg-row is-assistant" data-stream-role="assistant" data-reply-at={replyAt}>
          <div className="m-msg-meta is-turn-head">
            {author}
            {trigger ? (
              <span className="m-msg-head-trace">{trigger}</span>
            ) : fallbackSubtitle ? (
              <span className="m-msg-head-sub">{fallbackSubtitle}</span>
            ) : null}
          </div>
          <div className="m-bubble-assistant">
            {detail}
            {children}
          </div>
          {hasTime && <div className="m-message-foot"><time>{time}</time></div>}
        </div>
      )}
    </MobileExecutionTrace>
  );
}
