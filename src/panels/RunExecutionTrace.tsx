import { invoke } from "@tauri-apps/api/core";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ConversationPagesContext } from "./conversation-pages";
import { Button, Modal } from "../../packages/ui/index.js";
import type { ApprovalRequest, Artifact, Run, RunTrace, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import {
  buildRunExecutionTrace,
  classifyMediaStepOutcome,
  filterThinkingForSegmentWindow,
  filterToolsForSegmentWindow,
  formatCompactTokens,
  formatElapsedDuration,
  hasMeaningfulExecutionSteps,
  parseMediaToolStep,
  parseSubagentProgressPayload,
  resolveNativeMediaEngineLabel,
  resolveUsageBreakdown,
  stripAnsi,
  summarizeExecutionTrace,
  summarizeRunTraceDigest,
  type ExecutionStep,
  type ExecutionStepImage,
  type ExecutionStepKind,
  type FileChangeItem,
  type MediaStepCategory,
  type MediaStepMetadata,
  type SubagentProgressPayload,
} from "../../packages/agent/execution-trace.ts";
import { copyTextToClipboard } from "../shared/clipboard-text.ts";
import { MediaModelIcon } from "../shared/MediaModelIcon";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import {
  AgentArtifactPreview,
  FileTypeIcon,
  ToolImagePreview,
  useMediaStreamSource,
  type AgentArtifactFile,
} from "./AgentArtifactPreview";
import {
  artifactStreamUrl,
  readAgentArtifactBlob,
  readToolImageBlob,
  toolImageStreamUrl,
  type ToolImageTarget,
} from "./agent-image";
import { getAgentToolPresentation } from "./agent-tool-presentation";
import type { CliLogEntry } from "./PaperclipViews";
import { useI18n } from "../shared/i18n";

export function CopyActionIcon({ copied }: { copied: boolean }) {
  if (copied) {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.2 8.4 6.5 11.7 13 4.8" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.6" />
      <path d="M10.5 5.5V4.1A1.6 1.6 0 0 0 8.9 2.5H4.1A1.6 1.6 0 0 0 2.5 4.1v4.8a1.6 1.6 0 0 0 1.6 1.6h1.4" />
    </svg>
  );
}

export interface RunExecutionTraceProps {
  run: Run;
  matterTaskId?: string;
  provider?: RuntimeProviderRecord;
  cliLogs?: CliLogEntry[];
  finalReplyText?: string;
  hasVisibleReply?: boolean;
  onLoadLogs?: (runId: string) => void;
  onOpenLink: (url: string) => void;
  /** Only enabled in Task X-Ray / Inspector drawers where raw diagnostic logs are useful */
  showDiagnostics?: boolean;
  /**
   * When true, do not reconstruct execution steps from raw CLI logs if structured tools/thinking
   * are empty (used when earlier steps of this run are already shown in prior interleaved slices).
   */
  disableLogStepFallback?: boolean;
  /**
   * Optional inline header prefix (e.g. avatar + agent name).
   * When provided, live status and the trace toggle render inline after it
   * on a single header row, with any expanded step rail directly beneath.
   */
  headerLeading?: ReactNode;
  plannedSubtasks?: ReactNode;
  revealPlannedSubtasks?: boolean;
  onPreviewArtifact?: (artifact: AgentArtifactFile) => void;
  onPreviewToolImage?: (target: ToolImageTarget) => void;
  /** Resolved in-run permission/capability/secret approvals folded chronologically into this trace. */
  approvals?: readonly ApprovalRequest[];
}

function MediaCategoryGlyph({ kind }: { kind: MediaStepCategory }) {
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

function StepGlyph({ kind, mediaKind }: { kind: ExecutionStepKind; mediaKind?: MediaStepCategory }) {
  switch (kind) {
    case "media_gen":
      return <MediaCategoryGlyph kind={mediaKind ?? "image"} />;
    case "subagent":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="5" cy="4.2" r="2.1" />
          <circle cx="11.4" cy="11.8" r="2.1" />
          <path d="M5 6.3v1.6a2 2 0 0 0 2 2h2.3" />
        </svg>
      );
    case "thinking":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="3.6" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="12.4" cy="8" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      );
    case "command":
    case "terminal":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m3.8 5.2 3 2.8-3 2.8" />
          <path d="M8.5 11h3.7" />
        </svg>
      );
    case "file_change":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 2.5H4.8A1.3 1.3 0 0 0 3.5 3.8v8.4a1.3 1.3 0 0 0 1.3 1.3h6.4a1.3 1.3 0 0 0 1.3-1.3V5.5L9.5 2.5Z" />
          <path d="M9.5 2.5v3h3" />
          <path d="M6.4 9.6h3.2M8 8v3.2" />
        </svg>
      );
    case "file_read":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 2.5H4.8A1.3 1.3 0 0 0 3.5 3.8v8.4a1.3 1.3 0 0 0 1.3 1.3h6.4a1.3 1.3 0 0 0 1.3-1.3V5.5L9.5 2.5Z" />
          <path d="M6 8.3h4M6 10.7h2.5" />
        </svg>
      );
    case "image_view":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.2" y="3" width="11.6" height="10" rx="1.8" />
          <circle cx="5.7" cy="6.3" r="1.05" fill="currentColor" stroke="none" />
          <path d="m2.9 11.4 3-3 2.3 2.2 1.9-1.9 3 2.7" />
        </svg>
      );
    case "web_search":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="7.2" cy="7.2" r="4" />
          <path d="m10.3 10.3 3 3" />
        </svg>
      );
    case "plan":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.8 4.4h6M6.8 8h6M6.8 11.6h6" />
          <path d="m2.8 4.4 1 1 1.6-1.7M2.8 8l1 1 1.6-1.7M3.4 11.6h.8" />
        </svg>
      );
    case "mcp":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 3v2.9M10 3v2.9M4.5 5.9h7v1.6a3.5 3.5 0 0 1-7 0V5.9ZM8 11v2.2" />
        </svg>
      );
    case "approval":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 13 4.3v3.4c0 3-2.1 5.3-5 6.1-2.9-.8-5-3.1-5-6.1V4.3L8 2.2Z" />
          <path d="m5.8 8.1 1.5 1.5 3-3.1" />
        </svg>
      );
    case "error":
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.3" />
          <path d="M8 5.2v3.1M8 10.7v.1" />
        </svg>
      );
    default:
      return (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.8 2.8a3.1 3.1 0 0 0-4 4.1L2.9 9.8a1.5 1.5 0 0 0 2.2 2.2l2.9-2.9a3.1 3.1 0 0 0 4.1-4l-1.8 1.8-2.1-.6-.6-2.1 2.2-1.4Z" />
        </svg>
      );
  }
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

function fileChangeSymbol(kind: FileChangeItem["kind"]): { symbol: string; tone: string } {
  switch (kind) {
    case "add": return { symbol: "+", tone: "add" };
    case "delete": return { symbol: "−", tone: "delete" };
    case "rename": return { symbol: "→", tone: "update" };
    default: return { symbol: "~", tone: "update" };
  }
}

function stepDurationShort(step: ExecutionStep, nowMs?: number, fallbackStartMs?: number): string | undefined {
  const start = step.startedAt ?? (step.status === "running" ? fallbackStartMs : undefined);
  const end = step.status === "running" ? nowMs : step.finishedAt;
  if (start === undefined || end === undefined) return undefined;
  const secs = Math.floor(Math.max(0, end - start) / 1000);
  if (secs < 1) return undefined;
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${secs % 60}s`;
}

function tryParseJsonRecordLocal(raw?: string): Record<string, unknown> | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function MediaModelBadge({ meta }: { meta: MediaStepMetadata }) {
  const providerPrefix = meta.badgeProvider?.trim();
  const splitModelText = providerPrefix
    ? (meta.modelLabel
      ?? (meta.modelBadge.startsWith(`${providerPrefix} · `)
        ? meta.modelBadge.slice(providerPrefix.length + 3)
        : undefined))
    : undefined;
  return (
    <span
      className="pp-media-pill"
      data-media-kind={meta.kind}
      data-provider={meta.provider}
      title={meta.providerLabel}
    >
      <span className="pp-media-pill-icon" aria-hidden="true">
        <MediaModelIcon meta={meta} size={12} />
      </span>
      <span className="pp-media-pill-text">
        {providerPrefix && splitModelText ? (
          <>
            <span className="pp-media-pill-provider">{providerPrefix}</span>
            <span className="pp-media-pill-sep" aria-hidden="true">·</span>
            <span className="pp-media-pill-model">{splitModelText}</span>
          </>
        ) : (
          <span className="pp-media-pill-model">{meta.modelBadge}</span>
        )}
      </span>
    </span>
  );
}

function MediaGenDetails({
  runId,
  step,
  meta,
  effectiveInput,
  effectiveOutput,
  isPreviewPrompt,
  loadingDeferred,
  deferredError,
  onRetryDeferred,
  onOpenArtifact,
  onOpenToolImage,
}: {
  runId: string;
  step: ExecutionStep;
  meta: MediaStepMetadata;
  effectiveInput?: string;
  effectiveOutput?: string;
  isPreviewPrompt?: boolean;
  loadingDeferred: boolean;
  deferredError?: string;
  onRetryDeferred: () => void;
  onOpenArtifact: (artifact: AgentArtifactFile) => void;
  onOpenToolImage: (target: ToolImageTarget) => void;
}) {
  const { tr } = useI18n();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [showRaw, setShowRaw] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopyPrompt = () => {
    if (!meta.promptText || (isPreviewPrompt && loadingDeferred)) return;
    const writePromise = typeof copyTextToClipboard === "function"
      ? copyTextToClipboard(meta.promptText)
      : (typeof navigator !== "undefined" && navigator.clipboard?.writeText
        ? navigator.clipboard.writeText(meta.promptText)
        : Promise.reject(new Error("Clipboard unavailable")));
    void writePromise.then(() => {
      setCopyState("copied");
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), 1600);
    }).catch(() => {
      setCopyState("failed");
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), 2200);
    });
  };

  const hasRawPayload = Boolean(effectiveInput?.trim() || effectiveOutput?.trim());
  // Native Keyline artifacts are already presented as first-class preview cards in the final reply;
  // only keep local non-artifact image paths (e.g. external CLI saved_path) here.
  const localImages: ExecutionStepImage[] = (step.images ?? []).filter((img) => img.kind !== "artifact");
  const shortJobId = meta.jobId
    ? (meta.jobId.length > 20 ? `${meta.jobId.slice(0, 20)}…` : meta.jobId)
    : undefined;

  return (
    <div className="pp-media-details" data-media-kind={meta.kind}>
      {meta.promptText && (
        <div className="pp-media-prompt-block">
          <div className="pp-media-prompt-head">
            <span className="pp-media-prompt-label">{meta.promptLabel ?? tr("提示词", "Prompt")}</span>
            <button
              type="button"
              className="pp-media-copy-btn"
              disabled={Boolean(isPreviewPrompt && loadingDeferred)}
              data-copied={copyState === "copied" || undefined}
              data-copy-error={copyState === "failed" || undefined}
              onClick={handleCopyPrompt}
            >
              <CopyActionIcon copied={copyState === "copied"} />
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
          <p className="pp-media-prompt-text">{meta.promptText}</p>
        </div>
      )}

      {meta.secondaryText && (
        <div className="pp-media-prompt-block">
          <div className="pp-media-prompt-head">
            <span className="pp-media-prompt-label">{meta.secondaryLabel ?? tr("附加说明", "Details")}</span>
          </div>
          <p className="pp-media-prompt-text">{meta.secondaryText}</p>
        </div>
      )}

      {meta.warning && (
        <p className="pp-media-warning" role="note">{meta.warning}</p>
      )}

      {loadingDeferred && (
        <div className="pp-trace-muted" role="status">{tr("正在读取生成详情…", "Loading generation details…")}</div>
      )}

      {deferredError && (
        <div className="pp-trace-output pp-trace-output-inline">
          <span>{deferredError}</span>
          <Button variant="text" size="small" onClick={onRetryDeferred}>{tr("重试", "Retry")}</Button>
        </div>
      )}

      {localImages.length > 0 && (
        <div className="pp-trace-images" data-count={localImages.length === 1 ? "1" : "many"}>
          {localImages.map((img, idx) => (
            <TraceStepImageThumb
              key={`${idx}-${img.artifactId ?? img.path ?? img.name}`}
              runId={runId}
              toolCallId={step.tool?.id}
              image={img}
              single={localImages.length === 1}
              onOpenArtifact={onOpenArtifact}
              onOpenToolImage={onOpenToolImage}
            />
          ))}
        </div>
      )}

      {step.error?.trim() && (
        <p className="pp-trace-err-text pp-media-detail-error">{step.error.trim()}</p>
      )}

      {(hasRawPayload || shortJobId) && (
        <div className="pp-media-raw-wrap">
          <div className="pp-media-raw-bar">
            {hasRawPayload && (
              <button
                type="button"
                className="pp-trace-more-btn"
                aria-expanded={showRaw}
                onClick={() => setShowRaw((prev) => !prev)}
              >
                {showRaw ? tr("收起原始参数", "Hide raw parameters") : tr("查看原始参数", "View raw parameters")}
              </button>
            )}
            {shortJobId && (
              <span className="pp-media-job-ref" title={meta.jobId}>
                {hasRawPayload ? "· " : ""}#{shortJobId}
              </span>
            )}
          </div>
          {showRaw && hasRawPayload && (
            <div className="pp-trace-output">
              {effectiveInput?.trim() && <pre className="pp-trace-pre pp-trace-pre-muted">{formatPrettyJson(effectiveInput)}</pre>}
              {effectiveOutput?.trim() && <pre className="pp-trace-pre">{formatPrettyJson(effectiveOutput)}</pre>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MediaStepItem({
  runId,
  step,
  nowMs,
  fallbackStartMs,
  nativeEngineLabel,
  inline = false,
  onOpenArtifact,
  onOpenToolImage,
}: {
  runId: string;
  step: ExecutionStep;
  nowMs?: number;
  fallbackStartMs?: number;
  nativeEngineLabel?: string;
  inline?: boolean;
  onOpenArtifact: (artifact: AgentArtifactFile) => void;
  onOpenToolImage: (target: ToolImageTarget) => void;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [deferredRead, setDeferredRead] = useState<{ input?: string; output: string } | { error: string } | undefined>();
  const [deferredRetryTick, setDeferredRetryTick] = useState(0);

  const isDeferredTool = Boolean(step.tool?.outputDeferred);
  const deferredKey = `${runId}:${step.tool?.id ?? ""}:${step.status}`;
  const latestDeferredKeyRef = useRef(deferredKey);
  latestDeferredKeyRef.current = deferredKey;
  const inFlightDeferredRef = useRef<{
    key: string;
    promise: Promise<{ input?: string; output: string }>;
  } | null>(null);
  const prevDeferredKeyRef = useRef(deferredKey);
  useEffect(() => {
    if (prevDeferredKeyRef.current !== deferredKey) {
      prevDeferredKeyRef.current = deferredKey;
      inFlightDeferredRef.current = null;
      setDeferredRead(undefined);
    }
  }, [deferredKey]);

  useEffect(() => {
    if (inline || !expanded || !isDeferredTool || !step.tool || deferredRead) return;
    let active = true;
    const reqKey = deferredKey;
    const toolCallId = step.tool.id;
    let inFlight = inFlightDeferredRef.current;
    if (!inFlight || inFlight.key !== reqKey) {
      const promise = invoke<{ input?: string; output: string }>("agent_tool_output", {
        runId,
        toolCallId,
      });
      inFlight = { key: reqKey, promise };
      inFlightDeferredRef.current = inFlight;
    }
    const tracked = inFlight;
    void tracked.promise.then(
      (result) => {
        if (inFlightDeferredRef.current === tracked) inFlightDeferredRef.current = null;
        if (active && latestDeferredKeyRef.current === reqKey) {
          setDeferredRead(result);
        }
      },
      (err) => {
        if (inFlightDeferredRef.current === tracked) inFlightDeferredRef.current = null;
        if (active && latestDeferredKeyRef.current === reqKey) {
          setDeferredRead({ error: err instanceof Error ? err.message : String(err) });
        }
      },
    );
    return () => { active = false; };
  }, [inline, expanded, isDeferredTool, step.tool, deferredRead, runId, deferredKey, deferredRetryTick]);

  const loadedInput = deferredRead && "output" in deferredRead ? deferredRead.input : undefined;
  const loadedOutput = deferredRead && "output" in deferredRead ? deferredRead.output : undefined;
  const effectiveInput = loadedInput !== undefined ? loadedInput : step.input;
  const effectiveOutput = loadedOutput !== undefined ? loadedOutput : step.output;

  const resolvedMeta = useMemo<MediaStepMetadata>(() => {
    if ((loadedInput !== undefined || loadedOutput !== undefined) && step.tool && typeof parseMediaToolStep === "function") {
      const reparsed = parseMediaToolStep(
        step.tool.name,
        tryParseJsonRecordLocal(effectiveInput) ?? effectiveInput,
        tryParseJsonRecordLocal(effectiveOutput) ?? effectiveOutput,
        step.status,
        tr,
        step.tool.label,
        nativeEngineLabel,
      );
      if (reparsed?.meta) return reparsed.meta;
    }
    return step.mediaMeta ?? {
      provider: "keyline",
      kind: "image",
      actionLabel: step.title,
      modelBadge: "Keyline",
      providerLabel: tr("由 Keyline 提供", "Provided by Keyline"),
      specs: [],
    };
  }, [loadedInput, loadedOutput, effectiveInput, effectiveOutput, step.mediaMeta, step.status, step.title, step.tool, tr, nativeEngineLabel]);

  const outcome = typeof classifyMediaStepOutcome === "function"
    ? classifyMediaStepOutcome(step.status, resolvedMeta, step.error)
    : (step.status === "failed" ? "failed" : step.status === "running" ? "running" : "delivered");
  const displayStatus = outcome === "failed"
    ? "failed"
    : (outcome === "poll_unavailable" || outcome === "auth_required" || outcome === "download_expired" || outcome === "not_found")
      ? "completed"
      : step.status;
  const duration = stepDurationShort(step, nowMs, fallbackStartMs);
  const compactSpecs = resolvedMeta.specs.slice(0, 3).join(" · ");
  const hasLocalImages = Boolean(step.images?.some((img) => img.kind !== "artifact"));
  // Inline media beats stay a pure non-expandable 1-line strip; full prompt & raw params live in the top execution trace.
  const hasDetails = !inline && Boolean(
    resolvedMeta.promptText
    || resolvedMeta.secondaryText
    || resolvedMeta.warning
    || resolvedMeta.jobId
    || hasLocalImages
    || effectiveInput?.trim()
    || effectiveOutput?.trim()
    || step.error?.trim()
    || isDeferredTool,
  );
  const queuedLabel = resolvedMeta.jobStatus === "in_progress" || resolvedMeta.jobStatus === "processing"
    ? tr("云端生成中", "Processing")
    : tr("排队中", "Queued");
  const inlineErrorText = inline && outcome === "failed" ? step.error?.trim() : undefined;

  const rowContent = (
    <>
      <span className="pp-trace-glyph pp-media-glyph" data-media-kind={resolvedMeta.kind} aria-hidden="true">
        <MediaCategoryGlyph kind={resolvedMeta.kind} />
      </span>
      <span className="pp-media-row-main">
        <span className="pp-media-row-title">{step.title}</span>
        <MediaModelBadge meta={resolvedMeta} />
      </span>
      <span className="pp-trace-row-meta pp-media-row-meta">
        {compactSpecs && <span className="pp-media-row-specs">{compactSpecs}</span>}
        {resolvedMeta.costLabel && outcome === "delivered" && (
          <span className="pp-media-row-cost">{resolvedMeta.costLabel}</span>
        )}
        {outcome === "running" && (
          <span className="pp-media-live-status" data-media-kind={resolvedMeta.kind}>
            {duration
              ? tr("生成中 · {elapsed}", "Generating · {elapsed}", { elapsed: duration })
              : tr("生成中…", "Generating…")}
          </span>
        )}
        {outcome === "queued" && (
          <span className="pp-media-live-status" data-media-kind={resolvedMeta.kind} data-queued="true">
            {queuedLabel}
          </span>
        )}
        {outcome === "poll_unavailable" && (
          <span className="pp-trace-state" data-tone="warn">{tr("暂不可查", "Unavailable")}</span>
        )}
        {outcome === "auth_required" && (
          <span className="pp-trace-state" data-tone="warn">{tr("需重新登录", "Sign in required")}</span>
        )}
        {outcome === "download_expired" && (
          <span className="pp-trace-state" data-tone="warn">{tr("取件已过期", "Expired")}</span>
        )}
        {outcome === "not_found" && (
          <span className="pp-trace-state" data-tone="warn">{tr("未找到任务", "Not found")}</span>
        )}
        {outcome === "failed" && (
          <span className="pp-trace-state" data-tone="failed">{tr("失败", "Failed")}</span>
        )}
        {duration && outcome !== "running" && <span className="pp-trace-dur">{duration}</span>}
        {hasDetails && (
          <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
        )}
      </span>
    </>
  );

  return (
    <li
      className={inline ? "pp-trace-item pp-media-beat" : "pp-trace-item pp-media-trace-item"}
      data-kind="media_gen"
      data-inline-glyph="true"
      data-media-kind={resolvedMeta.kind}
      data-status={displayStatus}
      data-outcome={outcome}
      data-open={(!inline && expanded) || undefined}
    >
      {hasDetails ? (
        <button
          type="button"
          className="pp-trace-row pp-trace-row-btn pp-media-row"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {rowContent}
        </button>
      ) : (
        <div className="pp-trace-row pp-media-row">{rowContent}</div>
      )}

      {inlineErrorText && (
        <p className="pp-media-inline-error" role="status">{inlineErrorText}</p>
      )}

      {!inline && expanded && hasDetails && (
        <div className="pp-trace-item-sub">
          <MediaGenDetails
            runId={runId}
            step={step}
            meta={resolvedMeta}
            effectiveInput={effectiveInput}
            effectiveOutput={effectiveOutput}
            isPreviewPrompt={Boolean(isDeferredTool && loadedInput === undefined)}
            loadingDeferred={Boolean(isDeferredTool && deferredRead === undefined)}
            deferredError={deferredRead && "error" in deferredRead ? deferredRead.error : undefined}
            onRetryDeferred={() => {
              inFlightDeferredRef.current = null;
              setDeferredRead(undefined);
              setDeferredRetryTick((n) => n + 1);
            }}
            onOpenArtifact={onOpenArtifact}
            onOpenToolImage={onOpenToolImage}
          />
        </div>
      )}
    </li>
  );
}

function SubagentStepItem({
  runId,
  step,
  nowMs,
  inMatterTimeline = false,
}: {
  runId: string;
  step: ExecutionStep;
  nowMs?: number;
  inMatterTimeline?: boolean;
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showOutput, setShowOutput] = useState(false);
  const [copied, setCopied] = useState(false);
  const [deferredRead, setDeferredRead] = useState<{ output: string } | { error: string } | undefined>();
  const loadingRef = useRef(false);

  const isDeferred = Boolean(step.tool?.outputDeferred);
  useEffect(() => {
    if ((!expanded && !showOutput) || !isDeferred || !step.tool || deferredRead || loadingRef.current) return;
    loadingRef.current = true;
    void (async () => {
      try {
        const res = await invoke<{ output: string }>("agent_tool_output", {
          runId,
          toolCallId: step.tool!.id,
        });
        setDeferredRead(res);
      } catch (err) {
        setDeferredRead({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        loadingRef.current = false;
      }
    })();
  }, [expanded, showOutput, isDeferred, step.tool, deferredRead, runId]);

  const progress = useMemo<SubagentProgressPayload | null>(() => {
    if (deferredRead && "output" in deferredRead) {
      const parsed = parseSubagentProgressPayload(deferredRead.output);
      if (parsed) return parsed;
    }
    return step.subagent ?? parseSubagentProgressPayload(step.tool?.output);
  }, [deferredRead, step.subagent, step.tool?.output]);

  const isAsyncMode = progress?.asyncMode === "async" || progress?.asyncMode === "detached";
  const dispatchedToTimeline = Boolean(inMatterTimeline && isAsyncMode);
  const isRunning = !dispatchedToTimeline
    && (progress?.status ?? step.status) === "running"
    && (Boolean(nowMs) || Boolean(isAsyncMode));
  const isFailed = (progress?.status ?? step.status) === "failed";
  const elapsedMs = isRunning && progress?.startedAt
    ? Math.max(0, (nowMs ?? Date.now()) - progress.startedAt)
    : (progress?.durationMs ?? (step.startedAt && step.finishedAt ? Math.max(0, step.finishedAt - step.startedAt) : undefined));
  const durationLabel = elapsedMs !== undefined && elapsedMs >= 500
    ? formatElapsedDuration(Math.max(1, Math.round(elapsedMs / 1000)), tr)
    : undefined;
  const providerStub = useMemo<RuntimeProviderRecord | undefined>(() => {
    if (!progress) return undefined;
    return {
      id: progress.providerId,
      name: progress.providerName,
      preset: (progress.providerPreset as RuntimeProviderRecord["preset"]) ?? undefined,
      kind: progress.executionPath === "in_process_pi" ? "acp_local" : "cli_process",
      command: "",
      available: true,
    } as RuntimeProviderRecord;
  }, [progress]);

  const steps = progress?.steps ?? [];
  const activeAction = isRunning ? (progress?.activeLabel ?? step.subtitle) : undefined;
  const finalOutput = progress?.output ?? (deferredRead && "output" in deferredRead && !parseSubagentProgressPayload(deferredRead.output) ? deferredRead.output : undefined);
  const errorText = progress?.error ?? step.error;
  const hasExpandable = dispatchedToTimeline
    ? Boolean(isFailed && (errorText?.trim() || steps.length > 0))
    : (steps.length > 0 || Boolean(finalOutput?.trim()) || Boolean(errorText?.trim()) || isDeferred);

  if (dispatchedToTimeline) {
    const receiptPrefix = progress?.asyncMode === "detached"
      ? tr("已转后台独立节点", "Detached to timeline node")
      : tr("已派发独立节点", "Dispatched to timeline node");
    const receiptFailedLabel = errorText && /取消/.test(errorText)
      ? tr("已取消", "Cancelled")
      : errorText && /重启|中断/.test(errorText)
        ? tr("已中断", "Interrupted")
        : tr("失败", "Failed");
    const receiptRow = (
      <>
        <span className="pp-trace-glyph pp-subagent-step-icon" aria-hidden="true">
          {providerStub ? <RuntimeEngineIcon provider={providerStub} size={13} /> : <StepGlyph kind="subagent" />}
        </span>
        <span className="pp-subagent-step-main">
          <span className="pp-subagent-step-title">{receiptPrefix} · {step.title}</span>
        </span>
        <span className="pp-trace-row-meta pp-subagent-step-meta">
          {isFailed && steps.length > 0 && (
            <span className="pp-subagent-step-count">{tr("{n} 步", "{n} steps", { n: steps.length })}</span>
          )}
          {isFailed ? (
            <span className="pp-trace-state" data-tone="failed">{receiptFailedLabel}</span>
          ) : (
            <span className="pp-subagent-step-count">
              {progress?.asyncMode === "detached"
                ? tr("已转独立节点", "Detached")
                : tr("见下方独立节点", "See node below")}
            </span>
          )}
          {hasExpandable && (
            <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
          )}
        </span>
      </>
    );
    return (
      <li
        className="pp-trace-item pp-subagent-step"
        data-kind="subagent"
        data-dispatched="true"
        data-inline-glyph="true"
        data-status={isFailed ? "failed" : "completed"}
        data-open={expanded || undefined}
      >
        {hasExpandable ? (
          <button
            type="button"
            className="pp-trace-row pp-trace-row-btn pp-subagent-step-row"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {receiptRow}
          </button>
        ) : (
          <div className="pp-trace-row pp-subagent-step-row">{receiptRow}</div>
        )}
        {expanded && hasExpandable && (
          <div className="pp-trace-item-sub pp-subagent-step-body">
            {steps.length > 0 && (
              <ul className="pp-subagent-step-list" role="list">
                {steps.map((sub) => {
                  const subMs = sub.finishedAt && sub.finishedAt >= sub.startedAt
                    ? sub.finishedAt - sub.startedAt
                    : undefined;
                  const subDur = subMs && subMs >= 1000
                    ? formatElapsedDuration(Math.max(1, Math.round(subMs / 1000)), tr)
                    : undefined;
                  return (
                    <li key={sub.id} className="pp-subagent-subitem" data-status={sub.status} data-kind={sub.kind}>
                      <span className="pp-subagent-subitem-mark" aria-hidden="true">
                        {sub.status === "running" ? "●" : sub.status === "failed" ? "×" : "✓"}
                      </span>
                      <span className="pp-subagent-subitem-label">{sub.label}</span>
                      {subDur && <span className="pp-subagent-subitem-dur">{subDur}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
            {errorText?.trim() && <div className="pp-trace-err-text">{errorText.trim()}</div>}
          </div>
        )}
      </li>
    );
  }

  const handleCopy = () => {
    if (!finalOutput?.trim()) return;
    void copyTextToClipboard(finalOutput).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    }).catch(() => {});
  };

  return (
    <li
      className="pp-trace-item pp-subagent-step"
      data-kind="subagent"
      data-inline-glyph="true"
      data-status={progress?.status ?? step.status}
      data-open={expanded || undefined}
    >
      {hasExpandable ? (
        <button
          type="button"
          className="pp-trace-row pp-trace-row-btn pp-subagent-step-row"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="pp-trace-glyph pp-subagent-step-icon" aria-hidden="true">
            {providerStub ? <RuntimeEngineIcon provider={providerStub} size={13} /> : <StepGlyph kind="subagent" />}
          </span>
          <span className="pp-subagent-step-main">
            <span className="pp-subagent-step-title">{step.title}</span>
            {activeAction && (
              <span className="pp-subagent-step-live-action" title={activeAction}>{activeAction}</span>
            )}
          </span>
          <span className="pp-trace-row-meta pp-subagent-step-meta">
            {progress?.asyncMode === "detached" && (
              <span className="pp-subagent-step-count">{tr("已转后台", "Detached")}</span>
            )}
            {progress?.asyncMode === "async" && (
              <span className="pp-subagent-step-count">{tr("后台节点", "Async")}</span>
            )}
            {!isRunning && steps.length > 0 && (
              <span className="pp-subagent-step-count">{tr("{n} 步", "{n} steps", { n: steps.length })}</span>
            )}
            {isRunning && (
              <span className="pp-subagent-step-state" data-tone="running">
                <span className="pp-subagent-step-dot" aria-hidden="true" />
                <span>{durationLabel ?? tr("执行中", "Running")}</span>
              </span>
            )}
            {isFailed && (
              <span className="pp-trace-state" data-tone="failed">{tr("失败", "Failed")}</span>
            )}
            {!isRunning && !isFailed && durationLabel && (
              <span className="pp-trace-dur">{durationLabel}</span>
            )}
            <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
          </span>
        </button>
      ) : (
        <div className="pp-trace-row pp-subagent-step-row">
          <span className="pp-trace-glyph pp-subagent-step-icon" aria-hidden="true">
            {providerStub ? <RuntimeEngineIcon provider={providerStub} size={13} /> : <StepGlyph kind="subagent" />}
          </span>
          <span className="pp-subagent-step-main">
            <span className="pp-subagent-step-title">{step.title}</span>
            {activeAction && <span className="pp-subagent-step-live-action">{activeAction}</span>}
          </span>
          <span className="pp-trace-row-meta pp-subagent-step-meta">
            {isRunning && (
              <span className="pp-subagent-step-state" data-tone="running">
                <span className="pp-subagent-step-dot" aria-hidden="true" />
                <span>{durationLabel ?? tr("执行中", "Running")}</span>
              </span>
            )}
          </span>
        </div>
      )}

      {expanded && hasExpandable && (
        <div className="pp-trace-item-sub pp-subagent-step-body">
          {steps.length > 0 && (
            <ul className="pp-subagent-step-list" role="list">
              {steps.map((sub) => {
                const subMs = sub.finishedAt && sub.finishedAt >= sub.startedAt
                  ? sub.finishedAt - sub.startedAt
                  : undefined;
                const subDur = subMs && subMs >= 1000
                  ? formatElapsedDuration(Math.max(1, Math.round(subMs / 1000)), tr)
                  : undefined;
                return (
                  <li key={sub.id} className="pp-subagent-subitem" data-status={sub.status} data-kind={sub.kind}>
                    <span className="pp-subagent-subitem-mark" aria-hidden="true">
                      {sub.status === "running" ? "●" : sub.status === "failed" ? "×" : "✓"}
                    </span>
                    <span className="pp-subagent-subitem-label">{sub.label}</span>
                    {subDur && <span className="pp-subagent-subitem-dur">{subDur}</span>}
                  </li>
                );
              })}
            </ul>
          )}

          {errorText && (
            <div className="pp-trace-err-text">{errorText}</div>
          )}

          {!isRunning && (finalOutput?.trim() || isDeferred) && (
            <div className="pp-subagent-output-wrap">
              <div className="pp-subagent-output-bar">
                <button
                  type="button"
                  className="pp-trace-more-btn"
                  onClick={() => setShowOutput((v) => !v)}
                >
                  {showOutput ? tr("收起完整输出", "Hide full output") : tr("查看完整输出", "View full output")}
                </button>
                {showOutput && finalOutput?.trim() && (
                  <button
                    type="button"
                    className="pp-subagent-copy-btn"
                    data-copied={copied || undefined}
                    title={copied ? tr("已复制", "Copied") : tr("复制输出", "Copy output")}
                    onClick={handleCopy}
                  >
                    <CopyActionIcon copied={copied} />
                  </button>
                )}
              </div>
              {showOutput && (
                isDeferred && deferredRead === undefined ? (
                  <div className="pp-trace-muted">{tr("正在读取完整输出…", "Loading full output…")}</div>
                ) : deferredRead && "error" in deferredRead ? (
                  <div className="pp-trace-err-text">{deferredRead.error}</div>
                ) : finalOutput?.trim() ? (
                  <pre className="pp-subagent-output-pre">{finalOutput}</pre>
                ) : null
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function TraceStepImageThumb({
  runId,
  toolCallId,
  image,
  single,
  onOpenArtifact,
  onOpenToolImage,
}: {
  runId: string;
  toolCallId?: string;
  image: ExecutionStepImage;
  single: boolean;
  onOpenArtifact(artifact: AgentArtifactFile): void;
  onOpenToolImage(target: ToolImageTarget): void;
}) {
  const { tr } = useI18n();
  const [loaded, setLoaded] = useState(false);
  const artifactMetaRef = useRef<AgentArtifactFile | null>(null);

  const isArtifact = image.kind === "artifact" && Boolean(image.artifactId);
  const toolTarget = useMemo<ToolImageTarget | null>(() => (
    !isArtifact && image.path
      ? {
          runId,
          ...(toolCallId ? { toolCallId } : {}),
          path: image.path,
          name: image.name,
          ...(image.mimeType ? { mimeType: image.mimeType } : {}),
        }
      : null
  ), [image.mimeType, image.name, image.path, isArtifact, runId, toolCallId]);

  const streamUrl = useMemo(() => {
    if (isArtifact && image.artifactId) {
      return artifactStreamUrl({ id: image.artifactId, name: image.name });
    }
    if (toolTarget) {
      return toolImageStreamUrl(toolTarget);
    }
    return "";
  }, [image.artifactId, image.name, isArtifact, toolTarget]);

  const sourceKey = isArtifact
    ? `trace-art:${image.artifactId}:${image.name}`
    : `trace-img:${runId}:${toolCallId ?? ""}:${image.path ?? image.name}`;

  const loadBlob = useCallback(async (signal: AbortSignal): Promise<Blob> => {
    if (isArtifact && image.artifactId) {
      let meta = artifactMetaRef.current;
      if (!meta) {
        meta = await invoke<Artifact>("agent_artifact_get", { id: image.artifactId });
        artifactMetaRef.current = meta;
      }
      return readAgentArtifactBlob(meta, signal);
    }
    if (toolTarget) {
      return readToolImageBlob(toolTarget, signal);
    }
    throw new Error(tr("无效的图片引用。", "Invalid image reference."));
  }, [image.artifactId, isArtifact, toolTarget, tr]);

  const { url, stage, handleMediaError } = useMediaStreamSource({
    sourceKey,
    streamUrl,
    loadBlob,
    enabled: Boolean(streamUrl),
  });

  const handleOpen = () => {
    if (isArtifact && image.artifactId) {
      const cached = artifactMetaRef.current;
      if (cached) {
        onOpenArtifact(cached);
        return;
      }
      void invoke<Artifact>("agent_artifact_get", { id: image.artifactId })
        .then((meta) => {
          artifactMetaRef.current = meta;
          onOpenArtifact(meta);
        })
        .catch(() => {
          onOpenArtifact({
            id: image.artifactId!,
            name: image.name,
            mimeType: image.mimeType || "image/png",
            size: 0,
          });
        });
      return;
    }
    if (toolTarget) {
      onOpenToolImage(toolTarget);
    }
  };

  if (stage === "failed") {
    return (
      <span className="pp-trace-image-missing" title={image.path || image.name}>
        <FileTypeIcon kind="image" />
        <span>{image.name}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="pp-trace-image-thumb"
      data-single={single || undefined}
      data-loaded={loaded || undefined}
      title={image.path
        ? tr("查看图片 {name} ({path})", "View image {name} ({path})", { name: image.name, path: image.path })
        : tr("查看图片 {name}", "View image {name}", { name: image.name })}
      aria-label={tr("放大预览图片 {name}", "Zoom image {name}", { name: image.name })}
      onClick={handleOpen}
    >
      {url ? (
        <img
          key={url}
          src={url}
          alt={image.name}
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={handleMediaError}
        />
      ) : (
        <span className="pp-trace-image-loading" role="status" aria-label={tr("正在加载图片", "Loading image")} />
      )}
      <span className="pp-trace-image-caption">{image.name}</span>
    </button>
  );
}

function TraceStepItem({
  runId,
  step,
  onOpenLink,
  onOpenArtifact,
  onOpenToolImage,
}: {
  runId: string;
  step: ExecutionStep;
  onOpenLink: (url: string) => void;
  onOpenArtifact: (artifact: AgentArtifactFile) => void;
  onOpenToolImage: (target: ToolImageTarget) => void;
}) {
  const { tr } = useI18n();
  const pages = useContext(ConversationPagesContext);
  const [expanded, setExpanded] = useState(false);
  const [deferredRead, setDeferredRead] = useState<{ output: string } | { error: string } | undefined>();
  const readingDeferred = useRef(false);

  const isDeferredTool = Boolean(step.tool?.outputDeferred);
  useEffect(() => {
    if (!expanded || !isDeferredTool || !step.tool || deferredRead || readingDeferred.current) return;
    readingDeferred.current = true;
    void (async () => {
      try {
        const result = pages?.readToolOutput
          ? await pages.readToolOutput(runId, step.tool!.id)
          : await invoke<{ output: string }>("agent_tool_output", {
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
  }, [expanded, isDeferredTool, pages, step.tool, deferredRead, runId]);

  const duration = stepDurationShort(step);

  // Quiet inline reasoning prose — no redundant "思考过程" header line
  if (step.kind === "thinking") {
    const text = step.detail?.trim() ?? "";
    if (!text) return null;
    const isLong = text.length > 160 || text.split(/\r?\n/).length > 2;
    return (
      <li className="pp-trace-item" data-kind="thinking" data-status={step.status}>
        <span className="pp-trace-glyph">
          <StepGlyph kind="thinking" />
        </span>
        <div className="pp-trace-item-body">
          <div className="pp-trace-thought-wrap">
            <p className="pp-trace-thought" data-clamped={(isLong && !expanded) || undefined}>
              {text}
            </p>
            {isLong && (
              <button
                type="button"
                className="pp-trace-more-btn"
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? tr("收起", "Collapse") : tr("展开", "Expand")}
              </button>
            )}
          </div>
        </div>
      </li>
    );
  }

  // Quiet inline plan / checklist
  if (step.kind === "plan" && step.planItems && step.planItems.length > 0) {
    return (
      <li className="pp-trace-item" data-kind="plan" data-status={step.status}>
        <span className="pp-trace-glyph">
          <StepGlyph kind="plan" />
        </span>
        <div className="pp-trace-item-body">
          <ul className="pp-trace-plan">
            {step.planItems.map((item, idx) => (
              <li key={`${idx}-${item.text}`} className="pp-trace-plan-row" data-state={item.status}>
                <span className="pp-trace-plan-mark" aria-hidden="true">
                  {item.status === "completed"
                    ? "✓"
                    : item.status === "in_progress"
                      ? "●"
                      : item.status === "blocked"
                        ? "!"
                        : item.status === "skipped"
                          ? "–"
                          : "○"}
                </span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
      </li>
    );
  }

  // Error step (only shown if non-redundant)
  if (step.kind === "error") {
    const msg = step.detail || step.error;
    if (!msg) return null;
    return (
      <li className="pp-trace-item" data-kind="error" data-status="failed">
        <span className="pp-trace-glyph">
          <StepGlyph kind="error" />
        </span>
        <div className="pp-trace-item-body">
          <div className="pp-trace-err-text">{msg}</div>
        </div>
      </li>
    );
  }

  // Folded runtime permission / approval audit step
  if (step.kind === "approval") {
    const approvalDetail = step.detail?.trim() ?? "";
    const approvalTone = step.approvalTone ?? (step.approvalStatus === "rejected" ? "error" : step.approvalStatus === "expired" ? "muted" : "ready");
    const approvalRowLabel = (
      <>
        <span className="pp-trace-glyph" aria-hidden="true">
          <StepGlyph kind="approval" />
        </span>
        <span className="pp-trace-row-text">{step.title}</span>
        <span className="pp-trace-row-meta">
          {step.approvalOutcome && (
            <span className="pp-trace-state" data-tone={approvalTone}>
              {step.approvalOutcome}
            </span>
          )}
          {approvalDetail && (
            <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
          )}
        </span>
      </>
    );
    return (
      <li
        className="pp-trace-item"
        data-kind="approval"
        data-inline-glyph="true"
        data-status={step.status}
        data-approval-tone={approvalTone}
      >
        {approvalDetail ? (
          <button
            type="button"
            className="pp-trace-row pp-trace-row-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {approvalRowLabel}
          </button>
        ) : (
          <div className="pp-trace-row">{approvalRowLabel}</div>
        )}
        {expanded && approvalDetail && (
          <div className="pp-trace-item-sub">
            <div className="pp-trace-approval-detail">{approvalDetail}</div>
          </div>
        )}
      </li>
    );
  }

  const hasRichWebSearch = step.kind === "web_search"
    && step.tool
    && step.tool.name === "web_search"
    && Boolean(step.tool.output || step.tool.outputDeferred);
  const hasDistinctCommandLabel = Boolean(
    step.kind === "command"
    && step.command
    && step.command.split(/\r?\n/)[0]!.trim() !== step.title.trim(),
  );
  const hasCommandDetail = Boolean(
    step.kind === "command"
    && step.command
    && (step.command.includes("\n") || hasDistinctCommandLabel),
  );
  const hasDetails = Boolean(
    hasRichWebSearch
    || (step.images && step.images.length > 0)
    || step.output?.trim()
    || step.error?.trim()
    || hasCommandDetail
    || (step.kind !== "command" && step.kind !== "file_change" && step.input?.trim()),
  );

  const rowLabel = (
    <>
      <span className="pp-trace-glyph" aria-hidden="true">
        <StepGlyph kind={step.kind} mediaKind={step.mediaMeta?.kind} />
      </span>
      <span className="pp-trace-row-text" data-mono={(step.kind === "command" && !hasDistinctCommandLabel) || undefined}>
        {step.kind === "command" && !hasDistinctCommandLabel && <span className="pp-trace-dollar" aria-hidden="true">$</span>}
        {step.title}
      </span>
      {step.subtitle && <span className="pp-trace-row-sub">{step.subtitle}</span>}
      <span className="pp-trace-row-meta">
        {step.status === "running" && <span className="pp-trace-state" data-tone="running">{tr("运行中", "Running")}</span>}
        {step.status === "failed" && (
          <span className="pp-trace-state" data-tone="failed">
            {step.exitCode !== undefined ? tr("退出 {code}", "Exit {code}", { code: step.exitCode }) : tr("失败", "Failed")}
          </span>
        )}
        {duration && step.status !== "running" && <span className="pp-trace-dur">{duration}</span>}
        {hasDetails && (
          <span className="pp-trace-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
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
          <div className="pp-trace-output">
            <Details
              tool={loadedOutput !== undefined ? { ...step.tool, output: loadedOutput } : step.tool}
              onOpenLink={onOpenLink}
            />
          </div>
        );
      } else if (deferredRead && "error" in deferredRead) {
        detailNode = (
          <div className="pp-trace-output pp-trace-output-inline">
            <span>{deferredRead.error}</span>
            <Button variant="text" size="small" onClick={() => setDeferredRead(undefined)}>{tr("重试", "Retry")}</Button>
          </div>
        );
      } else {
        detailNode = <div className="pp-trace-output pp-trace-muted">{tr("正在读取…", "Loading…")}</div>;
      }
    } else if (step.kind === "command" || step.kind === "terminal") {
      detailNode = (
        <div className="pp-trace-output">
          {step.command && (step.command.includes("\n") || hasDistinctCommandLabel) && (
            <pre className="pp-trace-pre pp-trace-pre-muted">{`$ ${step.command}`}</pre>
          )}
          {step.output?.trim() && <pre className="pp-trace-pre">{step.output.trim()}</pre>}
          {step.error?.trim() && (!step.output?.trim() || !step.output.includes(step.error)) && (
            <pre className="pp-trace-pre pp-trace-pre-err">{step.error.trim()}</pre>
          )}
        </div>
      );
    } else {
      const inputPretty = formatPrettyJson(step.input);
      const outputPretty = formatPrettyJson(step.output);
      detailNode = (
        <div className="pp-trace-output">
          {inputPretty && <pre className="pp-trace-pre pp-trace-pre-muted">{inputPretty}</pre>}
          {outputPretty && <pre className="pp-trace-pre">{outputPretty}</pre>}
          {step.error?.trim() && <pre className="pp-trace-pre pp-trace-pre-err">{step.error.trim()}</pre>}
        </div>
      );
    }
  }

  const hasSubContent = Boolean(
    (step.kind === "file_change" && step.files && step.files.length > 0)
    || (expanded && step.images && step.images.length > 0)
    || detailNode,
  );

  return (
    <li className="pp-trace-item" data-kind={step.kind} data-inline-glyph="true" data-status={step.status}>
      {hasDetails ? (
        <button
          type="button"
          className="pp-trace-row pp-trace-row-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {rowLabel}
        </button>
      ) : (
        <div className="pp-trace-row">{rowLabel}</div>
      )}

      {hasSubContent && (
        <div className="pp-trace-item-sub">
          {step.kind === "file_change" && step.files && step.files.length > 0 && (
            <div className="pp-trace-files">
              {step.files.map((f, idx) => {
                const mark = fileChangeSymbol(f.kind);
                return (
                  <span key={`${idx}-${f.path}`} className="pp-trace-file">
                    <span className="pp-trace-file-mark" data-tone={mark.tone}>{mark.symbol}</span>
                    <span>{f.path}</span>
                  </span>
                );
              })}
            </div>
          )}

          {expanded && step.images && step.images.length > 0 && (
            <div className="pp-trace-images" data-count={step.images.length === 1 ? "1" : "many"}>
              {step.images.map((img, idx) => (
                <TraceStepImageThumb
                  key={`${idx}-${img.artifactId ?? img.path ?? img.name}`}
                  runId={runId}
                  toolCallId={step.tool?.id}
                  image={img}
                  single={step.images!.length === 1}
                  onOpenArtifact={onOpenArtifact}
                  onOpenToolImage={onOpenToolImage}
                />
              ))}
            </div>
          )}

          {detailNode}
        </div>
      )}
    </li>
  );
}

export const RunExecutionTrace = memo(function RunExecutionTrace({
  run,
  matterTaskId,
  provider,
  cliLogs,
  finalReplyText,
  hasVisibleReply,
  onLoadLogs,
  onOpenLink,
  showDiagnostics = false,
  disableLogStepFallback = false,
  headerLeading,
  plannedSubtasks,
  revealPlannedSubtasks,
  onPreviewArtifact,
  onPreviewToolImage,
  approvals,
}: RunExecutionTraceProps) {
  const { tr } = useI18n();
  const running = run.status === "running";
  const hasReply = hasVisibleReply ?? Boolean(finalReplyText?.trim());
  const [now, setNow] = useState(Date.now);
  const [manualOpen, setManualOpen] = useState(false);
  const [showRawLogs, setShowRawLogs] = useState(false);
  const [localPreviewArtifact, setLocalPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [localPreviewToolImage, setLocalPreviewToolImage] = useState<ToolImageTarget | null>(null);
  const requestedLogsRef = useRef(false);
  const [deferred, setDeferred] = useState<{ key: string; detail: RunTrace | null }>();
  const [traceRequest, retryTraceRequest] = useState(0);
  const channelId = matterTaskId ? undefined : run.channelId;
  const pages = useContext(ConversationPagesContext);
  const canLoadTrace = Boolean((run.traceCount ?? 0) > 0 && (matterTaskId || (pages && channelId)));
  const traceKey = `${matterTaskId ?? channelId}:${run.id}:${run.status}`;
  const deferredDetail = deferred?.key === traceKey ? deferred.detail : undefined;
  const loadedTraceRef = useRef(deferred);
  loadedTraceRef.current = deferred;

  useEffect(() => {
    if (!manualOpen || !canLoadTrace) return;
    const scope = matterTaskId ? { taskId: matterTaskId } : channelId ? { channelId } : null;
    if (!scope) return;
    const cached = loadedTraceRef.current;
    if (!running && cached?.key === traceKey && cached.detail !== null) return;
    let mounted = true;
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const detail = pages
          ? await pages.readRunTrace(run.id, scope)
          : await invoke<RunTrace | null>("agent_workspace_rpc", {
              method: "run_trace", args: { runId: run.id, ...scope },
            });
        if (mounted) setDeferred({ key: traceKey, detail });
      } catch {
        if (mounted) setDeferred((previous) => previous?.key === traceKey ? previous : { key: traceKey, detail: null });
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = running ? window.setInterval(() => { if (!document.hidden) void load(); }, 2_000) : undefined;
    return () => {
      mounted = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [manualOpen, canLoadTrace, pages, run.id, running, matterTaskId, channelId, traceKey, traceRequest]);

  useEffect(() => {
    setManualOpen(false);
    setShowRawLogs(false);
    requestedLogsRef.current = false;
  }, [run.id]);

  const handleOpenArtifact = useCallback((artifact: AgentArtifactFile) => {
    if (onPreviewArtifact) {
      onPreviewArtifact(artifact);
    } else {
      setLocalPreviewArtifact(artifact);
    }
  }, [onPreviewArtifact]);

  const handleOpenToolImage = useCallback((target: ToolImageTarget) => {
    if (onPreviewToolImage) {
      onPreviewToolImage(target);
    } else {
      setLocalPreviewToolImage(target);
    }
  }, [onPreviewToolImage]);

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const isPriorSegment = Boolean(run.segmentWindow && !run.segmentWindow.isTail);
  const nativeEngineLabel = useMemo(
    () => (typeof resolveNativeMediaEngineLabel === "function"
      ? resolveNativeMediaEngineLabel({
          providerPreset: provider?.preset,
          providerName: provider?.name,
          runtimeProviderId: run.runtimeProviderId,
          runtimeKind: run.runtimeKind,
        })
      : undefined),
    [provider?.preset, provider?.name, run.runtimeProviderId, run.runtimeKind],
  );
  const trace = useMemo(() => {
    const scopedDeferred = deferredDetail && run.segmentWindow
      ? {
          ...deferredDetail,
          tools: filterToolsForSegmentWindow(deferredDetail.tools ?? [], run.segmentWindow),
          thinking: filterThinkingForSegmentWindow(deferredDetail.thinking ?? [], run.segmentWindow, run.status),
          ...(run.segmentWindow.isTail ? {} : { cliLogCount: 0 }),
        }
      : deferredDetail;
    const tracedRun = scopedDeferred
      ? { ...run, ...scopedDeferred }
      : (isPriorSegment && (run.cliLogCount ?? 0) > 0 ? { ...run, cliLogCount: 0 } : run);
    return buildRunExecutionTrace(
      tracedRun,
      isPriorSegment ? undefined : cliLogs,
      finalReplyText,
      { disableLogStepFallback, approvals, translate: tr, nativeEngineLabel },
    );
  }, [run, deferredDetail, isPriorSegment, cliLogs, finalReplyText, disableLogStepFallback, approvals, tr, nativeEngineLabel]);

  const hasActiveStep = useMemo(
    () => trace.steps.some((step) => step.status === "running"),
    [trace.steps],
  );
  const showLiveWorking = running && (!hasReply || hasActiveStep);
  const showAnsweringPulse = running && !showLiveWorking;
  const liveElapsedSeconds = running && run.createdAt !== undefined
    ? Math.max(0, Math.floor((now - run.createdAt) / 1000))
    : undefined;
  const liveElapsedLabel = liveElapsedSeconds !== undefined && liveElapsedSeconds >= 1
    ? formatElapsedDuration(liveElapsedSeconds, tr)
    : undefined;

  const isExternalRuntime = Boolean(run.runtimeKind && run.runtimeKind !== "builtin_api");

  // Silently hydrate persisted CLI logs for older runs that may contain tool/command steps
  // recorded before structured DB persistence; if none exist, nothing renders.
  const shouldHydrateHistorical = Boolean(
    !running
    && run.traceCount === undefined
    && !disableLogStepFallback
    && isExternalRuntime
    && cliLogs === undefined
    && run.tools.length === 0
    && !(run.thinking?.length),
  );

  useEffect(() => {
    if (!onLoadLogs || cliLogs !== undefined || requestedLogsRef.current) return;
    const hasLogsToFetch = isExternalRuntime || (run.cliLogCount ?? 0) > 0;
    if (!hasLogsToFetch) return;
    if (shouldHydrateHistorical || showRawLogs) {
      requestedLogsRef.current = true;
      onLoadLogs(run.id);
    }
  }, [onLoadLogs, cliLogs, isExternalRuntime, run.cliLogCount, run.id, shouldHydrateHistorical, showRawLogs]);

  const prevStatusRef = useRef(run.status);
  useEffect(() => {
    if (prevStatusRef.current === "running" && run.status !== "running") {
      requestedLogsRef.current = false;
    }
    prevStatusRef.current = run.status;
  }, [run.status]);

  const visibleSteps = useMemo(
    () => trace.steps.filter((step) => {
      if (step.kind === "error" && run.status === "failed" && !showDiagnostics) return false;
      if (step.kind === "thinking" && !step.detail?.trim()) return false;
      return true;
    }),
    [trace.steps, run.status, showDiagnostics],
  );

  const pagedMediaSteps = useMemo(() => {
    if (!run.mediaTools?.length) return [];
    const mediaOnlyRun: Run = { ...run, tools: run.mediaTools, thinking: [], cliLogCount: 0 };
    return buildRunExecutionTrace(mediaOnlyRun, undefined, undefined, {
      disableLogStepFallback: true,
      translate: tr,
      nativeEngineLabel,
    })
      .steps.filter((step) => step.kind === "media_gen");
  }, [run, tr, nativeEngineLabel]);

  const inlineMediaSteps = useMemo(() => {
    const fromVisible = visibleSteps.filter((step) => step.kind === "media_gen");
    return fromVisible.length > 0 ? fromVisible : pagedMediaSteps;
  }, [visibleSteps, pagedMediaSteps]);

  const meaningful = hasMeaningfulExecutionSteps(trace, run.status);
  const hasAccessibleRawLogs = !isPriorSegment && trace.hasRawLogs && Boolean(onLoadLogs || (cliLogs !== undefined && cliLogs.length > 0));
  const canExpand = canLoadTrace || visibleSteps.length > 0 || hasAccessibleRawLogs || Boolean(plannedSubtasks);
  const showTraceTrigger = showLiveWorking || Boolean(plannedSubtasks)
    || (canExpand && (showAnsweringPulse || (!running && (canLoadTrace || meaningful || hasAccessibleRawLogs))));
  const usageLabel = useMemo(() => {
    const u = run.usage;
    if (!u) return "";
    const total = resolveUsageBreakdown(u, provider?.preset ?? run.runtimeProviderId ?? (run.runtimeKind === "builtin_api" ? "keyline" : undefined)).effectiveTotalTokens;
    const parts: string[] = [];
    if (total > 0) parts.push(`${formatCompactTokens(total)} tok`);
    if (typeof u.costUsd === "number" && u.costUsd > 0) {
      parts.push(u.costUsd < 0.01 ? `$${u.costUsd.toFixed(4)}` : `$${u.costUsd.toFixed(2)}`);
    }
    return parts.join(" · ");
  }, [run.usage, provider?.preset, run.runtimeProviderId, run.runtimeKind]);

  const effectiveRunForSummary = showLiveWorking
    ? (run.phase === "answer" ? { ...run, phase: "thinking" as const } : run)
    : (running ? { ...run, phase: "answer" as const } : run);
  // In inline chat header, completed runs show elapsed duration in the footer and live answering
  // runs display their own ticking elapsed clock beside the disclosure button.
  const includeHeaderDuration = !headerLeading || showLiveWorking;
  const deferredDigestSummary = canLoadTrace && !running && !deferredDetail
    ? summarizeRunTraceDigest(run.traceDigest, tr)
    : undefined;
  const liveDeferredActiveSummary = showLiveWorking && !hasActiveStep && run.traceDigest?.activeLabel
    ? (includeHeaderDuration && liveElapsedLabel
        ? `${run.traceDigest.activeLabel} · ${liveElapsedLabel}`
        : `${run.traceDigest.activeLabel}…`)
    : undefined;
  const summaryText = showTraceTrigger
    ? (canLoadTrace && !running && !deferredDetail
        ? (deferredDigestSummary ?? tr("查看执行过程", "View execution trace"))
        : (liveDeferredActiveSummary
            ?? summarizeExecutionTrace(effectiveRunForSummary, trace, now, { includeDuration: includeHeaderDuration, translate: tr })))
    : "";
  useEffect(() => {
    if (revealPlannedSubtasks) setManualOpen(true);
  }, [revealPlannedSubtasks, run.id]);
  const open = showTraceTrigger && canExpand ? manualOpen : false;
  const rawLogLines = cliLogs ?? [];

  const handleToggleOpen = () => {
    const next = !open;
    setManualOpen(next);
    const deferredLogsOnly = run.traceCount === 0 && visibleSteps.length === 0 && hasAccessibleRawLogs;
    if (next && deferredLogsOnly) setShowRawLogs(true);
    if (next && (showDiagnostics || deferredLogsOnly) && onLoadLogs && cliLogs === undefined && hasAccessibleRawLogs) {
      requestedLogsRef.current = true;
      onLoadLogs(run.id);
    }
  };

  const railNode = open && canExpand ? (
    <div className="pp-trace-rail" role="region" aria-label={tr("运行记录", "Execution trace")} tabIndex={0}>
      {canLoadTrace && deferredDetail === undefined && (
        <div className="pp-trace-muted" role="status">{tr("正在读取执行过程…", "Loading execution trace…")}</div>
      )}
      {canLoadTrace && deferredDetail === null && (
        <button type="button" className="pp-trace-more-btn" onClick={() => {
          setDeferred(undefined);
          retryTraceRequest((attempt) => attempt + 1);
        }}>
          {tr("执行记录读取失败，点击重试", "Could not load execution trace. Click to retry.")}
        </button>
      )}
      {visibleSteps.length > 0 && (
        <ol className="pp-trace-list" role="list" aria-label={tr("执行步骤", "Execution steps")}>
          {visibleSteps.map((step) => (
            step.kind === "media_gen" ? (
              <MediaStepItem
                key={`${run.id}:${step.id}`}
                runId={run.id}
                step={step}
                nowMs={running ? now : undefined}
                fallbackStartMs={run.createdAt}
                nativeEngineLabel={nativeEngineLabel}
                onOpenArtifact={handleOpenArtifact}
                onOpenToolImage={handleOpenToolImage}
              />
            ) : step.kind === "subagent" ? (
              <SubagentStepItem
                key={`${run.id}:${step.id}`}
                runId={run.id}
                step={step}
                nowMs={running ? now : undefined}
                inMatterTimeline={Boolean(matterTaskId)}
              />
            ) : (
              <TraceStepItem
                key={step.id}
                runId={run.id}
                step={step}
                onOpenLink={onOpenLink}
                onOpenArtifact={handleOpenArtifact}
                onOpenToolImage={handleOpenToolImage}
              />
            )
          ))}
        </ol>
      )}

      {plannedSubtasks}

      {hasAccessibleRawLogs && (
        <div className="pp-trace-diag">
          <button
            type="button"
            className="pp-trace-more-btn"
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
              ? tr("收起原始日志", "Hide raw logs")
              : tr("查看原始日志 ({count})", "View raw logs ({count})", { count: trace.rawLogCount })}
          </button>
          {showRawLogs && (
            cliLogs === undefined ? (
              <div className="pp-trace-muted">{tr("正在读取…", "Loading…")}</div>
            ) : rawLogLines.length > 0 ? (
              <pre className="pp-trace-pre pp-trace-pre-muted">
                {rawLogLines.map((l) => `[${l.stream}] ${stripAnsi(l.line)}`).join("\n")}
              </pre>
            ) : null
          )}
        </div>
      )}
    </div>
  ) : null;

  const inlineMediaBeatsNode = !open && inlineMediaSteps.length > 0 ? (
    <ol className="pp-media-beats" role="list" aria-label={tr("媒体生成记录", "Media generations")}>
      {inlineMediaSteps.map((step) => (
        <MediaStepItem
          key={`${run.id}:${step.id}`}
          runId={run.id}
          step={step}
          nowMs={running ? now : undefined}
          fallbackStartMs={run.createdAt}
          nativeEngineLabel={nativeEngineLabel}
          inline
          onOpenArtifact={handleOpenArtifact}
          onOpenToolImage={handleOpenToolImage}
        />
      ))}
    </ol>
  ) : null;

  const localPreviewModalNode = (
    <>
      {localPreviewArtifact && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={localPreviewArtifact.name}
          onCancel={() => setLocalPreviewArtifact(null)}
        >
          <AgentArtifactPreview
            artifact={localPreviewArtifact}
            onClose={() => setLocalPreviewArtifact(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
      {localPreviewToolImage && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={localPreviewToolImage.name}
          onCancel={() => setLocalPreviewToolImage(null)}
        >
          <ToolImagePreview
            target={localPreviewToolImage}
            onClose={() => setLocalPreviewToolImage(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
    </>
  );

  if (headerLeading) {
    return (
      <div
        className="pp-trace pp-trace-with-header"
        data-open={open || undefined}
        data-running={running || undefined}
      >
        <div className="pp-assistant-header">
          {headerLeading}
          {showTraceTrigger && (
            canExpand ? (
              <button
                type="button"
                className="pp-trace-trigger"
                aria-expanded={open}
                onClick={handleToggleOpen}
              >
                {showLiveWorking && <span className="pp-trace-dot" aria-hidden="true" />}
                <span className="pp-trace-summary">{summaryText}</span>
                {!running && usageLabel && (
                  <span className="pp-trace-summary" style={{ opacity: 0.72 }}>· {usageLabel}</span>
                )}
                <span className="pp-trace-chev" data-open={open || undefined} aria-hidden="true">›</span>
              </button>
            ) : (
              <span className="pp-trace-live-inline" role="status" aria-live="polite">
                <span className="pp-trace-dot" aria-hidden="true" />
                <span className="pp-trace-live-text">{summaryText}</span>
              </span>
            )
          )}
          {showAnsweringPulse && (
            <span className="pp-trace-live-inline" role="status" aria-live="polite">
              <span className="pp-trace-dot" aria-hidden="true" />
              <span className="pp-trace-live-text">
                {liveElapsedLabel
                  ? tr("生成中 · {elapsed}", "Generating · {elapsed}", { elapsed: liveElapsedLabel })
                  : tr("生成中…", "Generating…")}
              </span>
            </span>
          )}
        </div>
        {inlineMediaBeatsNode}
        {railNode}
        {localPreviewModalNode}
      </div>
    );
  }

  // Standalone mode (Task X-Ray / Inspector): hide when nothing to display
  if (!showTraceTrigger && inlineMediaSteps.length === 0) {
    return null;
  }

  // Running with no real steps yet (and no reply text yet): plain non-expandable status line, no chevron
  if (showLiveWorking && !canExpand) {
    return (
      <div className="pp-trace pp-trace-live-only" role="status" aria-live="polite">
        <span className="pp-trace-dot" aria-hidden="true" />
        <span className="pp-trace-live-text">{summaryText}</span>
      </div>
    );
  }

  return (
    <div className="pp-trace" data-open={open || undefined} data-running={showLiveWorking || undefined}>
      {showTraceTrigger && (
        <button
          type="button"
          className="pp-trace-trigger"
          aria-expanded={open}
          onClick={handleToggleOpen}
        >
          {showLiveWorking && <span className="pp-trace-dot" aria-hidden="true" />}
          <span className="pp-trace-summary">{summaryText}</span>
          <span className="pp-trace-chev" data-open={open || undefined} aria-hidden="true">›</span>
        </button>
      )}
      {inlineMediaBeatsNode}
      {railNode}
      {localPreviewModalNode}
    </div>
  );
});
