import { invoke } from "@tauri-apps/api/core";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ConversationPagesContext } from "./conversation-pages";
import { Button, Modal } from "../../packages/ui/index.js";
import type { ApprovalRequest, Artifact, Run, RunTrace, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import {
  buildRunExecutionTrace,
  formatCompactTokens,
  formatElapsedDuration,
  hasMeaningfulExecutionSteps,
  stripAnsi,
  summarizeExecutionTrace,
  type ExecutionStep,
  type ExecutionStepImage,
  type ExecutionStepKind,
  type FileChangeItem,
} from "../../packages/agent/execution-trace.ts";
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
  onPreviewArtifact?: (artifact: AgentArtifactFile) => void;
  onPreviewToolImage?: (target: ToolImageTarget) => void;
  /** Resolved in-run permission/capability/secret approvals folded chronologically into this trace. */
  approvals?: readonly ApprovalRequest[];
}

function StepGlyph({ kind }: { kind: ExecutionStepKind }) {
  switch (kind) {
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

function stepDurationShort(step: ExecutionStep): string | undefined {
  if (step.startedAt === undefined || step.finishedAt === undefined) return undefined;
  const secs = Math.floor(Math.max(0, step.finishedAt - step.startedAt) / 1000);
  if (secs < 1) return undefined;
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${secs % 60}s`;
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
  const [expanded, setExpanded] = useState(false);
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
        data-status={step.status}
        data-approval-tone={approvalTone}
      >
        <span className="pp-trace-glyph">
          <StepGlyph kind="approval" />
        </span>
        <div className="pp-trace-item-body">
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
            <div className="pp-trace-approval-detail">{approvalDetail}</div>
          )}
        </div>
      </li>
    );
  }

  const hasRichWebSearch = step.kind === "web_search"
    && step.tool
    && step.tool.name === "web_search"
    && Boolean(step.tool.output || step.tool.outputDeferred);
  const hasDetails = Boolean(
    hasRichWebSearch
    || (step.images && step.images.length > 0)
    || step.output?.trim()
    || step.error?.trim()
    || (step.kind === "command" && step.command && step.command.includes("\n"))
    || (step.kind !== "command" && step.kind !== "file_change" && step.input?.trim()),
  );

  const rowLabel = (
    <>
      <span className="pp-trace-row-text" data-mono={step.kind === "command" || undefined}>
        {step.kind === "command" && <span className="pp-trace-dollar" aria-hidden="true">$</span>}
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
          {step.command && step.command.includes("\n") && (
            <pre className="pp-trace-pre pp-trace-pre-muted">{step.command}</pre>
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

  return (
    <li className="pp-trace-item" data-kind={step.kind} data-status={step.status}>
      <span className="pp-trace-glyph">
        <StepGlyph kind={step.kind} />
      </span>
      <div className="pp-trace-item-body">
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
    </li>
  );
}

export const RunExecutionTrace = memo(function RunExecutionTrace({
  run,
  matterTaskId,
  cliLogs,
  finalReplyText,
  hasVisibleReply,
  onLoadLogs,
  onOpenLink,
  showDiagnostics = false,
  disableLogStepFallback = false,
  headerLeading,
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

  const trace = useMemo(() => {
    const tracedRun = deferredDetail ? { ...run, ...deferredDetail } : run;
    return buildRunExecutionTrace(tracedRun, cliLogs, finalReplyText, { disableLogStepFallback, approvals, translate: tr });
  }, [run, deferredDetail, cliLogs, finalReplyText, disableLogStepFallback, approvals, tr]);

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

  const meaningful = hasMeaningfulExecutionSteps(trace, run.status);
  const canExpand = canLoadTrace || visibleSteps.length > 0 || trace.hasRawLogs;
  const showTraceTrigger = showLiveWorking
    || (canExpand && (showAnsweringPulse || (!running && (canLoadTrace || meaningful || trace.hasRawLogs))));
  const usageLabel = useMemo(() => {
    const u = run.usage;
    if (!u) return "";
    const total = (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
    const parts: string[] = [];
    if (total > 0) parts.push(`${formatCompactTokens(total)} tok`);
    if (typeof u.costUsd === "number" && u.costUsd > 0) {
      parts.push(u.costUsd < 0.01 ? `$${u.costUsd.toFixed(4)}` : `$${u.costUsd.toFixed(2)}`);
    }
    return parts.join(" · ");
  }, [run.usage]);

  const effectiveRunForSummary = showLiveWorking
    ? (run.phase === "answer" ? { ...run, phase: "thinking" as const } : run)
    : (running ? { ...run, phase: "answer" as const } : run);
  // In inline chat header, completed runs show elapsed duration in the footer and live answering
  // runs display their own ticking elapsed clock beside the disclosure button.
  const includeHeaderDuration = !headerLeading || showLiveWorking;
  const summaryText = showTraceTrigger
    ? (canLoadTrace && !running && !deferredDetail
        ? tr("查看执行过程", "View execution trace")
        : summarizeExecutionTrace(effectiveRunForSummary, trace, now, { includeDuration: includeHeaderDuration, translate: tr }))
    : "";
  const open = showTraceTrigger && canExpand ? manualOpen : false;
  const rawLogLines = cliLogs ?? [];

  const handleToggleOpen = () => {
    const next = !open;
    setManualOpen(next);
    const deferredLogsOnly = run.traceCount === 0 && visibleSteps.length === 0 && trace.hasRawLogs;
    if (next && deferredLogsOnly) setShowRawLogs(true);
    if (next && (showDiagnostics || deferredLogsOnly) && onLoadLogs && cliLogs === undefined && trace.hasRawLogs) {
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
            <TraceStepItem
              key={step.id}
              runId={run.id}
              step={step}
              onOpenLink={onOpenLink}
              onOpenArtifact={handleOpenArtifact}
              onOpenToolImage={handleOpenToolImage}
            />
          ))}
        </ol>
      )}

      {trace.hasRawLogs && (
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
        {railNode}
        {localPreviewModalNode}
      </div>
    );
  }

  // Standalone mode (Task X-Ray / Inspector): hide when nothing to display
  if (!showTraceTrigger) {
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
      {railNode}
      {localPreviewModalNode}
    </div>
  );
});
