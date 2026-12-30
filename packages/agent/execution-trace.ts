import {
  boundMediaAwareToolPayload,
  classifyMediaStepOutcome,
  extractStructuredMediaErrorMessage,
  isMediaToolName,
  MEDIA_TOOL_MAX_PAYLOAD_BYTES,
  parseMediaToolStep,
  resolveNativeMediaEngineLabel,
  type MediaStepArtifactRef,
  type MediaStepCategory,
  type MediaStepMetadata,
  type MediaStepOutcome,
} from "./media-provenance.ts";
export {
  boundMediaAwareToolPayload,
  classifyMediaStepOutcome,
  isMediaToolName,
  parseMediaToolStep,
  resolveNativeMediaEngineLabel,
  type MediaStepArtifactRef,
  type MediaStepCategory,
  type MediaStepMetadata,
  type MediaStepOutcome,
};
import {
  isSubagentToolName,
  parseSubagentProgressPayload,
  type SubagentLiveStep,
  type SubagentProgressPayload,
} from "./subagent-protocol.ts";
export {
  isSubagentToolName,
  parseSubagentProgressPayload,
  type SubagentLiveStep,
  type SubagentProgressPayload,
};
import {
  isCustomDecisionOptionId,
  type ApprovalActionKind, type ApprovalRequest, type ApprovalStatus, type DecisionOption,
  type CodexQuotaAccess, type ExecutionPlanStepStatus, type Run, type RunTraceDigest, type RunTraceDigestPlanItem, type RunTraceSegmentWindow, type RuntimeQuotaWindow, type RunUsage, type ThinkingStep, type ToolExecution,
} from "./protocol.ts";

// Presentation callers supply their locale-bound translator; agent consumers retain Chinese defaults.
export type ExecutionTraceTranslator = (zh: string, en: string) => string;
const defaultTraceTranslator: ExecutionTraceTranslator = (zh) => zh;

export type ExecutionStepKind =
  | "thinking"
  | "command"
  | "file_change"
  | "file_read"
  | "image_view"
  | "media_gen"
  | "web_search"
  | "subagent"
  | "mcp"
  | "plan"
  | "tool"
  | "approval"
  | "error"
  | "terminal";

export interface ExecutionStepImage {
  kind: "path" | "artifact";
  path?: string;
  artifactId?: string;
  name: string;
  mimeType?: string;
  /** Distinguishes explicit input image reads from generated tool output paths. */
  source?: "input" | "output";
}

export interface FileChangeItem {
  path: string;
  kind: "add" | "update" | "delete" | "rename";
}

export interface PlanChecklistItem {
  text: string;
  status: ExecutionPlanStepStatus;
}

export interface ExecutionStep {
  id: string;
  kind: ExecutionStepKind;
  title: string;
  subtitle?: string;
  status: "running" | "completed" | "failed";
  order: number;
  startedAt?: number;
  finishedAt?: number;
  command?: string;
  exitCode?: number;
  files?: FileChangeItem[];
  images?: ExecutionStepImage[];
  mediaMeta?: MediaStepMetadata;
  subagent?: SubagentProgressPayload;
  planItems?: PlanChecklistItem[];
  detail?: string;
  input?: string;
  output?: string;
  error?: string;
  tool?: ToolExecution;
  approvalStatus?: Exclude<ApprovalStatus, "pending">;
  approvalOutcome?: string;
  approvalTone?: "ready" | "error" | "muted" | "warn";
}

export function formatApprovalDecisionOutcome(approval: {
  actionKind?: ApprovalActionKind | string;
  status: ApprovalStatus | string;
  chosenOptionId?: string;
  options?: readonly DecisionOption[];
  detail?: Record<string, unknown>;
}): { label: string; tone: "ready" | "error" | "muted" | "warn" } {
  const chosenLabel = approval.chosenOptionId
    ? approval.options?.find((o) => o.id === approval.chosenOptionId)?.label?.trim()
    : undefined;
  const kind = approval.actionKind;
  const isEphemeralSecret = kind === "secret_input" && (
    ((approval.detail?.target as Record<string, unknown> | undefined)?.kind === "ephemeral_secret")
    || Boolean(approval.options?.some((o) => o.id === "secret_saved" && o.label.includes("仅本次使用")))
  );
  if (approval.status === "expired") {
    if (kind === "owner_escalation") return { label: "拍板已失效", tone: "muted" };
    if (kind === "browser_takeover") return { label: "接管已超时", tone: "muted" };
    if (kind === "secret_input") return { label: isEphemeralSecret ? "提交已取消" : "配置已取消", tone: "muted" };
    return { label: "授权已失效", tone: "muted" };
  }
  if (approval.status === "rejected") {
    if (kind === "owner_escalation") {
      return { label: chosenLabel ? `已拍板：${chosenLabel}` : "已驳回", tone: "error" };
    }
    if (kind === "secret_input") return { label: isEphemeralSecret ? "已取消提交" : "已取消配置", tone: "error" };
    if (kind === "capability_grant") return { label: "未开通权限", tone: "error" };
    if (kind === "browser_takeover") return { label: "已取消接管", tone: "error" };
    if (kind === "plan_approval") return { label: "已退回计划", tone: "warn" };
    if (kind === "budget_override") return { label: "已拒绝超额", tone: "error" };
    return { label: "已拒绝", tone: "error" };
  }
  if (approval.status === "approved") {
    if (kind === "owner_escalation") {
      if (isCustomDecisionOptionId(approval.chosenOptionId)) {
        return { label: "已自定义拍板", tone: "ready" };
      }
      return { label: chosenLabel ? `已拍板：${chosenLabel}` : "已确认", tone: "ready" };
    }
    if (kind === "secret_input") return { label: isEphemeralSecret ? "已安全提交" : "已安全配置", tone: "ready" };
    if (kind === "capability_grant") return { label: "已开通权限", tone: "ready" };
    if (kind === "browser_takeover") return { label: "已完成接管", tone: "ready" };
    if (kind === "plan_approval") return { label: "已批准计划", tone: "ready" };
    if (kind === "budget_override") return { label: "已放行预算", tone: "ready" };
    if (approval.chosenOptionId === "accept_always" || approval.chosenOptionId === "allow_always") {
      return { label: "已始终允许", tone: "ready" };
    }
    if (approval.chosenOptionId === "accept_session" || approval.chosenOptionId === "always") {
      return { label: "本会话已批准", tone: "ready" };
    }
    return { label: "已批准", tone: "ready" };
  }
  return { label: "待处理", tone: "warn" };
}

export interface CliLogRecord {
  seq?: number;
  stream: string;
  line: string;
  createdAt?: number;
}

export interface ParsedExecutionTrace {
  steps: ExecutionStep[];
  usage?: RunUsage;
  sessionId?: string;
  model?: string;
  hasRawLogs: boolean;
  rawLogCount: number;
  structuredFromLogs: boolean;
}

export type ParsedStreamAction =
  | { type: "session"; sessionId?: string; model?: string }
  | { type: "turn_start" }
  | { type: "thinking"; id?: string; text: string; final: boolean }
  | {
    type: "tool_start";
    id: string;
    name: string;
    label?: string;
    input?: string;
    isUpdate?: boolean;
  }
  | {
    type: "tool_end";
    id: string;
    name?: string;
    label?: string;
    status: "completed" | "failed";
    input?: string;
    output?: string;
    error?: string;
  }
  | { type: "text_delta"; text: string; isAgentMessage?: boolean }
  | { type: "final_result"; text: string }
  | { type: "usage"; usage: RunUsage }
  | {
    type: "rate_limit";
    windows: RuntimeQuotaWindow[];
    limitReached?: boolean;
    resetsAt?: number;
    message?: string;
  }
  | { type: "error"; message: string; raw?: string };

const ANSI_ESCAPE_RE = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g;

const NOISE_LOG_LINE_RE = /^(?:Reading prompt from stdin\.{0,3}|WARNING:\s*proceeding, even though we could not update PATH:.*|WARNING:\s*This thread is configured to ask a human for approval\b.*|-\s*To (?:review requests yourself|change the thread's saved reviewer|disable approval prompts)\b.*|hook:\s+.*|\(node:\d+\)\s+(?:ExperimentalWarning|DeprecationWarning):.*|\(Use `node --trace-warnings.*|\[llm-deepseek[^\]]*\].*|dsh:\s*warning:.*|\d{4}-\d{2}-\d{2}T\S+\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\s+[a-z0-9_]+(?:::[a-z0-9_]+)+\b.*)$/i;

const TRANSIENT_RETRY_RE = /^(?:Reconnecting\.{0,3}\s*\d+\/\d+|Retrying\b)/i;

const TRUNCATED_JSON_FRAME_RE = /^\{\s*"(?:type|jsonrpc|session_id|thread_id|method)"\s*:/;

const INTERNAL_OVERVIEW_TOOL = "capability_overview";
const LEGACY_OVERVIEW_LABEL = "核对可用能力";

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export function isNoiseLogLine(line: string): boolean {
  const cleaned = stripAnsi(line).trim();
  if (!cleaned) return true;
  return NOISE_LOG_LINE_RE.test(cleaned);
}

export function isTransientRetryMessage(text: string): boolean {
  return TRANSIENT_RETRY_RE.test(stripAnsi(text).trim());
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 1)) + "…";
}

function shortPath(filePath: string): string {
  const clean = filePath.trim().replace(/\\/g, "/");
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return clean;
  return parts.slice(-2).join("/");
}

const DISPLAYABLE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i;
const DISPLAYABLE_IMAGE_MIME_RE = /^image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/i;
const RUN_INPUT_IMAGE_PATH_RE = /(?:^|\/)runs\/[^/]+\/inputs\/(?:steer-)?[0-9a-f]{8}-([^/]+)$/i;
const ARTIFACT_LINK_RE = /^keyline:\/\/artifact\/([a-zA-Z0-9_-]{6,64})$/;

export function isDisplayableImagePath(filePath?: string): boolean {
  if (!filePath) return false;
  const trimmed = filePath.trim().replace(/[?#].*$/, "");
  return DISPLAYABLE_IMAGE_EXT_RE.test(trimmed);
}

export function isDisplayableImageMime(mimeType?: string): boolean {
  return typeof mimeType === "string" && DISPLAYABLE_IMAGE_MIME_RE.test(mimeType.trim());
}

export function formatToolImageName(rawPath: string): string {
  const clean = rawPath.trim().replace(/\\/g, "/");
  const inputMatch = clean.match(RUN_INPUT_IMAGE_PATH_RE);
  if (inputMatch?.[1]) return inputMatch[1];
  const parts = clean.split("/").filter(Boolean);
  return parts[parts.length - 1] || clean;
}

export function formatToolImageTitlePath(rawPath: string): string {
  const clean = rawPath.trim().replace(/\\/g, "/");
  const inputMatch = clean.match(RUN_INPUT_IMAGE_PATH_RE);
  if (inputMatch?.[1]) return inputMatch[1];
  return shortPath(clean);
}

function collectArtifactImagesFromValue(
  value: unknown,
  out: ExecutionStepImage[],
  seen: Set<string>,
  depth = 0,
): void {
  if (depth > 4 || out.length >= 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = tryParseJson(trimmed);
      if (parsed !== undefined) collectArtifactImagesFromValue(parsed, out, seen, depth + 1);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= 6) break;
      collectArtifactImagesFromValue(item, out, seen, depth + 1);
    }
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;

  // Unwrap MCP content blocks: { content: [{ type: "text", text: "{...}" }] }
  if (Array.isArray(rec.content)) {
    for (const part of rec.content) {
      const partRec = asRecord(part);
      if (partRec?.type === "text" && typeof partRec.text === "string") {
        collectArtifactImagesFromValue(partRec.text, out, seen, depth + 1);
      }
    }
  }

  const pushArtifact = (id: string, name?: string, mimeType?: string) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(`artifact:${cleanId}`) || out.length >= 6) return;
    const resolvedName = name?.trim() || "图片";
    if (!isDisplayableImageMime(mimeType) && !isDisplayableImagePath(resolvedName)) return;
    seen.add(`artifact:${cleanId}`);
    out.push({
      kind: "artifact",
      artifactId: cleanId,
      name: resolvedName,
      ...(mimeType?.trim() ? { mimeType: mimeType.trim() } : {}),
    });
  };

  if (typeof rec.id === "string" && (typeof rec.mimeType === "string" || typeof rec.name === "string")) {
    pushArtifact(
      rec.id,
      typeof rec.name === "string" ? rec.name : undefined,
      typeof rec.mimeType === "string" ? rec.mimeType : undefined,
    );
  }
  if (typeof rec.artifactId === "string") {
    pushArtifact(
      rec.artifactId,
      typeof rec.name === "string" ? rec.name : undefined,
      typeof rec.mimeType === "string" ? rec.mimeType : undefined,
    );
  }
  if (typeof rec.previewLink === "string") {
    const linkMatch = rec.previewLink.trim().match(ARTIFACT_LINK_RE);
    if (linkMatch?.[1]) {
      const artRec = asRecord(rec.artifact);
      pushArtifact(
        linkMatch[1],
        typeof artRec?.name === "string" ? artRec.name : (typeof rec.name === "string" ? rec.name : "screenshot.png"),
        typeof artRec?.mimeType === "string" ? artRec.mimeType : (typeof rec.mimeType === "string" ? rec.mimeType : undefined),
      );
    }
  }
  if (rec.artifact && typeof rec.artifact === "object") {
    collectArtifactImagesFromValue(rec.artifact, out, seen, depth + 1);
  }
  if (Array.isArray(rec.artifacts)) {
    collectArtifactImagesFromValue(rec.artifacts, out, seen, depth + 1);
  }
}

export function isPathWithinAuthorizedImageRoots(
  canonicalPath: string,
  authorizedRoots: readonly string[],
): boolean {
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const target = norm(canonicalPath);
  if (!target) return false;
  for (const rawRoot of authorizedRoots) {
    const root = norm(rawRoot);
    if (!root) continue;
    if (target === root || target.startsWith(`${root}/`)) {
      return true;
    }
  }
  return false;
}

export function extractToolImages(tool: Pick<ToolExecution, "name" | "label" | "input" | "output">): ExecutionStepImage[] {
  const lower = tool.name.trim().toLowerCase();
  const parsedInput = asRecord(tryParseJson(tool.input));
  const parsedOutput = tryParseJson(tool.output);
  const out: ExecutionStepImage[] = [];
  const seen = new Set<string>();

  const pushPath = (raw: string, requireImageExt: boolean, source: "input" | "output") => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("\n") || trimmed.length > 4_096) return;
    if (requireImageExt && !isDisplayableImagePath(trimmed)) return;
    if (seen.has(`path:${trimmed}`) || out.length >= 6) return;
    seen.add(`path:${trimmed}`);
    out.push({
      kind: "path",
      path: trimmed,
      name: formatToolImageName(trimmed),
      ...(source === "output" ? { source } : {}),
    });
  };

  const isExplicitImageTool = lower === "image_view" || lower === "view_image" || lower === "read_image";
  if (isExplicitImageTool) {
    if (parsedInput) {
      for (const key of ["path", "file_path", "image_path", "filepath", "file"] as const) {
        const val = parsedInput[key];
        if (typeof val === "string") pushPath(val, false, "input");
        else if (Array.isArray(val)) {
          for (const entry of val) {
            if (typeof entry === "string") pushPath(entry, false, "input");
          }
        }
      }
    } else if (typeof tool.input === "string" && tool.input.trim()) {
      pushPath(tool.input, false, "input");
    }
    if (out.length === 0 && typeof tool.label === "string") {
      const m = tool.label.trim().match(/^查看图片\s+(.+)$/);
      if (m?.[1] && !m[1].endsWith("…") && !m[1].endsWith("...")) {
        pushPath(m[1], false, "input");
      }
    }
  } else if (lower === "read" || lower === "read_file" || lower === "view_file" || lower === "fs_read") {
    const candidate = typeof parsedInput?.file_path === "string" ? parsedInput.file_path
      : typeof parsedInput?.path === "string" ? parsedInput.path : "";
    if (candidate) pushPath(candidate, true, "input");
  } else if (lower === "reference_read" || lower === "keyline_read_reference" || lower.endsWith("__keyline_read_reference")) {
    const refId = typeof parsedInput?.id === "string" ? parsedInput.id.trim() : "";
    const outputRec = asRecord(parsedOutput);
    const looksLikeImage = Boolean(
      (typeof tool.output === "string" && /已读取图片附件|image\//i.test(tool.output))
      || isDisplayableImageMime(typeof outputRec?.mimeType === "string" ? outputRec.mimeType : undefined)
      || isDisplayableImagePath(typeof outputRec?.name === "string" ? outputRec.name : undefined),
    );
    if (refId && looksLikeImage && !seen.has(`artifact:${refId}`)) {
      seen.add(`artifact:${refId}`);
      out.push({
        kind: "artifact",
        artifactId: refId,
        name: typeof outputRec?.name === "string" && outputRec.name.trim() ? outputRec.name.trim() : "图片附件",
        ...(typeof outputRec?.mimeType === "string" ? { mimeType: outputRec.mimeType } : {}),
      });
    }
  }

  const subagentType = typeof parsedInput?.TypeName === "string"
    ? parsedInput.TypeName.trim().toLowerCase()
    : typeof parsedInput?.typeName === "string"
      ? parsedInput.typeName.trim().toLowerCase()
      : "";
  const isTrustedNativeImageOutputTool =
    lower === "image_generation"
    || lower === "image_generation_call"
    || lower === "image-generator"
    || ((lower === "invoke_subagent" || lower === "subagent")
      && (subagentType === "image-generator" || subagentType === "image_generator"));

  // Extract image artifacts returned in any tool output (e.g. browser_screenshot, artifact_publish, keyline_run_tool)
  if (parsedOutput !== undefined) {
    collectArtifactImagesFromValue(parsedOutput, out, seen, 0);
    const outputRec = asRecord(parsedOutput);
    if (outputRec && isTrustedNativeImageOutputTool) {
      for (const key of ["saved_path", "savedPath", "path", "filePath", "file_path", "imagePath"] as const) {
        if (typeof outputRec[key] === "string") pushPath(outputRec[key] as string, true, "output");
      }
      for (const key of ["paths", "files", "images"] as const) {
        const list = outputRec[key];
        if (Array.isArray(list)) {
          for (const entry of list) {
            if (typeof entry === "string") pushPath(entry, true, "output");
          }
        }
      }
    }
  } else if (typeof tool.output === "string" && tool.output.trim()) {
    const linkMatches = tool.output.matchAll(/keyline:\/\/artifact\/([a-zA-Z0-9_-]{6,64})/g);
    const isLikelyImageTool = lower.includes("screenshot") || lower.includes("image");
    if (isLikelyImageTool) {
      for (const m of linkMatches) {
        const id = m[1];
        if (!id || seen.has(`artifact:${id}`) || out.length >= 6) continue;
        seen.add(`artifact:${id}`);
        out.push({ kind: "artifact", artifactId: id, name: "screenshot.png", mimeType: "image/png" });
      }
    }
  }

  return out;
}

function tryParseJson(text?: string): unknown {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function getCodexQuotaAccess(snapshot: Record<string, unknown> | undefined): CodexQuotaAccess | undefined {
  const reason = snapshot?.rateLimitReachedType;
  const individualRemaining = asRecord(snapshot?.individualLimit)?.remainingPercent;
  if (snapshot?.spendControlReached === true
    || (typeof individualRemaining === "number" && individualRemaining <= 0)
    || (reason && reason !== "rate_limit_reached")) {
    return "blocked";
  }
  const credits = asRecord(snapshot?.credits);
  if (!credits) return undefined;
  const rawBalance = credits.balance;
  const balance = typeof rawBalance === "number" || typeof rawBalance === "string" ? Number(rawBalance) : NaN;
  return credits.unlimited === true || (credits.hasCredits === true && Number.isFinite(balance) && balance > 0)
    ? "credits"
    : "included_only";
}

export function normalizeQuotaTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function formatQuotaWindowLabel(windowMinutes?: number, id?: string): string {
  const key = (id ?? "").trim().toLowerCase();
  if (key === "five_hour" || key === "5h") return "5 小时窗口";
  if (key === "seven_day" || key === "7d") return "7 天窗口";
  if (key === "seven_day_opus") return "7 天 Opus";
  if (key === "seven_day_sonnet") return "7 天 Sonnet";
  if (key === "overage") return "超额配额";
  if (typeof windowMinutes === "number" && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    if (windowMinutes >= 270 && windowMinutes <= 330) return "5 小时窗口";
    if (windowMinutes >= 9_900 && windowMinutes <= 10_260) return "7 天窗口";
    if (windowMinutes % 1440 === 0) return `${windowMinutes / 1440} 天窗口`;
    if (windowMinutes % 60 === 0) return `${windowMinutes / 60} 小时窗口`;
    return `${Math.round(windowMinutes)} 分钟窗口`;
  }
  if (key === "primary") return "主限额窗口";
  if (key === "secondary") return "周期限额窗口";
  return "限额窗口";
}

function buildQuotaWindowFromRecord(
  id: string,
  rec: Record<string, unknown>,
  defaultWindowMinutes?: number,
): RuntimeQuotaWindow | undefined {
  const rawUsedPercent = asNumber(rec.usedPercent ?? rec.used_percent ?? rec.percentUsed ?? rec.percent_used);
  const rawUtilization = asNumber(rec.utilization ?? rec.usageRatio ?? rec.usage_ratio);
  const rawRemainingPercent = asNumber(rec.remainingPercent ?? rec.remaining_percent);
  const statusStr = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "";

  let usedPercent: number | undefined;
  if (rawUsedPercent !== undefined) {
    usedPercent = rawUsedPercent;
  } else if (rawUtilization !== undefined) {
    usedPercent = rawUtilization <= 1 ? rawUtilization * 100 : rawUtilization;
  } else if (rawRemainingPercent !== undefined) {
    usedPercent = 100 - rawRemainingPercent;
  } else if (statusStr === "rejected" || statusStr === "limit_reached" || statusStr === "exhausted") {
    usedPercent = 100;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) return undefined;

  const clampedUsed = Math.max(0, Math.min(100, Math.round(usedPercent * 10) / 10));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - clampedUsed) * 10) / 10));
  const windowMinutes = asNumber(rec.windowDurationMins ?? rec.window_duration_mins ?? rec.windowMinutes ?? rec.window_minutes)
    ?? defaultWindowMinutes;
  const resetsAt = normalizeQuotaTimestampMs(rec.resetsAt ?? rec.resets_at ?? rec.resetAt ?? rec.reset_at);
  const status: RuntimeQuotaWindow["status"] = statusStr === "rejected" || statusStr === "limit_reached" || clampedUsed >= 100
    ? "limit_reached"
    : statusStr === "allowed_warning" || statusStr === "warning" || clampedUsed >= 80
      ? "warning"
      : "ok";

  return {
    id,
    label: formatQuotaWindowLabel(windowMinutes, id),
    usedPercent: clampedUsed,
    remainingPercent,
    ...(windowMinutes !== undefined && windowMinutes > 0 ? { windowMinutes } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    status,
  };
}

export function parseStreamRateLimitObject(obj: Record<string, unknown>): {
  windows: RuntimeQuotaWindow[];
  limitReached?: boolean;
  resetsAt?: number;
  message?: string;
} | undefined {
  const type = typeof obj.type === "string" ? obj.type : "";
  const windows: RuntimeQuotaWindow[] = [];
  let limitReached = false;
  let resetsAt: number | undefined;
  let message: string | undefined;

  const pushWindow = (win: RuntimeQuotaWindow | undefined) => {
    if (!win) return;
    const existingIdx = windows.findIndex((item) => item.id === win.id);
    if (existingIdx >= 0) windows[existingIdx] = win;
    else windows.push(win);
    if (win.status === "limit_reached") limitReached = true;
    if (win.resetsAt && (!resetsAt || win.resetsAt < resetsAt)) resetsAt = win.resetsAt;
  };

  // Claude Code stream-json: { type: "rate_limit_event", rate_limit_info: { ... } }
  const info = asRecord(obj.rate_limit_info ?? obj.rateLimitInfo);
  if (info) {
    const rawType = typeof info.rateLimitType === "string" ? info.rateLimitType
      : typeof info.rate_limit_type === "string" ? info.rate_limit_type : "primary";
    const defaultMins = rawType === "five_hour" ? 300 : rawType.startsWith("seven_day") ? 10080 : undefined;
    const win = buildQuotaWindowFromRecord(rawType, info, defaultMins);
    pushWindow(win);
    const infoReset = normalizeQuotaTimestampMs(info.resetsAt ?? info.resets_at);
    if (infoReset && (!resetsAt || infoReset < resetsAt)) resetsAt = infoReset;
    const statusStr = typeof info.status === "string" ? info.status.trim().toLowerCase() : "";
    if (statusStr === "rejected" || statusStr === "limit_reached") {
      limitReached = true;
      message = typeof info.message === "string" && info.message.trim()
        ? info.message.trim()
        : "已触发官方周期限额";
    }
  }

  // Multi-window rate_limits map (Claude or Codex token_count/rate_limits)
  const payloadRec = asRecord(obj.payload);
  const infoNested = asRecord(obj.info);
  const rateLimitsMap = asRecord(
    obj.rate_limits
    ?? obj.rateLimits
    ?? infoNested?.rate_limits
    ?? infoNested?.rateLimits
    ?? payloadRec?.rate_limits
    ?? payloadRec?.rateLimits,
  );
  if (rateLimitsMap) {
    const knownKeys: Array<[string, number | undefined]> = [
      ["five_hour", 300],
      ["seven_day", 10080],
      ["seven_day_opus", 10080],
      ["seven_day_sonnet", 10080],
      ["primary", undefined],
      ["secondary", undefined],
    ];
    for (const [key, defaultMins] of knownKeys) {
      const sub = asRecord(rateLimitsMap[key]);
      if (!sub) continue;
      pushWindow(buildQuotaWindowFromRecord(key, sub, defaultMins));
    }
  }

  if (type === "rate_limit_event" && !windows.length && !limitReached) {
    const fallbackReset = normalizeQuotaTimestampMs(obj.resetsAt ?? obj.resets_at);
    if (fallbackReset) resetsAt = fallbackReset;
    const statusStr = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
    if (statusStr === "rejected" || statusStr === "limit_reached") {
      limitReached = true;
      message = "已触发官方周期限额";
    }
  }

  if (!windows.length && !limitReached && !resetsAt) return undefined;
  return {
    windows,
    ...(limitReached ? { limitReached: true } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(message ? { message } : {}),
  };
}

function stringifyMaybe(value: unknown, maxChars = 2_000): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? truncateText(trimmed, maxChars) : undefined;
  }
  try {
    return truncateText(JSON.stringify(value), maxChars);
  } catch {
    return truncateText(String(value), maxChars);
  }
}

export function unwrapStructuredError(value: unknown, depth = 0): string {
  if (depth > 10 || value == null) return "";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const candidate of [obj.error, obj.message, obj.detail, obj.reason, obj.result]) {
      const extracted = unwrapStructuredError(candidate, depth + 1);
      if (extracted) return extracted;
    }
    return "";
  }
  if (typeof value !== "string") return String(value).trim();
  const trimmed = stripAnsi(value).trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const parsed = tryParseJson(trimmed);
    if (parsed !== undefined) {
      const extracted = unwrapStructuredError(parsed, depth + 1);
      if (extracted) return extracted;
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParseJson(trimmed.slice(firstBrace, lastBrace + 1));
    if (parsed !== undefined) {
      const extracted = unwrapStructuredError(parsed, depth + 1);
      if (extracted) return extracted;
    }
  }
  return trimmed;
}

export function unwrapShellCommand(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  // Strip common shell wrapper like: /bin/zsh -lc '...' or /bin/zsh -lc ls
  const quoted = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-(?:l?c)\s+(['"])([\s\S]*)\1$/u.exec(trimmed);
  if (quoted?.[2]) return quoted[2].trim();
  const unquoted = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-(?:l?c)\s+([\s\S]+)$/u.exec(trimmed);
  if (unquoted?.[1]) return unquoted[1].trim();
  return trimmed;
}

function serializeToolPayloadForTrace(
  toolName: string,
  value: unknown,
  defaultMaxChars = 2_000,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const rawInputHint = typeof value === "string" ? value : asRecord(value);
  if (isMediaToolName(toolName, rawInputHint)) {
    let raw: string;
    if (typeof value === "string") {
      raw = value.trim();
    } else {
      try {
        raw = JSON.stringify(value);
      } catch {
        raw = String(value);
      }
    }
    return raw ? boundMediaAwareToolPayload(toolName, raw, defaultMaxChars, MEDIA_TOOL_MAX_PAYLOAD_BYTES) : undefined;
  }
  return stringifyMaybe(value, defaultMaxChars);
}

const MEDIA_OUTPUT_HINT_RE = /"(?:mediaProvenance|mediaKind|jobId|revised_prompt|revisedPrompt|savedPath|saved_path|poll_unavailable|auth_required|download_expired|errorCode)"/;

function extractToolResultContent(content: unknown, maxChars = 2_400): string | undefined {
  const effectiveCap = (text: string) => (
    MEDIA_OUTPUT_HINT_RE.test(text) ? Math.max(maxChars, MEDIA_TOOL_MAX_PAYLOAD_BYTES) : maxChars
  );
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed ? truncateText(stripAnsi(trimmed), effectiveCap(trimmed)) : undefined;
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") texts.push(item);
      else {
        const rec = asRecord(item);
        if (typeof rec?.text === "string") texts.push(rec.text);
        else if (typeof rec?.content === "string") texts.push(rec.content);
      }
    }
    const joined = texts.join("\n").trim();
    return joined ? truncateText(stripAnsi(joined), effectiveCap(joined)) : undefined;
  }
  const serialized = stringifyMaybe(content, Math.max(maxChars, MEDIA_TOOL_MAX_PAYLOAD_BYTES));
  if (!serialized) return undefined;
  return truncateText(serialized, effectiveCap(serialized));
}

function extractReasoningText(item: Record<string, unknown>): string {
  if (typeof item.text === "string" && item.text.trim()) return item.text.trim();
  if (typeof item.thinking === "string" && item.thinking.trim()) return item.thinking.trim();
  if (Array.isArray(item.summary)) {
    const parts = item.summary.flatMap((part) => {
      if (typeof part === "string" && part.trim()) return [part.trim()];
      const rec = asRecord(part);
      return typeof rec?.text === "string" && rec.text.trim() ? [rec.text.trim()] : [];
    });
    if (parts.length > 0) return parts.join("\n");
  }
  if (typeof item.summary === "string" && item.summary.trim()) return item.summary.trim();
  return "";
}

function normalizeFileChanges(raw: unknown): FileChangeItem[] {
  if (!Array.isArray(raw)) return [];
  const out: FileChangeItem[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const path = typeof rec.path === "string" ? rec.path.trim()
      : typeof rec.file_path === "string" ? rec.file_path.trim() : "";
    if (!path) continue;
    const rawKind = String(rec.kind ?? rec.type ?? "update").toLowerCase();
    const kind: FileChangeItem["kind"] =
      rawKind === "add" || rawKind === "added" || rawKind === "create" || rawKind === "created" ? "add"
        : rawKind === "delete" || rawKind === "deleted" || rawKind === "remove" || rawKind === "removed" ? "delete"
          : rawKind === "rename" || rawKind === "move" || rawKind === "moved" ? "rename"
            : "update";
    out.push({ path, kind });
  }
  return out;
}

export function normalizePlanItems(raw: unknown): PlanChecklistItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PlanChecklistItem[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const text = typeof rec.step === "string" ? rec.step.trim()
      : typeof rec.text === "string" ? rec.text.trim()
        : typeof rec.content === "string" ? rec.content.trim()
          : typeof rec.title === "string" ? rec.title.trim() : "";
    if (!text) continue;
    const rawStatus = typeof rec.status === "string"
      ? rec.status.trim().toLowerCase().replace(/[\s-]+/g, "_")
      : "";
    let status: PlanChecklistItem["status"] = "pending";
    if (rec.completed === true || rawStatus === "completed" || rawStatus === "done") {
      status = "completed";
    } else if (rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "running" || rawStatus === "active") {
      status = "in_progress";
    } else if (rawStatus === "blocked" || rawStatus === "failed") {
      status = "blocked";
    } else if (rawStatus === "skipped" || rawStatus === "cancelled" || rawStatus === "canceled") {
      status = "skipped";
    }
    out.push({ text, status });
  }
  return out;
}

export const SEPARATE_CACHE_ACCOUNTING_PRESETS: ReadonlySet<string> = new Set([
  "claude",
  "agy",
  "pi",
  "opencode",
  "crush",
]);

export const INCLUDED_CACHE_ACCOUNTING_PRESETS: ReadonlySet<string> = new Set([
  "codex",
  "gemini",
  "keyline",
  "dsh",
  "qwen",
  "kimi",
  "grok",
  "copilot",
  "doubao",
]);

export type UsageCacheAccounting = "included" | "separate" | "unknown";

export interface ResolvedUsageBreakdown {
  cacheAccounting: UsageCacheAccounting;
  /** Total input tokens (inclusive of cache read & write when accounting is known; raw inputTokens otherwise). */
  totalInputTokens?: number;
  /** Uncached input tokens when accounting is resolved (or zero-cache) and input/cache counts are reported. */
  uncachedInputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  /** Effective total tokens (totalInput + output, accounting for separate vs included cache). */
  effectiveTotalTokens: number;
  /** Integer cache hit rate percentage (0..100) when computable. */
  cacheHitPercent?: number;
}

export function normalizeUsagePreset(presetOrProviderId?: string): string | undefined {
  const raw = presetOrProviderId?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw.startsWith("rt:")) {
    const rest = raw.slice(3);
    const colonIdx = rest.indexOf(":");
    const extracted = (colonIdx >= 0 ? rest.slice(0, colonIdx) : rest).trim();
    return extracted || undefined;
  }
  return raw;
}

function nonNegativeFiniteUsage(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Resolves total input, uncached input, cache hit rate, and effective total tokens
 * across engines that report cache read/write inside `inputTokens` (OpenAI/Codex/Gemini/Keyline/DeepSeek)
 * and engines that report them separately from uncached `inputTokens` (Anthropic/Claude/Antigravity/Pi/OpenCode).
 */
export function resolveUsageBreakdown(
  usage: RunUsage | undefined,
  presetOrProviderId?: string,
): ResolvedUsageBreakdown {
  if (!usage) {
    return { cacheAccounting: "unknown", effectiveTotalTokens: 0 };
  }

  const inputTokens = nonNegativeFiniteUsage(usage.inputTokens);
  const outputTokens = nonNegativeFiniteUsage(usage.outputTokens);
  const cachedInputTokens = nonNegativeFiniteUsage(usage.cachedInputTokens);
  const cacheWriteTokens = nonNegativeFiniteUsage(usage.cacheWriteTokens);
  const reasoningTokens = nonNegativeFiniteUsage(usage.reasoningTokens);
  const reportedTotal = nonNegativeFiniteUsage(usage.totalTokens);

  const inputVal = inputTokens ?? 0;
  const outputVal = outputTokens ?? 0;
  const cachedVal = cachedInputTokens ?? 0;
  const cacheWriteVal = cacheWriteTokens ?? 0;
  const reasoningVal = reasoningTokens ?? 0;

  let cacheAccounting: UsageCacheAccounting = "unknown";
  if (cachedVal + cacheWriteVal > inputVal) {
    // Structural proof: inputTokens cannot include a cache sum larger than itself.
    cacheAccounting = "separate";
  } else if (reportedTotal !== undefined && reportedTotal > 0 && (cachedVal > 0 || cacheWriteVal > 0)) {
    // Identity proof when the engine reports totalTokens alongside non-zero cache counts.
    const incNoReason = inputVal + outputVal;
    const incWithReason = incNoReason + reasoningVal;
    const sepNoReason = inputVal + cachedVal + cacheWriteVal + outputVal;
    const sepWithReason = sepNoReason + reasoningVal;
    const matchesSeparate = reportedTotal === sepNoReason
      || (reasoningVal > 0 && reportedTotal === sepWithReason);
    const matchesIncluded = reportedTotal === incNoReason
      || (reasoningVal > 0 && reportedTotal === incWithReason);
    if (matchesSeparate && !matchesIncluded) {
      cacheAccounting = "separate";
    } else if (matchesIncluded && !matchesSeparate) {
      cacheAccounting = "included";
    }
  }

  if (cacheAccounting === "unknown") {
    const preset = normalizeUsagePreset(presetOrProviderId);
    if (preset && SEPARATE_CACHE_ACCOUNTING_PRESETS.has(preset)) {
      cacheAccounting = "separate";
    } else if (preset && INCLUDED_CACHE_ACCOUNTING_PRESETS.has(preset)) {
      cacheAccounting = "included";
    }
  }

  const separate = cacheAccounting === "separate";
  const zeroCache = cachedVal === 0 && cacheWriteVal === 0;
  const accountingResolved = cacheAccounting !== "unknown" || zeroCache;

  const totalInputTokens = inputTokens !== undefined
    ? (separate ? inputVal + cachedVal + cacheWriteVal : inputVal)
    : undefined;
  const uncachedInputTokens = accountingResolved && inputTokens !== undefined && cachedInputTokens !== undefined
    ? (separate ? inputVal : Math.max(0, inputVal - cachedVal - cacheWriteVal))
    : undefined;
  const cacheHitPercent = accountingResolved
    && cachedInputTokens !== undefined
    && totalInputTokens !== undefined
    && totalInputTokens > 0
    ? Math.min(100, Math.round((cachedVal / totalInputTokens) * 100))
    : undefined;
  const computedTotal = separate
    ? inputVal + cachedVal + cacheWriteVal + outputVal
    : inputVal + outputVal;
  const effectiveTotalTokens = computedTotal > 0 ? computedTotal : (reportedTotal ?? 0);

  return {
    cacheAccounting,
    ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    effectiveTotalTokens,
    ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}),
  };
}

export function mergeUsage(base: RunUsage | undefined, next: RunUsage | undefined): RunUsage | undefined {
  if (!next) return base;
  if (!base) return { ...next };
  const nextUpdatesTokens = next.inputTokens !== undefined
    || next.cachedInputTokens !== undefined
    || next.cacheWriteTokens !== undefined
    || next.outputTokens !== undefined
    || next.reasoningTokens !== undefined;
  const totalTokens = next.totalTokens !== undefined
    ? next.totalTokens
    : (nextUpdatesTokens ? undefined : base.totalTokens);
  const merged: RunUsage = {
    ...(base.model || next.model ? { model: next.model ?? base.model } : {}),
    ...(next.inputTokens !== undefined || base.inputTokens !== undefined
      ? { inputTokens: next.inputTokens ?? base.inputTokens } : {}),
    ...(next.cachedInputTokens !== undefined || base.cachedInputTokens !== undefined
      ? { cachedInputTokens: next.cachedInputTokens ?? base.cachedInputTokens } : {}),
    ...(next.cacheWriteTokens !== undefined || base.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: next.cacheWriteTokens ?? base.cacheWriteTokens } : {}),
    ...(next.outputTokens !== undefined || base.outputTokens !== undefined
      ? { outputTokens: next.outputTokens ?? base.outputTokens } : {}),
    ...(next.reasoningTokens !== undefined || base.reasoningTokens !== undefined
      ? { reasoningTokens: next.reasoningTokens ?? base.reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(next.costUsd !== undefined || base.costUsd !== undefined
      ? { costUsd: next.costUsd ?? base.costUsd } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function accumulateUsage(base: RunUsage | undefined, delta: RunUsage | undefined): RunUsage | undefined {
  if (!delta) return base;
  if (!base) return { ...delta };
  const add = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  const totalTokens = base.totalTokens !== undefined && delta.totalTokens !== undefined
    ? base.totalTokens + delta.totalTokens
    : undefined;
  return {
    ...(delta.model || base.model ? { model: delta.model ?? base.model } : {}),
    ...(add(base.inputTokens, delta.inputTokens) !== undefined ? { inputTokens: add(base.inputTokens, delta.inputTokens) } : {}),
    ...(add(base.cachedInputTokens, delta.cachedInputTokens) !== undefined ? { cachedInputTokens: add(base.cachedInputTokens, delta.cachedInputTokens) } : {}),
    ...(add(base.cacheWriteTokens, delta.cacheWriteTokens) !== undefined ? { cacheWriteTokens: add(base.cacheWriteTokens, delta.cacheWriteTokens) } : {}),
    ...(add(base.outputTokens, delta.outputTokens) !== undefined ? { outputTokens: add(base.outputTokens, delta.outputTokens) } : {}),
    ...(add(base.reasoningTokens, delta.reasoningTokens) !== undefined ? { reasoningTokens: add(base.reasoningTokens, delta.reasoningTokens) } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(add(base.costUsd, delta.costUsd) !== undefined ? { costUsd: add(base.costUsd, delta.costUsd) } : {}),
  };
}

// CLI and ACP report cache counts under different names. Keep inputTokens as
// reported: some engines already include reads, others report them separately.
export function extractCacheUsage(obj: Record<string, unknown> | undefined): Pick<RunUsage, "cachedInputTokens" | "cacheWriteTokens"> {
  const pick = (rec: Record<string, unknown> | undefined, ...keys: string[]) => {
    for (const key of keys) {
      const value = asNumber(rec?.[key]);
      if (value !== undefined && Number.isSafeInteger(value) && value >= 0) return value;
    }
    return undefined;
  };
  const nestedCache = asRecord(obj?.cache);
  const promptDetails = asRecord(obj?.prompt_tokens_details) ?? asRecord(obj?.input_tokens_details);
  const cachedInputTokens = pick(
    obj,
    "cachedInputTokens", "cached_input_tokens", "cachedReadTokens", "cached_read_tokens",
    "cacheReadTokens", "cache_read_tokens", "cacheReadInputTokens", "cache_read_input_tokens",
    "cacheRead", "cached", "cachedTokens", "cached_tokens",
    "cachedContentTokenCount", "cached_content_token_count",
  ) ?? pick(
    nestedCache,
    "read", "readTokens", "read_tokens", "cachedReadTokens", "cached_read_tokens",
  ) ?? pick(
    promptDetails,
    "cached_tokens", "cachedTokens", "cache_read_tokens", "cacheReadTokens",
  );
  const cacheWriteTokens = pick(
    obj,
    "cacheWriteTokens", "cache_write_tokens", "cachedWriteTokens", "cached_write_tokens",
    "cacheWriteInputTokens", "cache_write_input_tokens", "cache_creation_input_tokens",
    "cacheCreationInputTokens", "cacheCreationTokens", "cache_creation_tokens", "cacheWrite",
  ) ?? pick(
    nestedCache,
    "write", "writeTokens", "write_tokens", "creation", "creationTokens", "creation_tokens",
  ) ?? pick(
    promptDetails,
    "cache_write_tokens", "cacheWriteTokens", "cache_creation_tokens", "cacheCreationTokens",
  );
  return {
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

function extractUsageObject(raw: unknown, model?: string, costUsd?: number): RunUsage | undefined {
  const obj = asRecord(raw);
  if (!obj && costUsd === undefined) return undefined;
  const outputDetails = asRecord(obj?.completion_tokens_details) ?? asRecord(obj?.output_tokens_details);
  const inputTokens = asNumber(obj?.input_tokens ?? obj?.input ?? obj?.prompt_tokens ?? obj?.inputTokens ?? obj?.promptTokens);
  const outputTokens = asNumber(obj?.output_tokens ?? obj?.output ?? obj?.completion_tokens ?? obj?.outputTokens ?? obj?.completionTokens);
  const reasoningTokens = asNumber(
    obj?.reasoning_output_tokens ?? obj?.reasoning_tokens ?? obj?.thinking_tokens
    ?? obj?.reasoningTokens ?? obj?.thoughtTokens ?? obj?.thought_tokens ?? obj?.thoughtsTokenCount
    ?? obj?.reasoning
    ?? outputDetails?.reasoning_tokens ?? outputDetails?.reasoningTokens,
  );
  const rawTotal = asNumber(obj?.total_tokens ?? obj?.totalTokens ?? obj?.total);
  const totalTokens = rawTotal !== undefined && rawTotal >= 0 ? rawTotal : undefined;
  const totalCost = costUsd ?? asNumber(asRecord(obj?.cost)?.total ?? obj?.total_cost_usd ?? obj?.costUsd);
  const usage: RunUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...extractCacheUsage(obj),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(totalCost !== undefined ? { costUsd: totalCost } : {}),
    ...(model ? { model } : {}),
  };
  return Object.keys(usage).length > 0 ? usage : undefined;
}

const GENERIC_COMMAND_LABELS = new Set([
  "运行命令",
  "启动后台命令",
  "后台命令",
  "run command",
  "shell",
  "bash",
]);

function extractExplicitCommandIntent(rec?: Record<string, unknown>, fallbackLabel?: string): string {
  const fromLabel = typeof rec?.label === "string" ? rec.label.replace(/\s+/g, " ").trim() : "";
  if (fromLabel && !GENERIC_COMMAND_LABELS.has(fromLabel.toLowerCase())) return fromLabel;
  const fromDesc = typeof rec?.description === "string" ? rec.description.replace(/\s+/g, " ").trim() : "";
  if (fromDesc && !GENERIC_COMMAND_LABELS.has(fromDesc.toLowerCase())) return fromDesc;
  const trimmedFallback = fallbackLabel?.replace(/\s+/g, " ").trim() ?? "";
  if (
    trimmedFallback
    && !GENERIC_COMMAND_LABELS.has(trimmedFallback.toLowerCase())
    && !trimmedFallback.startsWith("运行命令 · ")
    && !trimmedFallback.startsWith("启动后台命令 · ")
  ) {
    return trimmedFallback;
  }
  return "";
}

export function isPlanToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "todo_list"
    || lower === "todowrite"
    || lower === "todo_write"
    || lower === "plan"
    || lower === "update_plan"
    || lower === "matter_plan_update"
    || lower.endsWith("__update_plan")
    || lower.endsWith("__matter_plan_update")
    || lower.endsWith("__todowrite")
    || lower.endsWith("__todo_write");
}

function isCommandLikeToolName(lower: string): boolean {
  return lower === "command_execution"
    || lower === "bash"
    || lower === "run_shell_command"
    || lower === "run_command"
    || lower === "shell"
    || lower === "execute"
    || lower === "async_command_start"
    || lower.endsWith("__async_command_start");
}

export function summarizeToolCallLabel(name: string, input?: unknown): string {
  const rec = typeof input === "string" ? asRecord(tryParseJson(input)) : asRecord(input);
  const lower = name.trim().toLowerCase();

  if (isCommandLikeToolName(lower)) {
    const intent = extractExplicitCommandIntent(rec);
    if (intent) return truncateText(intent, 84);
    const cmd = typeof rec?.command === "string" ? unwrapShellCommand(rec.command)
      : typeof rec?.cmd === "string" ? unwrapShellCommand(rec.cmd) : "";
    if (cmd) return truncateText(cmd.split(/\r?\n/)[0]!.trim(), 84);
    return lower.includes("async_command_start") ? "启动后台命令" : "运行命令";
  }

  if (lower === "wakeup_watch_create" || lower.endsWith("__wakeup_watch_create")) {
    const label = typeof rec?.label === "string" ? rec.label.replace(/\s+/g, " ").trim() : "";
    return label ? `监听 · ${truncateText(label, 64)}` : "创建异步监听";
  }

  if (lower === "file_change") {
    const changes = normalizeFileChanges(rec?.changes);
    if (changes.length === 1) return shortPath(changes[0]!.path);
    if (changes.length > 1) return `${shortPath(changes[0]!.path)} 等 ${changes.length} 个文件`;
    return "修改文件";
  }

  if (lower === "edit" || lower === "multiedit" || lower === "write" || lower === "notebookedit"
    || lower === "write_file" || lower === "replace" || lower === "edit_file" || lower === "create_file"
    || lower === "apply_patch" || lower === "str_replace_editor" || lower === "str_replace_based_edit_tool"
    || lower === "fs_write") {
    const target = typeof rec?.file_path === "string" ? rec.file_path
      : typeof rec?.path === "string" ? rec.path
        : typeof rec?.notebook_path === "string" ? rec.notebook_path : "";
    if (target) return shortPath(target);
    return lower === "write" || lower === "write_file" || lower === "create_file" || lower === "fs_write" ? "写入文件" : "编辑文件";
  }

  if (lower === "read" || lower === "read_file" || lower === "view_file" || lower === "fs_read") {
    const target = typeof rec?.file_path === "string" ? rec.file_path
      : typeof rec?.path === "string" ? rec.path : "";
    return target ? shortPath(target) : "读取文件";
  }

  if (lower === "grep" || lower === "search_file_content" || lower === "glob" || lower === "find_files"
    || lower === "ls" || lower === "list_directory" || lower === "fs_search") {
    const pattern = typeof rec?.pattern === "string" ? rec.pattern
      : typeof rec?.query === "string" ? rec.query
        : typeof rec?.path === "string" ? shortPath(rec.path) : "";
    return pattern ? truncateText(pattern, 72) : name;
  }

  if (lower === "web_search" || lower === "websearch" || lower === "google_web_search") {
    const query = typeof rec?.query === "string" ? rec.query.trim() : "";
    return query ? truncateText(query, 72) : "搜索网页";
  }

  if (lower === "webfetch" || lower === "web_fetch" || lower === "web_read") {
    const url = typeof rec?.url === "string" ? rec.url.trim() : "";
    return url ? truncateText(url, 72) : "读取网页";
  }

  if (isPlanToolName(lower)) {
    const planTitle = typeof rec?.title === "string" ? rec.title.trim() : "";
    return planTitle ? `更新执行计划 · ${truncateText(planTitle, 44)}` : "更新执行计划";
  }

  if (isSubagentToolName(name)) {
    const title = typeof rec?.title === "string" ? rec.title.trim() : "";
    const engine = typeof rec?.engine === "string" ? rec.engine.trim() : "";
    const prompt = typeof rec?.prompt === "string" ? rec.prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? "" : "";
    const subject = title || (prompt ? truncateText(prompt, 44) : "");
    if (engine && subject) return `${engine} · ${truncateText(subject, 48)}`;
    if (engine) return `${engine} · 协同处理`;
    return subject ? truncateText(subject, 56) : "并行处理";
  }

  if (lower === "independent_verify" || lower.endsWith("__independent_verify")) {
    const focus = typeof rec?.focusPoints === "string" && rec.focusPoints.trim()
      ? rec.focusPoints.trim()
      : (typeof rec?.objective === "string" ? rec.objective.trim() : "");
    return focus ? `检查成果 · ${truncateText(focus, 48)}` : "检查成果";
  }

  if (lower === "team_handoff" || lower.endsWith("__team_handoff")) {
    const subject = typeof rec?.subject === "string" ? rec.subject.trim() : "";
    const intent = typeof rec?.intent === "string" ? rec.intent.trim() : "";
    const prefix = intent === "revision"
      ? "交回修改"
      : intent === "report_back"
        ? "交回结果"
        : "邀请伙伴协助";
    return subject ? `${prefix} · ${truncateText(subject, 48)}` : prefix;
  }

  const mediaStep = parseMediaToolStep(name, rec);
  if (mediaStep) {
    return mediaStep.meta.modelBadge
      ? `${mediaStep.title} · ${mediaStep.meta.modelBadge}`
      : mediaStep.title;
  }

  if (lower.startsWith("mcp__")) {
    const parts = name.split("__").filter(Boolean);
    if (parts.length >= 3) {
      const serverLabel = /^keyline-[0-9a-f]{8}$/i.test(parts[1]!) ? "keyline" : parts[1]!;
      return `${serverLabel} · ${parts.slice(2).join("__")}`;
    }
  }

  return name;
}

function acpTraceToolOutput(update: Record<string, unknown>, toolName?: string): string | undefined {
  const maxChars = toolName && isMediaToolName(toolName) ? MEDIA_TOOL_MAX_PAYLOAD_BYTES : 2_400;
  // Preserve structured rawOutput (e.g. exit_code) ahead of an ACP text preview.
  const output = extractToolResultContent(update.content, maxChars)
    ?? (toolName ? serializeToolPayloadForTrace(toolName, update.rawOutput ?? update.output, maxChars) : stringifyMaybe(update.rawOutput ?? update.output, maxChars));
  if (output || !Array.isArray(update.content)) return output;
  return extractToolResultContent(update.content.flatMap((part) => {
    const nested = part?.type === "content" ? asRecord(part.content) : undefined;
    return nested?.type === "text" && typeof nested.text === "string" ? [nested.text] : [];
  }), maxChars);
}

function acpTraceToolName(update: Record<string, unknown>): string {
  const kind = typeof update.kind === "string" ? update.kind.toLowerCase() : "";
  const rawName = typeof update.name === "string" ? update.name.trim().toLowerCase() : "";
  const rawIn = asRecord(update.rawInput);
  const subagentType = typeof rawIn?.TypeName === "string" ? rawIn.TypeName.trim().toLowerCase()
    : (typeof rawIn?.typeName === "string" ? rawIn.typeName.trim().toLowerCase() : "");
  const isNativeImageTool =
    ((rawName === "invoke_subagent" || rawName === "subagent")
      && (subagentType === "image-generator" || subagentType === "image_generator"))
    || rawName === "image-generator"
    || rawName === "image_generator"
    || rawName === "generate_image"
    || rawName === "image_generation";

  if (kind === "execute") {
    // AGY wraps MCP calls as execute. Only its explicit envelope identifies the
    // tool for display. Permission requests are classified separately.
    if (update.name === "call_mcp_tool") {
      const server = rawIn?.ServerName;
      const tool = rawIn?.ToolName;
      const validPart = (s: unknown): s is string =>
        typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(s) && !s.includes("__");
      if (validPart(server) && validPart(tool)) return `mcp__${server}__${tool}`;
    }
    if (isNativeImageTool) {
      return rawName === "invoke_subagent" || rawName === "subagent" ? "image-generator" : rawName;
    }
    return "command_execution";
  }
  if (isNativeImageTool) {
    return rawName === "invoke_subagent" || rawName === "subagent" ? "image-generator" : rawName;
  }
  if (kind === "edit" || kind === "delete" || kind === "move") return "file_change";
  if (kind === "read") return "read_file";
  if (kind === "search") return "grep";
  if (kind === "fetch") return "web_fetch";
  return String(update.title ?? update.name ?? "tool");
}

export interface ParseStructuredCliLineOptions {
  /** Resolves a previously seen tool call ID to its tool name before bounding tool results. */
  resolveToolName?: (toolCallId: string) => string | undefined;
}

/**
 * Known CLI JSONL / stream-json frame `type` values that carry no visible action
 * on their own (heartbeat, lifecycle markers, metadata) and should still be treated
 * as recognized protocol frames rather than plain text.
 * Unknown `type` values (e.g. A2UI `"Card"`, JSON schema `"object"`, user payloads)
 * must return `null` so plain-text streams never swallow Markdown JSON lines.
 */
const SILENT_PROTOCOL_FRAME_TYPES: ReadonlySet<string> = new Set([
  "ping",
  "keep_alive",
  "keepalive",
  "heartbeat",
  "metadata",
  "message_start",
  "message_delta",
  "message_stop",
  "message_end",
  "content_block_start",
  "content_block_stop",
  "agent_start",
  "agent_end",
  "turn_start",
  "turn_end",
  "tool_execution_update",
  "progress",
  "auth_status",
  "control_request",
  "control_response",
  "hook_started",
  "hook_progress",
  "hook_response",
  "auto_compaction_start",
  "auto_compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "stream_event",
]);

/**
 * Parse a single structured JSON line from Codex CLI, Claude Code CLI, Gemini CLI,
 * ACP JSON-RPC, or compatible JSONL engines into unified actions.
 * Returns null if the line is not recognized JSON.
 */
export function parseStructuredCliLine(
  rawLine: string,
  options?: ParseStructuredCliLineOptions,
): ParsedStreamAction[] | null {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const actions: ParsedStreamAction[] = [];
  const type = typeof obj.type === "string" ? obj.type : "";

  // Check for ACP JSON-RPC notification frame (session/update)
  if (obj.method === "session/update" && asRecord(obj.params)) {
    const params = asRecord(obj.params)!;
    const update = asRecord(params.update) ?? params;
    const kind = String(update.sessionUpdate ?? update.type ?? "");
    if (kind === "agent_message_chunk") {
      const text = typeof asRecord(update.content)?.text === "string"
        ? String(asRecord(update.content)!.text)
        : (typeof update.text === "string" ? update.text : "");
      if (text) actions.push({ type: "text_delta", text, isAgentMessage: true });
      return actions;
    }
    if (kind === "agent_thought_chunk") {
      const text = typeof asRecord(update.content)?.text === "string"
        ? String(asRecord(update.content)!.text)
        : (typeof update.text === "string" ? update.text : "");
      if (text) actions.push({ type: "thinking", text, final: false });
      return actions;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = String(update.toolCallId ?? (kind === "tool_call" ? `acp-${Date.now()}` : ""));
      const title = typeof update.title === "string" ? update.title.trim() : "";
      const name = kind === "tool_call" ? acpTraceToolName(update) : undefined;
      const resolvedName = name ?? (id ? options?.resolveToolName?.(id) : undefined);
      if (name !== undefined) {
        actions.push({
          type: "tool_start",
          id,
          name,
          label: title || summarizeToolCallLabel(name, update.rawInput),
          input: serializeToolPayloadForTrace(name, update.rawInput ?? update.locations),
        });
      }
      // Fast calls can finish in the initial notification with no later update.
      const rawStatus = typeof update.status === "string" ? update.status.trim().toLowerCase() : "";
      const isCancelledOrRejected = rawStatus === "cancelled"
        || rawStatus === "canceled"
        || rawStatus === "rejected"
        || rawStatus === "denied";
      const status = rawStatus === "failed" || rawStatus === "error" || isCancelledOrRejected
        ? "failed"
        : rawStatus === "completed"
          ? "completed"
          : undefined;
      if (status) {
        const output = acpTraceToolOutput(update, resolvedName);
        const cleanErr = status === "failed"
          ? (extractStructuredMediaErrorMessage(output) || output || (isCancelledOrRejected ? "操作已拒绝或取消" : "工具执行失败"))
          : undefined;
        actions.push({
          type: "tool_end",
          id,
          ...(name ? { name } : {}),
          ...(title ? { label: title } : {}),
          status,
          ...(output ? { output } : {}),
          ...(cleanErr ? { error: cleanErr } : {}),
        });
      }
      return actions;
    }
    if (kind === "plan" && Array.isArray(update.entries)) {
      actions.push({
        type: "tool_end",
        id: "acp-plan",
        name: "plan",
        label: "更新任务清单",
        status: "completed",
        output: stringifyMaybe({ items: update.entries }),
      });
      return actions;
    }
    return actions;
  }

  // Claude Code --include-partial-messages wrapper: { type: "stream_event", event: { ... } }
  if (type === "stream_event" && asRecord(obj.event)) {
    return parseStructuredCliLine(JSON.stringify(obj.event), options);
  }

  // Passive rate-limit / quota stream events (Claude rate_limit_event, Codex token_count / rate_limits)
  if (
    type === "rate_limit_event"
    || type === "token_count"
    || obj.rate_limit_info !== undefined
    || obj.rate_limits !== undefined
    || obj.rateLimits !== undefined
  ) {
    const rateLimit = parseStreamRateLimitObject(obj);
    if (rateLimit) {
      actions.push({ type: "rate_limit", ...rateLimit });
      if (type === "rate_limit_event" || type === "token_count") {
        return actions;
      }
    } else if (type === "rate_limit_event") {
      return actions;
    }
  }

  // Session / init frames across Codex, Claude Code, Gemini CLI, Antigravity CLI
  const topSessionId = typeof obj.thread_id === "string" ? obj.thread_id
    : typeof obj.session_id === "string" ? obj.session_id
      : typeof obj.sessionId === "string" ? obj.sessionId
        : typeof obj.conversation_id === "string" ? obj.conversation_id : undefined;
  const topModel = typeof obj.model === "string" ? obj.model : undefined;

  // Antigravity CLI (`agy --output-format stream-json`) event-envelope frames
  if (!type && typeof obj.event === "string" && obj.event) {
    const agyEvent = obj.event;
    if (agyEvent === "result") {
      const resObj = asRecord(obj.result);
      const convId = typeof resObj?.conversation_id === "string" && resObj.conversation_id.trim()
        ? resObj.conversation_id.trim()
        : topSessionId;
      if (convId) actions.push({ type: "session", sessionId: convId, model: topModel });
      const usage = extractUsageObject(resObj?.usage ?? obj.usage, topModel);
      if (usage) actions.push({ type: "usage", usage });
      const status = typeof resObj?.status === "string" ? resObj.status.toUpperCase() : "";
      const errText = typeof resObj?.error === "string" && resObj.error.trim()
        ? resObj.error.trim()
        : undefined;
      if (status === "ERROR" || resObj?.finished_reason === "error" || errText) {
        const msg = errText || unwrapStructuredError(resObj ?? obj);
        if (msg) actions.push({ type: "error", message: msg, raw: trimmed });
      } else if (typeof resObj?.response === "string" && resObj.response.trim()) {
        actions.push({ type: "final_result", text: resObj.response.trim() });
      }
      return actions;
    }
    if (topSessionId) actions.push({ type: "session", sessionId: topSessionId, model: topModel });
    const text = typeof obj.text === "string" ? obj.text
      : typeof obj.delta === "string" ? obj.delta : "";
    if (text) {
      actions.push({ type: "text_delta", text, isAgentMessage: true });
    }
    return actions;
  }

  if (type === "thread.started") {
    actions.push({ type: "session", sessionId: topSessionId, model: topModel });
    return actions;
  }
  if (type === "turn.started") {
    actions.push({ type: "turn_start" });
    return actions;
  }
  if (type === "turn.completed") {
    const usage = extractUsageObject(obj.usage, topModel);
    if (usage) actions.push({ type: "usage", usage });
    return actions;
  }
  if (type === "turn.failed" || type === "error") {
    const msg = unwrapStructuredError(obj.error ?? obj.message ?? obj);
    if (msg && !(type === "error" && isTransientRetryMessage(msg))) {
      actions.push({ type: "error", message: msg, raw: trimmed });
    }
    return actions;
  }

  // Codex CLI items: item.started / item.updated / item.completed
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = asRecord(obj.item);
    if (!item) return actions;
    const itemType = typeof item.type === "string" ? item.type : "";
    const itemId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `codex-${itemType}`;
    const isCompleted = type === "item.completed";
    const isItemUpdate = type === "item.updated";

    if (itemType === "agent_message") {
      if (isCompleted && typeof item.text === "string" && item.text) {
        actions.push({ type: "text_delta", text: item.text, isAgentMessage: true });
      }
      return actions;
    }

    if (itemType === "reasoning") {
      const text = extractReasoningText(item);
      if (text) actions.push({ type: "thinking", id: itemId, text, final: isCompleted });
      return actions;
    }

    if (itemType === "command_execution") {
      const rawCommand = typeof item.command === "string"
        ? item.command
        : Array.isArray(item.command) ? item.command.map(String).join(" ") : "";
      const cleanCmd = unwrapShellCommand(rawCommand);
      const label = truncateText(cleanCmd.split(/\r?\n/)[0]?.trim() || "运行命令", 84);
      const exitCode = asNumber(item.exit_code);
      const inputPayload = stringifyMaybe({
        command: cleanCmd || rawCommand,
        ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
      });
      if (!isCompleted) {
        actions.push({
          type: "tool_start",
          id: itemId,
          name: "command_execution",
          label,
          input: inputPayload,
          ...(isItemUpdate ? { isUpdate: true } : {}),
        });
      } else {
        const failed = item.status === "failed" || item.status === "declined" || (exitCode !== undefined && exitCode !== 0);
        const output = typeof item.aggregated_output === "string" && item.aggregated_output.trim()
          ? truncateText(stripAnsi(item.aggregated_output), 2_400) : undefined;
        actions.push({
          type: "tool_end",
          id: itemId,
          name: "command_execution",
          label,
          input: inputPayload,
          status: failed ? "failed" : "completed",
          ...(output ? { output } : {}),
          ...(failed ? { error: exitCode !== undefined ? `命令退出码 ${exitCode}` : "命令执行失败" } : {}),
        });
      }
      return actions;
    }

    if (itemType === "file_change") {
      const changes = normalizeFileChanges(item.changes);
      const label = changes.length === 1
        ? shortPath(changes[0]!.path)
        : changes.length > 1
          ? `${shortPath(changes[0]!.path)} 等 ${changes.length} 个文件`
          : "修改文件";
      const inputPayload = stringifyMaybe({ changes });
      if (!isCompleted) {
        actions.push({ type: "tool_start", id: itemId, name: "file_change", label, input: inputPayload, ...(isItemUpdate ? { isUpdate: true } : {}) });
      } else {
        const failed = item.status === "failed";
        actions.push({
          type: "tool_end",
          id: itemId,
          name: "file_change",
          label,
          input: inputPayload,
          status: failed ? "failed" : "completed",
          ...(failed ? { error: "文件修改未能应用" } : {}),
        });
      }
      return actions;
    }

    if (itemType === "mcp_tool_call") {
      const server = typeof item.server === "string" ? item.server.trim() : "";
      const tool = typeof item.tool === "string" ? item.tool.trim() : "mcp_tool_call";
      const name = server ? `mcp__${server}__${tool}` : tool;
      const label = server ? `${server} · ${tool}` : tool;
      const inputPayload = serializeToolPayloadForTrace(name, item.arguments);
      if (!isCompleted) {
        actions.push({ type: "tool_start", id: itemId, name, label, input: inputPayload, ...(isItemUpdate ? { isUpdate: true } : {}) });
      } else {
        const errText = item.error ? unwrapStructuredError(item.error) : undefined;
        const resultRec = asRecord(item.result);
        const failed = item.status === "failed" || Boolean(errText) || resultRec?.isError === true;
        const outBudget = isMediaToolName(name) ? MEDIA_TOOL_MAX_PAYLOAD_BYTES : 2_400;
        const output = extractToolResultContent(resultRec?.content, outBudget)
          ?? serializeToolPayloadForTrace(name, item.result, outBudget);
        const resolvedErr = errText ?? (failed ? extractStructuredMediaErrorMessage(output) : undefined);
        actions.push({
          type: "tool_end",
          id: itemId,
          name,
          label,
          input: inputPayload,
          status: failed ? "failed" : "completed",
          ...(output ? { output } : {}),
          ...(failed ? { error: resolvedErr || "MCP 工具调用失败" } : {}),
        });
      }
      return actions;
    }

    if (itemType === "web_search") {
      const actionRec = asRecord(item.action);
      const query = typeof item.query === "string" && item.query.trim()
        ? item.query.trim()
        : (typeof actionRec?.query === "string" ? actionRec.query.trim() : "");
      const label = query ? truncateText(query, 72) : "搜索网页";
      const inputPayload = stringifyMaybe(query ? { query } : item.action);
      if (!isCompleted) {
        actions.push({ type: "tool_start", id: itemId, name: "web_search", label, input: inputPayload, ...(isItemUpdate ? { isUpdate: true } : {}) });
      } else {
        actions.push({
          type: "tool_end",
          id: itemId,
          name: "web_search",
          label,
          input: inputPayload,
          status: item.status === "failed" ? "failed" : "completed",
        });
      }
      return actions;
    }

    if (itemType === "todo_list") {
      const items = normalizePlanItems(item.items);
      const outputPayload = stringifyMaybe({ items });
      if (!isCompleted) {
        actions.push({ type: "tool_start", id: itemId, name: "todo_list", label: "更新任务清单", ...(isItemUpdate ? { isUpdate: true } : {}) });
      } else {
        actions.push({
          type: "tool_end",
          id: itemId,
          name: "todo_list",
          label: "更新任务清单",
          status: "completed",
          output: outputPayload,
        });
      }
      return actions;
    }

    if (itemType === "image_view" || itemType === "imageView") {
      const rawPath = typeof item.path === "string" ? item.path.trim() : "";
      const display = rawPath ? formatToolImageTitlePath(rawPath) : "";
      const label = display ? `查看图片 ${truncateText(display, 80)}` : "查看图片";
      if (!isCompleted) {
        actions.push({
          type: "tool_start",
          id: itemId,
          name: "image_view",
          label,
          ...(rawPath ? { input: rawPath } : {}),
          ...(isItemUpdate ? { isUpdate: true } : {}),
        });
      } else {
        actions.push({
          type: "tool_end",
          id: itemId,
          name: "image_view",
          label,
          ...(rawPath ? { input: rawPath } : {}),
          status: item.status === "failed" ? "failed" : "completed",
        });
      }
      return actions;
    }

    if (itemType === "image_generation" || itemType === "image_generation_call") {
      const readField = (...vals: unknown[]): string => {
        for (const v of vals) {
          if (typeof v === "string" && v.trim()) return v.trim();
        }
        return "";
      };
      const prompt = readField(item.prompt, item.revised_prompt, item.revisedPrompt);
      const model = readField(item.model);
      const size = readField(item.size);
      const quality = readField(item.quality);
      const background = readField(item.background);
      const outputFormat = readField(item.output_format, item.outputFormat);
      const inputObj: Record<string, unknown> = {
        ...(prompt ? { prompt } : {}),
        ...(model ? { model } : {}),
        ...(size ? { size } : {}),
        ...(quality ? { quality } : {}),
        ...(background ? { background } : {}),
        ...(outputFormat ? { output_format: outputFormat } : {}),
      };
      const inputPayload = Object.keys(inputObj).length > 0
        ? boundMediaAwareToolPayload("image_generation", JSON.stringify(inputObj), 1_600, MEDIA_TOOL_MAX_PAYLOAD_BYTES)
        : undefined;
      const label = summarizeToolCallLabel("image_generation", inputObj);
      if (!isCompleted) {
        actions.push({
          type: "tool_start",
          id: itemId,
          name: "image_generation",
          label,
          ...(inputPayload ? { input: inputPayload } : {}),
          ...(isItemUpdate ? { isUpdate: true } : {}),
        });
      } else {
        const statusRaw = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
        const failed = statusRaw === "failed"
          || statusRaw === "cancelled"
          || statusRaw === "canceled"
          || statusRaw === "declined"
          || statusRaw === "error"
          || Boolean(item.error);
        const revisedPrompt = readField(item.revised_prompt, item.revisedPrompt);
        const rawResult = readField(item.result);
        const resultAsPath = rawResult && rawResult.length <= 512 && !rawResult.startsWith("data:") && isDisplayableImagePath(rawResult)
          ? rawResult
          : "";
        const savedPath = readField(item.saved_path, item.savedPath, item.path, resultAsPath);
        const outputObj: Record<string, unknown> = {
          ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
          ...(model ? { model } : {}),
          ...(size ? { size } : {}),
          ...(savedPath ? { saved_path: savedPath, path: savedPath } : {}),
          ...(typeof item.status === "string" && item.status.trim() ? { status: item.status.trim() } : {}),
        };
        const outputPayload = Object.keys(outputObj).length > 0
          ? boundMediaAwareToolPayload("image_generation", JSON.stringify(outputObj), 2_400, MEDIA_TOOL_MAX_PAYLOAD_BYTES)
          : undefined;
        actions.push({
          type: "tool_end",
          id: itemId,
          name: "image_generation",
          label,
          ...(inputPayload ? { input: inputPayload } : {}),
          ...(outputPayload ? { output: outputPayload } : {}),
          status: failed ? "failed" : "completed",
          ...(failed ? { error: unwrapStructuredError(item.error) || "图片生成失败" } : {}),
        });
      }
      return actions;
    }

    if (itemType === "error") {
      const msg = unwrapStructuredError(item.message ?? item.error ?? item);
      if (msg) actions.push({ type: "error", message: msg, raw: trimmed });
      return actions;
    }

    return actions;
  }

  // Claude Code system / assistant / user / content_block_delta / result
  if (type === "system") {
    const subtype = typeof obj.subtype === "string" ? obj.subtype : "";
    if (subtype === "init" || topSessionId || topModel) {
      actions.push({ type: "session", sessionId: topSessionId, model: topModel });
    }
    if (subtype === "hook_response" && (obj.outcome === "error" || (typeof obj.exit_code === "number" && obj.exit_code !== 0))) {
      const msg = unwrapStructuredError(obj.stderr ?? obj.output ?? obj.error);
      if (msg) actions.push({ type: "error", message: msg, raw: trimmed });
    }
    return actions;
  }

  if (type === "init" || type === "session") {
    // Gemini CLI stream-json init / DeepSeek Harness (dsh --json) / Pi Coding Agent (--mode json) session
    const sessionId = topSessionId
      ?? (type === "session" && typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : undefined);
    actions.push({ type: "session", sessionId, model: topModel });
    return actions;
  }

  // DeepSeek Harness (dsh --profile headless --json) NDJSON stream events
  if (type === "thinking") {
    const text = typeof obj.text === "string" ? obj.text.trim()
      : typeof obj.thinking === "string" ? obj.thinking.trim() : "";
    if (text) actions.push({ type: "thinking", text, final: true });
    return actions;
  }

  if (type === "text") {
    const partText = asRecord(obj.part)?.text;
    const text = typeof obj.text === "string" && obj.text
      ? obj.text
      : (typeof partText === "string" && partText ? partText : "");
    if (text) {
      actions.push({ type: "text_delta", text, isAgentMessage: true });
    }
    return actions;
  }

  if (type === "tool_call") {
    const toolCallObj = asRecord(obj.tool_call);
    const firstNestedKey = toolCallObj ? Object.keys(toolCallObj)[0] : undefined;
    const nestedCall = firstNestedKey ? asRecord(toolCallObj?.[firstNestedKey]) : undefined;
    const name = typeof obj.tool === "string" ? obj.tool
      : typeof obj.name === "string" ? obj.name
        : firstNestedKey ? firstNestedKey.replace(/ToolCall$/i, "") : "tool";
    const id = typeof obj.callId === "string" && obj.callId.trim() ? obj.callId.trim()
      : typeof obj.call_id === "string" && obj.call_id.trim() ? obj.call_id.trim()
        : typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `tool-${name}`;
    const params = obj.input ?? obj.arguments ?? obj.args ?? nestedCall?.args;
    const subtype = typeof obj.subtype === "string" ? obj.subtype.toLowerCase() : "";
    if (subtype === "completed" || subtype === "failed" || subtype === "error") {
      const resultRec = asRecord(nestedCall?.result);
      const errRec = resultRec?.rejected ?? resultRec?.error ?? obj.error;
      const failed = subtype === "failed" || subtype === "error" || Boolean(errRec);
      const output = extractToolResultContent(
        resultRec?.success ?? nestedCall?.result ?? obj.result ?? obj.output,
        isMediaToolName(name) ? MEDIA_TOOL_MAX_PAYLOAD_BYTES : 2_400,
      );
      actions.push({
        type: "tool_end",
        id,
        name,
        label: summarizeToolCallLabel(name, params),
        input: serializeToolPayloadForTrace(name, params),
        status: failed ? "failed" : "completed",
        ...(output ? { output } : {}),
        ...(failed ? { error: unwrapStructuredError(errRec) || output || "工具执行失败" } : {}),
      });
      return actions;
    }
    actions.push({
      type: "tool_start",
      id,
      name,
      label: summarizeToolCallLabel(name, params),
      input: serializeToolPayloadForTrace(name, params),
    });
    return actions;
  }

  // Pi Coding Agent (--mode json) events
  if (type === "tool_execution_start") {
    const name = typeof obj.toolName === "string" ? obj.toolName : (typeof obj.name === "string" ? obj.name : "tool");
    const id = typeof obj.toolCallId === "string" && obj.toolCallId.trim() ? obj.toolCallId.trim() : `pi-${name}`;
    actions.push({
      type: "tool_start",
      id,
      name,
      label: summarizeToolCallLabel(name, obj.args),
      input: serializeToolPayloadForTrace(name, obj.args),
    });
    return actions;
  }

  if (type === "tool_execution_end") {
    const name = typeof obj.toolName === "string" ? obj.toolName : (typeof obj.name === "string" ? obj.name : "tool");
    const id = typeof obj.toolCallId === "string" && obj.toolCallId.trim() ? obj.toolCallId.trim() : `pi-${name}`;
    const failed = obj.isError === true;
    const output = extractToolResultContent(obj.result, isMediaToolName(name) ? MEDIA_TOOL_MAX_PAYLOAD_BYTES : 2_400);
    actions.push({
      type: "tool_end",
      id,
      name,
      status: failed ? "failed" : "completed",
      ...(output ? { output } : {}),
      ...(failed ? { error: output || "工具执行失败" } : {}),
    });
    return actions;
  }

  if (type === "message_update" && asRecord(obj.assistantMessageEvent)) {
    const evt = asRecord(obj.assistantMessageEvent)!;
    if (evt.type === "text_delta" && typeof evt.delta === "string" && evt.delta) {
      actions.push({ type: "text_delta", text: evt.delta, isAgentMessage: true });
    } else if (evt.type === "thinking_delta" && typeof evt.delta === "string" && evt.delta) {
      actions.push({ type: "thinking", text: evt.delta, final: false });
    }
    return actions;
  }

  if (type === "turn_end" && asRecord(obj.message)) {
    const message = asRecord(obj.message)!;
    const msgModel = typeof message.model === "string" && message.model.trim() ? message.model.trim() : topModel;
    const usageObj = asRecord(message.usage);
    const costObj = asRecord(usageObj?.cost);
    const costUsd = asNumber(costObj?.total);
    const usage = extractUsageObject(usageObj, msgModel, costUsd);
    if (usage) actions.push({ type: "usage", usage });
    return actions;
  }

  // OpenCode / Crush JSONL events (step_start / step_finish / text part)
  if (type === "step_start") {
    if (topSessionId) actions.push({ type: "session", sessionId: topSessionId, model: topModel });
    actions.push({ type: "turn_start" });
    return actions;
  }

  if (type === "step_finish") {
    const part = asRecord(obj.part);
    const cost = asNumber(part?.cost ?? obj.cost);
    const usage = extractUsageObject(part?.tokens ?? obj.tokens ?? obj.usage, topModel, cost);
    if (usage) actions.push({ type: "usage", usage });
    return actions;
  }

  if (type === "status") {
    const phase = typeof obj.phase === "string" ? obj.phase : "";
    if (phase === "turn_start") {
      actions.push({ type: "turn_start" });
    } else if (phase === "step_end" && obj.usage) {
      const usage = extractUsageObject(obj.usage, topModel);
      if (usage) actions.push({ type: "usage", usage });
    } else if (phase === "turn_end") {
      const reason = asRecord(obj.reason);
      if (reason?.kind === "error") {
        const msg = unwrapStructuredError(reason.error ?? reason);
        if (msg) actions.push({ type: "error", message: msg, raw: trimmed });
      }
    }
    return actions;
  }

  if (type === "final") {
    if (topSessionId) actions.push({ type: "session", sessionId: topSessionId, model: topModel });
    const reason = asRecord(obj.reason);
    if (reason?.kind === "error") {
      const msg = unwrapStructuredError(reason.error ?? reason);
      if (msg) actions.push({ type: "error", message: msg, raw: trimmed });
    } else if (typeof obj.text === "string" && obj.text.trim()) {
      actions.push({ type: "final_result", text: obj.text.trim() });
    }
    return actions;
  }

  if (type === "assistant" && asRecord(obj.message)) {
    const message = asRecord(obj.message)!;
    const msgModel = typeof message.model === "string" ? message.model : topModel;
    if (topSessionId || msgModel) {
      actions.push({ type: "session", sessionId: topSessionId, model: msgModel });
    }
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      const part = asRecord(block);
      if (!part) continue;
      if (part.type === "thinking") {
        const text = typeof part.thinking === "string" ? part.thinking.trim()
          : (typeof part.text === "string" ? part.text.trim() : "");
        if (text) actions.push({ type: "thinking", text, final: true });
      } else if (part.type === "tool_use" && typeof part.name === "string") {
        const id = typeof part.id === "string" && part.id ? part.id : `tool-${part.name}`;
        actions.push({
          type: "tool_start",
          id,
          name: part.name,
          label: summarizeToolCallLabel(part.name, part.input),
          input: serializeToolPayloadForTrace(part.name, part.input),
        });
      } else if (part.type === "text" && typeof part.text === "string" && part.text) {
        actions.push({ type: "text_delta", text: part.text, isAgentMessage: true });
      }
    }
    const usage = extractUsageObject(message.usage, msgModel);
    if (usage) actions.push({ type: "usage", usage });
    return actions;
  }

  if (type === "user" && asRecord(obj.message)) {
    const message = asRecord(obj.message)!;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      const part = asRecord(block);
      if (!part || part.type !== "tool_result") continue;
      const toolUseId = typeof part.tool_use_id === "string" ? part.tool_use_id : "";
      if (!toolUseId) continue;
      const resolvedName = options?.resolveToolName?.(toolUseId);
      const output = extractToolResultContent(
        part.content,
        resolvedName && isMediaToolName(resolvedName) ? MEDIA_TOOL_MAX_PAYLOAD_BYTES : 2_400,
      );
      const isError = part.is_error === true;
      actions.push({
        type: "tool_end",
        id: toolUseId,
        status: isError ? "failed" : "completed",
        ...(output ? { output } : {}),
        ...(isError ? { error: extractStructuredMediaErrorMessage(output) || output || "工具执行失败" } : {}),
      });
    }
    return actions;
  }

  if (type === "content_block_delta" && asRecord(obj.delta)) {
    const delta = asRecord(obj.delta)!;
    if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      actions.push({ type: "thinking", text: delta.thinking, final: false });
    } else if (typeof delta.text === "string" && delta.text) {
      actions.push({ type: "text_delta", text: delta.text, isAgentMessage: true });
    }
    return actions;
  }

  // Gemini CLI stream-json: message / tool_use / tool_result
  if (type === "message") {
    if (obj.role === "assistant" && typeof obj.content === "string" && obj.content) {
      actions.push({ type: "text_delta", text: obj.content, isAgentMessage: true });
    }
    return actions;
  }

  if (type === "tool_use") {
    const name = typeof obj.tool_name === "string" ? obj.tool_name
      : typeof obj.name === "string" ? obj.name : "tool";
    const id = typeof obj.tool_id === "string" ? obj.tool_id
      : typeof obj.id === "string" ? obj.id : `tool-${name}`;
    const params = obj.parameters ?? obj.args ?? obj.input;
    actions.push({
      type: "tool_start",
      id,
      name,
      label: summarizeToolCallLabel(name, params),
      input: serializeToolPayloadForTrace(name, params),
    });
    return actions;
  }

  if (type === "tool_result") {
    const id = typeof obj.callId === "string" ? obj.callId
      : typeof obj.tool_id === "string" ? obj.tool_id
        : typeof obj.tool_use_id === "string" ? obj.tool_use_id
          : typeof obj.id === "string" ? obj.id : "";
    const isError = obj.status === "error" || obj.status === "failed" || obj.is_error === true;
    const toolName = (typeof obj.tool_name === "string" && obj.tool_name)
      || (id ? options?.resolveToolName?.(id) : undefined)
      || "";
    const output = extractToolResultContent(
      obj.output ?? obj.result ?? obj.content,
      toolName && isMediaToolName(toolName) ? MEDIA_TOOL_MAX_PAYLOAD_BYTES : 2_400,
    );
    if (id) {
      actions.push({
        type: "tool_end",
        id,
        ...(typeof obj.tool_name === "string" ? { name: obj.tool_name } : {}),
        status: isError ? "failed" : "completed",
        ...(output ? { output } : {}),
        ...(isError ? { error: extractStructuredMediaErrorMessage(output) || unwrapStructuredError(obj.error ?? output) || "工具执行失败" } : {}),
      });
    }
    return actions;
  }

  if (type === "result") {
    if (topSessionId) actions.push({ type: "session", sessionId: topSessionId, model: topModel });
    const costUsd = asNumber(obj.total_cost_usd);
    const usage = extractUsageObject(obj.usage ?? obj.stats, topModel, costUsd);
    if (usage) actions.push({ type: "usage", usage });
    if (obj.is_error === true || obj.status === "error") {
      const msg = unwrapStructuredError(obj.result ?? obj.error ?? obj.message ?? obj);
      if (msg) actions.push({ type: "error", message: msg, raw: trimmed });
    } else if (typeof obj.result === "string" && obj.result.trim()) {
      actions.push({ type: "final_result", text: obj.result.trim() });
    } else if (typeof obj.text === "string" && obj.text.trim()) {
      actions.push({ type: "final_result", text: obj.text.trim() });
    }
    return actions;
  }

  // Fallback for recognized generic JSON stream lines
  if (topSessionId) {
    actions.push({ type: "session", sessionId: topSessionId, model: topModel });
  }
  if ((!type || topSessionId) && typeof obj.text === "string" && obj.text) {
    actions.push({ type: "text_delta", text: obj.text, isAgentMessage: true });
    return actions;
  }

  // Recognized JSON frame even if no visible action (e.g. ping / metadata / content_block_stop)
  if (
    (type && SILENT_PROTOCOL_FRAME_TYPES.has(type))
    || obj.jsonrpc === "2.0"
    || topSessionId
  ) {
    return actions;
  }
  return null;
}

function visibleThinkingStep(step: ThinkingStep, internalLabels: ReadonlySet<string>): ThinkingStep[] {
  const { detail } = step;
  if (!detail) return [step];
  const footer = detail.match(/(?:^|\n\n)准备调用「([^」\n]+(?:」、「[^」\n]+)*)」。$/u);
  if (!footer) return [step];
  const labels = footer[1]!.split("」、「");
  const visible = labels.filter((label) => !internalLabels.has(label));
  if (visible.length === labels.length) return [step];
  if (!visible.length) return [];
  const preparation = `准备调用「${visible.join("」、「")}」。`;
  const note = detail.slice(0, footer.index);
  return [{ ...step, detail: note ? `${note}\n\n${preparation}` : preparation }];
}

export function classifyToolExecution(
  tool: ToolExecution,
  fallbackOrder: number,
  tr: ExecutionTraceTranslator = defaultTraceTranslator,
  nativeEngineLabel?: string,
): ExecutionStep {
  const lower = tool.name.trim().toLowerCase();
  const parsedInput = asRecord(tryParseJson(tool.input));
  const parsedOutput = asRecord(tryParseJson(tool.output));
  const order = tool.order ?? fallbackOrder;

  // 0. Keyline cross-engine or in-process subagent step
  if (isSubagentToolName(tool.name)) {
    const progress = parseSubagentProgressPayload(tool.output);
    const engineHint = typeof parsedInput?.engine === "string" && parsedInput.engine.trim()
      ? parsedInput.engine.trim()
      : (progress?.providerName ?? (lower.endsWith("subagent") && !lower.endsWith("run_engine_subagent") ? "Keyline AI" : ""));
    const titleHint = progress?.title
      || (typeof parsedInput?.title === "string" && parsedInput.title.trim() ? parsedInput.title.trim() : "")
      || (typeof parsedInput?.prompt === "string" && parsedInput.prompt.trim()
        ? truncateText(parsedInput.prompt.trim().split(/\r?\n/, 1)[0]!.trim(), 56)
        : "");
    const headline = progress
      ? [
          progress.providerName,
          progress.title ? truncateText(progress.title, 48) : (titleHint ? truncateText(titleHint, 48) : ""),
        ].filter(Boolean).join(" · ")
      : (tool.label?.trim() || [engineHint, titleHint].filter(Boolean).join(" · ") || tr("协同处理", "Delegated step"));
    const isDispatchedAsync = progress?.asyncMode === "async" || progress?.asyncMode === "detached";
    const resolvedStatus: ExecutionStep["status"] = isDispatchedAsync
      && tool.status === "completed"
      && progress?.status === "running"
      ? "completed"
      : (progress?.status ?? tool.status);
    const subtitle = resolvedStatus === "running" && progress?.status === "running" && progress.activeLabel
      ? progress.activeLabel
      : undefined;
    return {
      id: `tool-${tool.id}`,
      kind: "subagent",
      title: headline,
      ...(subtitle ? { subtitle } : {}),
      status: resolvedStatus,
      order,
      startedAt: progress?.startedAt ?? tool.startedAt,
      finishedAt: progress?.finishedAt ?? tool.finishedAt,
      subagent: progress ?? undefined,
      input: tool.input,
      output: progress?.output ?? tool.output,
      error: progress?.error ?? tool.error,
      tool,
    };
  }

  if (/(?:^|__)(?:task_plan_steps|team_plan_subtasks)$/.test(lower)) {
    const count = Array.isArray(parsedInput?.steps) ? parsedInput.steps.length : 0;
    return {
      id: `tool-${tool.id}`,
      kind: "mcp",
      title: count > 0
        ? tr(`派发 ${count} 个后台子任务`, `Schedule ${count} background ${count === 1 ? "subtask" : "subtasks"}`)
        : tr("派发后台子任务", "Schedule background subtasks"),
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: tool.error,
      tool,
    };
  }

  // 1. Command execution (including async_command_start)
  if (isCommandLikeToolName(lower)) {
    const rawCmd = typeof parsedInput?.command === "string" ? parsedInput.command
      : typeof parsedInput?.cmd === "string" ? parsedInput.cmd
        : "";
    const cleanCmd = rawCmd ? unwrapShellCommand(rawCmd) : "";
    const jobRec = asRecord(parsedOutput?.job);
    const exitCode = asNumber(
      parsedInput?.exit_code
      ?? parsedOutput?.exit_code
      ?? parsedOutput?.exitCode
      ?? jobRec?.exitCode
      ?? jobRec?.exit_code,
    );
    const explicitIntent = extractExplicitCommandIntent(parsedInput, cleanCmd ? undefined : tool.label);
    const title = explicitIntent
      ? truncateText(explicitIntent, 96)
      : cleanCmd
        ? truncateText(cleanCmd.split(/\r?\n/)[0]!.trim(), 96)
        : (tool.label?.trim() || (lower.includes("async_command_start") ? "启动后台命令" : "运行命令"));
    return {
      id: `tool-${tool.id}`,
      kind: "command",
      title,
      command: cleanCmd || undefined,
      exitCode,
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      output: tool.output ? stripAnsi(tool.output) : undefined,
      error: tool.error,
      tool,
    };
  }

  // 2. File change / edit / write
  if (lower === "file_change" || lower === "edit" || lower === "multiedit" || lower === "write"
    || lower === "notebookedit" || lower === "write_file" || lower === "replace"
    || lower === "edit_file" || lower === "create_file" || lower === "delete_file" || lower === "apply_patch"
    || lower === "str_replace_editor" || lower === "str_replace_based_edit_tool" || lower === "fs_write") {
    let files = normalizeFileChanges(parsedInput?.changes ?? parsedOutput?.changes);
    if (files.length === 0) {
      const targetPath = typeof parsedInput?.file_path === "string" ? parsedInput.file_path
        : typeof parsedInput?.path === "string" ? parsedInput.path
          : typeof parsedInput?.notebook_path === "string" ? parsedInput.notebook_path : "";
      if (targetPath) {
        const kind: FileChangeItem["kind"] =
          lower === "write" || lower === "write_file" || lower === "create_file" || lower === "fs_write" ? "add"
            : lower === "delete_file" ? "delete" : "update";
        files = [{ path: targetPath, kind }];
      }
    }
    const verb = tool.status === "running" ? "正在修改" : "已修改";
    const title = files.length === 1
      ? `${files[0]!.kind === "add" ? "写入" : files[0]!.kind === "delete" ? "删除" : "修改"} ${shortPath(files[0]!.path)}`
      : files.length > 1
        ? `${verb} ${files.length} 个文件`
        : (tool.label?.trim() || `${verb}文件`);
    return {
      id: `tool-${tool.id}`,
      kind: "file_change",
      title,
      files: files.length > 0 ? files : undefined,
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: tool.error,
      tool,
    };
  }

  const extractedImages = extractToolImages(tool);
  const stepImages = extractedImages.length > 0 ? extractedImages : undefined;

  // 2.5 Explicit image view (Codex image_view, view_image, etc.)
  if (lower === "image_view" || lower === "view_image" || lower === "read_image") {
    const firstPath = stepImages?.find((img) => img.kind === "path")?.path;
    const titleTarget = firstPath ? formatToolImageTitlePath(firstPath) : "";
    const title = titleTarget ? `查看图片 ${truncateText(titleTarget, 72)}` : "查看图片";
    return {
      id: `tool-${tool.id}`,
      kind: "image_view",
      title,
      ...(stepImages ? { images: stepImages } : {}),
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: tool.error,
      tool,
    };
  }

  // 3. File read / workspace search
  if (lower === "read" || lower === "read_file" || lower === "view_file" || lower === "fs_read"
    || lower === "grep" || lower === "search_file_content" || lower === "glob"
    || lower === "find_files" || lower === "ls" || lower === "list_directory" || lower === "fs_search") {
    const isSearch = lower === "grep" || lower === "search_file_content" || lower === "glob" || lower === "find_files" || lower === "fs_search";
    const isList = lower === "ls" || lower === "list_directory";
    if (!isSearch && !isList && stepImages?.length) {
      const firstPath = stepImages[0]?.path;
      const titleTarget = firstPath ? formatToolImageTitlePath(firstPath) : stepImages[0]!.name;
      return {
        id: `tool-${tool.id}`,
        kind: "image_view",
        title: `查看图片 ${truncateText(titleTarget, 72)}`,
        images: stepImages,
        status: tool.status,
        order,
        startedAt: tool.startedAt,
        finishedAt: tool.finishedAt,
        input: tool.input,
        output: tool.output,
        error: tool.error,
        tool,
      };
    }
    const target = typeof parsedInput?.pattern === "string" ? parsedInput.pattern
      : typeof parsedInput?.query === "string" ? parsedInput.query
        : typeof parsedInput?.file_path === "string" ? shortPath(parsedInput.file_path)
          : typeof parsedInput?.path === "string" ? shortPath(parsedInput.path)
            : (tool.label?.trim() || "");
    const action = isSearch ? "检索" : isList ? "查看目录" : "读取";
    const title = target ? `${action} ${truncateText(target, 80)}` : `${action}文件`;
    return {
      id: `tool-${tool.id}`,
      kind: "file_read",
      title,
      subtitle: typeof parsedInput?.path === "string" && isSearch ? shortPath(parsedInput.path) : undefined,
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: tool.error,
      tool,
    };
  }

  // 4. Web search / web fetch
  if (lower === "web_search" || lower === "websearch" || lower === "google_web_search"
    || lower === "webfetch" || lower === "web_fetch" || lower === "web_read") {
    const isFetch = lower === "webfetch" || lower === "web_fetch" || lower === "web_read";
    const query = typeof parsedInput?.query === "string" ? parsedInput.query.trim()
      : typeof parsedInput?.url === "string" ? parsedInput.url.trim()
        : (tool.label?.trim() || "");
    const prefix = isFetch
      ? (tool.status === "running" ? "正在读取网页" : "读取网页")
      : (tool.status === "running" ? "正在搜索网页" : "搜索网页");
    const title = query && query !== prefix && query !== "搜索网页"
      ? `${prefix} · ${truncateText(query, 76)}`
      : prefix;
    return {
      id: `tool-${tool.id}`,
      kind: "web_search",
      title,
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: tool.error,
      tool,
    };
  }

  // 5. Plan / checklist
  if (isPlanToolName(lower)) {
    const planItems = normalizePlanItems(
      parsedOutput?.steps ?? parsedOutput?.items ?? parsedOutput?.plan ?? parsedOutput?.todos
      ?? parsedInput?.steps ?? parsedInput?.plan ?? parsedInput?.todos ?? parsedInput?.items,
    );
    const planTitle = typeof parsedInput?.title === "string" && parsedInput.title.trim()
      ? parsedInput.title.trim()
      : (typeof parsedOutput?.title === "string" && parsedOutput.title.trim() ? parsedOutput.title.trim() : "");
    const doneCount = planItems.filter((item) => item.status === "completed").length;
    const title = planItems.length > 0
      ? (planTitle
          ? `${truncateText(planTitle, 40)} · ${doneCount}/${planItems.length} 已完成`
          : `执行计划 · ${doneCount}/${planItems.length} 已完成`)
      : (planTitle ? `更新执行计划 · ${truncateText(planTitle, 44)}` : (tool.label?.trim() || "更新执行计划"));
    return {
      id: `tool-${tool.id}`,
      kind: "plan",
      title,
      planItems: planItems.length > 0 ? planItems : undefined,
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: tool.error,
      tool,
    };
  }

  // 5.5 Non-LLM media generation tools (Keyline media tools + native engine image generation)
  const mediaOutputSource = parsedOutput
    ?? tool.output
    ?? (tool.error?.trim().startsWith("{") ? tool.error : undefined);
  const mediaStep = parseMediaToolStep(
    tool.name,
    parsedInput ?? tool.input,
    mediaOutputSource,
    tool.status,
    tr,
    tool.label,
    nativeEngineLabel,
  );
  if (mediaStep) {
    const cleanMediaError = extractStructuredMediaErrorMessage(tool.error)
      ?? (tool.status === "failed" && !tool.error ? extractStructuredMediaErrorMessage(tool.output) : undefined)
      ?? tool.error;
    return {
      id: `tool-${tool.id}`,
      kind: "media_gen",
      title: mediaStep.title,
      ...(mediaStep.subtitle ? { subtitle: mediaStep.subtitle } : {}),
      mediaMeta: mediaStep.meta,
      ...(stepImages ? { images: stepImages } : {}),
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: cleanMediaError,
      tool,
    };
  }

  // 6. MCP tool calls
  if (lower === "mcp_tool_call" || lower.startsWith("mcp__")) {
    const label = tool.label?.trim() || summarizeToolCallLabel(tool.name, tool.input);
    const isScreenshot = lower.endsWith("__browser_screenshot");
    return {
      id: `tool-${tool.id}`,
      kind: isScreenshot && stepImages?.length ? "image_view" : "mcp",
      title: isScreenshot && stepImages?.length ? `页面截图 ${stepImages[0]!.name}` : label,
      ...(stepImages ? { images: stepImages } : {}),
      status: tool.status,
      order,
      startedAt: tool.startedAt,
      finishedAt: tool.finishedAt,
      input: tool.input,
      output: tool.output,
      error: tool.error,
      tool,
    };
  }

  // 7. Generic / built-in / extension tools
  const displayName = tool.label?.trim() || tool.name;
  const title = tool.status === "running"
    ? tr(`正在调用 ${displayName}`, `Calling ${displayName}`)
    : tool.status === "failed"
      ? tr(`${displayName} 失败`, `${displayName} failed`)
      : displayName;
  return {
    id: `tool-${tool.id}`,
    kind: (lower === "reference_read" && stepImages?.length) ? "image_view" : "tool",
    title: (lower === "reference_read" && stepImages?.length) ? `查看图片 ${stepImages[0]!.name}` : title,
    ...(stepImages ? { images: stepImages } : {}),
    status: tool.status,
    order,
    startedAt: tool.startedAt,
    finishedAt: tool.finishedAt,
    input: tool.input,
    output: tool.output,
    error: tool.error,
    tool,
  };
}

export function parseCliLogsToTrace(
  logs: readonly CliLogRecord[],
  finalReplyText?: string,
  tr: ExecutionTraceTranslator = defaultTraceTranslator,
  nativeEngineLabel?: string,
): ParsedExecutionTrace {
  let sessionId: string | undefined;
  let model: string | undefined;
  let usage: RunUsage | undefined;
  let structuredCount = 0;

  const steps: ExecutionStep[] = [];
  const toolIndexById = new Map<string, number>();
  const thoughtIndexById = new Map<string, number>();
  const plainStdoutLines: string[] = [];
  let pendingNarration: { text: string; seq: number; createdAt?: number } | undefined;
  let orderCounter = 1;

  const promotePendingNarration = () => {
    if (!pendingNarration) return;
    const text = pendingNarration.text.trim();
    const { seq, createdAt } = pendingNarration;
    pendingNarration = undefined;
    if (!text) return;
    steps.push({
      id: `log-narration-${seq}`,
      kind: "thinking",
      title: tr("思考过程", "Thought process"),
      detail: text,
      status: "completed",
      order: seq,
      startedAt: createdAt,
      finishedAt: createdAt,
    });
  };

  for (const entry of logs) {
    const seq = entry.seq ?? orderCounter++;
    const rawLine = entry.line ?? "";
    const actions = entry.stream !== "stderr"
      ? parseStructuredCliLine(rawLine, {
          resolveToolName: (id) => {
            const idx = toolIndexById.get(id);
            return idx !== undefined ? steps[idx]?.tool?.name : undefined;
          },
        })
      : null;

    if (actions !== null) {
      structuredCount += 1;
      for (const action of actions) {
        switch (action.type) {
          case "session":
            if (action.sessionId) sessionId = action.sessionId;
            if (action.model) model = action.model;
            break;
          case "usage":
            usage = mergeUsage(usage, action.usage);
            break;
          case "thinking": {
            const key = action.id ?? `thought-${thoughtIndexById.size + 1}`;
            const existingIdx = action.id ? thoughtIndexById.get(key) : undefined;
            if (existingIdx !== undefined) {
              const prev = steps[existingIdx]!;
              steps[existingIdx] = {
                ...prev,
                detail: action.final ? action.text : `${prev.detail ?? ""}${action.text}`,
                status: action.final ? "completed" : "running",
                finishedAt: action.final ? entry.createdAt : prev.finishedAt,
              };
            } else {
              const idx = steps.length;
              thoughtIndexById.set(key, idx);
              steps.push({
                id: `log-thinking-${key}-${seq}`,
                kind: "thinking",
                title: tr("思考过程", "Thought process"),
                detail: action.text,
                status: action.final ? "completed" : "running",
                order: seq,
                startedAt: entry.createdAt,
                finishedAt: action.final ? entry.createdAt : undefined,
              });
            }
            break;
          }
          case "tool_start": {
            const existingIdx = toolIndexById.get(action.id);
            if (!action.isUpdate && existingIdx === undefined) {
              promotePendingNarration();
            }
            const prevStep = existingIdx !== undefined ? steps[existingIdx] : undefined;
            const prevTool = prevStep?.tool;
            const resolvedName = action.name || prevTool?.name || "tool";
            let mergedInput = action.input || prevTool?.input;
            if (prevTool?.input && action.input && (resolvedName === "image_generation" || isMediaToolName(resolvedName, action.input))) {
              const prevObj = asRecord(tryParseJson(prevTool.input));
              const nextObj = asRecord(tryParseJson(action.input));
              if (prevObj && nextObj) {
                mergedInput = boundMediaAwareToolPayload(resolvedName, JSON.stringify({ ...prevObj, ...nextObj }), 1_600, MEDIA_TOOL_MAX_PAYLOAD_BYTES);
              }
            }
            const toolExec: ToolExecution = {
              id: action.id,
              name: resolvedName,
              label: action.label || prevTool?.label,
              input: mergedInput,
              status: "running",
              startedAt: prevTool?.startedAt ?? entry.createdAt,
              order: prevStep?.order ?? seq,
            };
            const classified = classifyToolExecution(toolExec, toolExec.order ?? seq, tr, nativeEngineLabel);
            if (existingIdx !== undefined) {
              steps[existingIdx] = classified;
            } else {
              toolIndexById.set(action.id, steps.length);
              steps.push(classified);
            }
            break;
          }
          case "tool_end": {
            const existingIdx = toolIndexById.get(action.id);
            const isOneShotToolEnd = Boolean(
              action.id
              && action.name
              && existingIdx === undefined
              && action.name !== "plan"
              && action.name !== "todo_list",
            );
            if (isOneShotToolEnd) {
              promotePendingNarration();
            }
            const prevStep = existingIdx !== undefined ? steps[existingIdx] : undefined;
            const prevTool = prevStep?.tool;
            const resolvedName = action.name || prevTool?.name || "tool";
            let mergedInput = action.input || prevTool?.input;
            if (prevTool?.input && action.input && (resolvedName === "image_generation" || isMediaToolName(resolvedName, action.input))) {
              const prevObj = asRecord(tryParseJson(prevTool.input));
              const nextObj = asRecord(tryParseJson(action.input));
              if (prevObj && nextObj) {
                mergedInput = boundMediaAwareToolPayload(resolvedName, JSON.stringify({ ...prevObj, ...nextObj }), 1_600, MEDIA_TOOL_MAX_PAYLOAD_BYTES);
              }
            }
            const mergedTool: ToolExecution = {
              id: action.id,
              name: resolvedName,
              label: action.label || prevTool?.label,
              input: mergedInput,
              output: action.output ?? prevTool?.output,
              error: action.error ?? prevTool?.error,
              status: action.status,
              startedAt: prevTool?.startedAt ?? entry.createdAt,
              finishedAt: entry.createdAt,
              order: prevStep?.order ?? seq,
            };
            const classified = classifyToolExecution(mergedTool, mergedTool.order ?? seq, tr, nativeEngineLabel);
            if (existingIdx !== undefined) {
              steps[existingIdx] = classified;
            } else {
              toolIndexById.set(action.id, steps.length);
              steps.push(classified);
            }
            break;
          }
          case "text_delta":
            if (action.isAgentMessage && action.text.trim()) {
              pendingNarration = { text: action.text.trim(), seq, createdAt: entry.createdAt };
            }
            break;
          case "error":
          case "turn_start":
          case "final_result":
            break;
        }
      }
      continue;
    }

    // Raw stderr is process-level diagnostics (Rust tracing, approval notices, etc.),
    // never an agent execution step. Truncated JSONL frames are also skipped.
    if (entry.stream === "stderr") continue;
    if (isNoiseLogLine(rawLine)) continue;
    const cleaned = stripAnsi(rawLine).trim();
    if (!cleaned || TRUNCATED_JSON_FRAME_RE.test(cleaned)) continue;
    plainStdoutLines.push(cleaned);
  }

  // For plain-text CLIs (no structured JSONL), attach terminal output if it adds info beyond final reply
  const normalizedReply = finalReplyText?.trim() ?? "";
  if (structuredCount === 0 && plainStdoutLines.length > 0) {
    const joined = plainStdoutLines.join("\n").trim();
    if (joined && joined !== normalizedReply) {
      steps.push({
        id: "log-terminal",
        kind: "terminal",
        title: `终端输出 · ${plainStdoutLines.length} 行`,
        output: truncateText(joined, 3_000),
        status: "completed",
        order: orderCounter++,
      });
    }
  }

  return {
    steps: steps.sort((a, b) => a.order - b.order),
    usage,
    sessionId,
    model: model ?? usage?.model,
    hasRawLogs: logs.length > 0,
    rawLogCount: logs.length,
    structuredFromLogs: structuredCount > 0,
  };
}

export function filterToolsForSegmentWindow(
  tools: readonly ToolExecution[],
  window?: RunTraceSegmentWindow,
): ToolExecution[] {
  if (!window) return [...tools];
  return tools.filter((t) => {
    const at = t.startedAt ?? t.finishedAt;
    if (t.status === "running" || at === undefined) return Boolean(window.isTail);
    if (window.afterAt !== undefined && at <= window.afterAt) return false;
    if (window.untilAt !== undefined && at > window.untilAt) return false;
    return true;
  });
}

export function filterThinkingForSegmentWindow(
  thinking: readonly ThinkingStep[],
  window?: RunTraceSegmentWindow,
  runStatus?: string,
): ThinkingStep[] {
  if (!window) return [...thinking];
  return thinking.filter((s) => {
    const isRunningThought = runStatus === "running" && s.finishedAt === undefined;
    if (isRunningThought) return Boolean(window.isTail);
    if (window.afterAt !== undefined && s.startedAt <= window.afterAt) return false;
    if (window.untilAt !== undefined && s.startedAt > window.untilAt) return false;
    return true;
  });
}

export function buildRunExecutionTrace(
  run: Run,
  cliLogs?: readonly CliLogRecord[],
  finalReplyText?: string,
  options?: {
    disableLogStepFallback?: boolean;
    approvals?: readonly ApprovalRequest[];
    translate?: ExecutionTraceTranslator;
    nativeEngineLabel?: string;
  },
): ParsedExecutionTrace {
  const tr = options?.translate ?? defaultTraceTranslator;
  const resolvedNativeEngine = options?.nativeEngineLabel ?? resolveNativeMediaEngineLabel({
    runtimeProviderId: run.runtimeProviderId,
    runtimeKind: run.runtimeKind,
  });
  const running = run.status === "running";
  const recordedTools = run.tools ?? [];
  const internalLabels = new Set([INTERNAL_OVERVIEW_TOOL, LEGACY_OVERVIEW_LABEL]);
  const visibleTools = recordedTools.filter(({ name, label }) => {
    if (name !== INTERNAL_OVERVIEW_TOOL) return true;
    if (label) internalLabels.add(label);
    return false;
  });

  const visibleThinking = (run.thinking ?? []).flatMap((step) => visibleThinkingStep(step, internalLabels));
  const phase = run.phase ?? (recordedTools.some((t) => t.status === "running") ? "tool" : "thinking");
  const preparing = running && (phase === "thinking" || (phase === "tool" && !visibleTools.some((t) => t.status === "running")));
  const activeThinking = preparing
    ? visibleThinking.filter((s) => s.finishedAt === undefined).at(-1)
    : undefined;

  const runSteps: ExecutionStep[] = [];
  for (const step of visibleThinking) {
    const isActive = step === activeThinking;
    const detail = step.detail?.trim() || (isActive ? run.draftText?.trim() : "") || "";
    // Never invent placeholder text when the engine has not emitted real reasoning content.
    if (!detail) continue;
    runSteps.push({
      id: `thinking-${step.id}`,
      kind: "thinking",
      title: isActive ? tr("正在思考", "Thinking") : tr("思考过程", "Thought process"),
      detail,
      status: isActive ? "running" : "completed",
      order: step.order,
      startedAt: step.startedAt,
      finishedAt: step.finishedAt,
    });
  }

  visibleTools.forEach((tool, index) => {
    runSteps.push(classifyToolExecution(tool, 10_000 + index, tr, resolvedNativeEngine));
  });

  runSteps.sort((a, b) => a.order - b.order);

  const fromLogs = cliLogs && cliLogs.length > 0
    ? parseCliLogsToTrace(cliLogs, finalReplyText, tr, resolvedNativeEngine)
    : undefined;

  // Prefer structured run steps when available; fall back to parsed CLI logs for
  // historical runs recorded before structured persistence unless explicitly disabled
  // (e.g. segmented runs whose earlier steps already rendered in prior timeline slices).
  let steps = runSteps.length > 0
    ? runSteps
    : (options?.disableLogStepFallback ? [] : (fromLogs?.steps ?? []));

  const resolvedApprovals = (options?.approvals ?? []).filter(
    (ap): ap is ApprovalRequest & { status: Exclude<ApprovalStatus, "pending"> } => ap.status !== "pending",
  );
  if (resolvedApprovals.length > 0) {
    const approvalSteps: ExecutionStep[] = resolvedApprovals.map((ap, idx) => {
      const outcome = formatApprovalDecisionOutcome(ap);
      const chosenLabel = ap.chosenOptionId
        ? ap.options?.find((o) => o.id === ap.chosenOptionId)?.label?.trim()
        : undefined;
      const detailParts = [
        ap.summary?.trim(),
        chosenLabel && !outcome.label.includes(chosenLabel) ? `选择：${chosenLabel}` : "",
        ap.decisionNote?.trim() ? `备注：${ap.decisionNote.trim()}` : "",
      ].filter(Boolean);
      return {
        id: `approval-${ap.id}`,
        kind: "approval",
        title: ap.title,
        status: ap.status === "rejected" ? "failed" : "completed",
        order: 20_000 + idx,
        startedAt: ap.createdAt,
        finishedAt: ap.resolvedAt ?? ap.createdAt,
        ...(detailParts.length > 0 ? { detail: detailParts.join("\n") } : {}),
        approvalStatus: ap.status,
        approvalOutcome: outcome.label,
        approvalTone: outcome.tone,
      };
    });
    const combined = [
      ...steps.map((step, idx) => ({
        step,
        idx,
        ts: step.startedAt ?? step.finishedAt,
        isApproval: false,
      })),
      ...approvalSteps.map((step, idx) => ({
        step,
        idx: steps.length + idx,
        ts: step.startedAt ?? step.finishedAt,
        isApproval: true,
      })),
    ];
    const hasComparableTimestamps = steps.some((s) => (s.startedAt ?? s.finishedAt) !== undefined);
    if (hasComparableTimestamps) {
      combined.sort((a, b) => {
        if (a.ts !== undefined && b.ts !== undefined && a.ts !== b.ts) {
          return a.ts - b.ts;
        }
        return a.idx - b.idx;
      });
    }
    steps = combined.map((item) => item.step);
  }

  // Only surface a live thinking step when there is real streaming thought text.
  const liveDraft = run.draftText?.trim();
  if (running && liveDraft && !steps.some((s) => s.status === "running") && phase !== "answer") {
    steps = [
      ...steps,
      {
        id: "live-thinking",
        kind: "thinking",
        title: tr("正在思考", "Thinking"),
        detail: liveDraft,
        status: "running",
        order: Number.MAX_SAFE_INTEGER,
        startedAt: run.createdAt,
      },
    ];
  }

  const mergedUsage = mergeUsage(fromLogs?.usage, run.usage);
  const rawLogCount = cliLogs?.length ?? run.cliLogCount ?? 0;

  return {
    steps,
    usage: mergedUsage,
    sessionId: run.externalSessionId ?? fromLogs?.sessionId,
    model: run.runtimeModel ?? mergedUsage?.model ?? fromLogs?.model,
    hasRawLogs: rawLogCount > 0,
    rawLogCount,
    structuredFromLogs: fromLogs?.structuredFromLogs ?? false,
  };
}

export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(count));
}

export function formatElapsedDuration(
  seconds: number,
  tr: ExecutionTraceTranslator = defaultTraceTranslator,
): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return tr(`${safe} 秒`, `${safe}s`);
  const minutes = Math.floor(safe / 60);
  const rem = safe % 60;
  return rem === 0
    ? tr(`${minutes} 分钟`, `${minutes}m`)
    : tr(`${minutes} 分 ${rem} 秒`, `${minutes}m ${rem}s`);
}

export function formatRunElapsedDuration(
  run: Pick<Run, "status" | "createdAt" | "updatedAt">,
  tr: ExecutionTraceTranslator = defaultTraceTranslator,
): string | undefined {
  if (run.status === "running" || run.status === "interrupted") return undefined;
  if (run.createdAt === undefined || run.updatedAt === undefined) return undefined;
  const ms = run.updatedAt - run.createdAt;
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) {
    const tenths = Math.max(1, Math.round(ms / 100));
    return tenths >= 10
      ? tr("1 秒", "1s")
      : tr(`${(tenths / 10).toFixed(1)} 秒`, `${(tenths / 10).toFixed(1)}s`);
  }
  return formatElapsedDuration(Math.round(ms / 1000), tr);
}

export function hasMeaningfulExecutionSteps(
  trace: ParsedExecutionTrace,
  _runStatus?: Run["status"],
): boolean {
  return trace.steps.some((step) => step.kind !== "error");
}

export function summarizeExecutionTrace(
  run: Pick<Run, "status" | "phase" | "createdAt" | "updatedAt">,
  trace: ParsedExecutionTrace,
  nowMs?: number,
  options?: { includeDuration?: boolean; translate?: ExecutionTraceTranslator },
): string {
  const tr = options?.translate ?? defaultTraceTranslator;
  const running = run.status === "running";
  const activeWorking = running && run.phase !== "answer";
  const includeDuration = options?.includeDuration ?? true;
  const endMs = activeWorking ? (nowMs ?? Date.now()) : (run.status === "interrupted" ? undefined : run.updatedAt);
  const seconds = run.createdAt !== undefined && endMs !== undefined
    ? Math.max(0, Math.floor((endMs - run.createdAt) / 1000))
    : undefined;
  const durationPart = includeDuration && seconds !== undefined && seconds > 0
    ? formatElapsedDuration(seconds, tr)
    : undefined;

  if (activeWorking) {
    const active = [...trace.steps].reverse().find((s) => s.status === "running");
    let head = tr("思考中", "Thinking");
    if (active) {
      if (active.kind === "command") head = tr(`正在运行 ${truncateText(active.title, 44)}`, `Running ${truncateText(active.title, 44)}`);
      else if (active.kind === "file_change") head = tr(`正在${active.title}`, "Updating files");
      else if (active.kind === "file_read") head = tr(`正在${active.title}`, "Reading files");
      else if (active.kind === "image_view") head = tr(`正在${active.title}`, "Viewing image");
      else if (active.kind === "media_gen") {
        const mk = active.mediaMeta?.kind;
        head = mk === "video"
          ? tr("正在生成视频", "Generating video")
          : mk === "music"
            ? tr("正在生成音乐", "Generating music")
            : mk === "speech"
              ? tr("正在合成语音", "Synthesizing speech")
              : mk === "image"
                ? tr("正在生成图片", "Generating image")
                : tr("正在处理媒体任务", "Processing media job");
      }
      else if (active.kind === "web_search") head = tr(active.title, "Searching the web");
      else if (active.kind === "thinking") head = tr("思考中", "Thinking");
      else head = active.title;
    }
    return includeDuration && seconds !== undefined && seconds >= 2
      ? `${head} · ${formatElapsedDuration(seconds, tr)}`
      : `${head}…`;
  }

  let thoughtCount = 0;
  let commandCount = 0;
  let fileChangeCount = 0;
  let fileReadCount = 0;
  let imageViewCount = 0;
  const logicalMedia = new Map<string, { kind: MediaStepCategory; outcome: MediaStepOutcome; terminalFailed?: boolean }>();
  let webSearchCount = 0;
  let subagentCount = 0;
  let otherToolCount = 0;
  let approvedApprovalCount = 0;
  let rejectedApprovalCount = 0;
  let expiredApprovalCount = 0;

  for (const step of trace.steps) {
    switch (step.kind) {
      case "thinking": thoughtCount += 1; break;
      case "command": commandCount += 1; break;
      case "file_change": fileChangeCount += step.files?.length || 1; break;
      case "file_read": fileReadCount += 1; break;
      case "image_view": imageViewCount += 1; break;
      case "media_gen": {
        const meta = step.mediaMeta;
        const stepKind: MediaStepCategory = meta?.kind ?? "job";
        const stepOutcome = classifyMediaStepOutcome(step.status, meta, step.error);
        const rawJobStatus = typeof meta?.jobStatus === "string" ? meta.jobStatus.trim().toLowerCase() : "";
        const hasTerminalCloudFailure =
          rawJobStatus === "failed"
          || rawJobStatus === "expired"
          || rawJobStatus === "cancelled"
          || rawJobStatus === "canceled"
          || rawJobStatus === "declined"
          || rawJobStatus === "error"
          || (stepOutcome === "failed" && !meta?.isJobPoll);
        const key = meta?.jobId
          ? `job:${meta.jobId}`
          : meta?.artifact?.id
            ? `art:${meta.artifact.id}`
            : `step:${step.id}`;
        const prev = logicalMedia.get(key);
        if (!prev) {
          logicalMedia.set(key, {
            kind: stepKind,
            outcome: stepOutcome,
            ...(hasTerminalCloudFailure ? { terminalFailed: true } : {}),
          });
        } else {
          const mergedKind: MediaStepCategory = prev.kind === "job" && stepKind !== "job" ? stepKind : prev.kind;
          if (prev.outcome === "delivered" || stepOutcome === "delivered") {
            logicalMedia.set(key, { kind: mergedKind, outcome: "delivered" });
          } else if (hasTerminalCloudFailure) {
            logicalMedia.set(key, { kind: mergedKind, outcome: "failed", terminalFailed: true });
          } else if (stepOutcome === "download_expired") {
            logicalMedia.set(key, { kind: mergedKind, outcome: "download_expired" });
          } else if (stepOutcome === "auth_required") {
            logicalMedia.set(key, { kind: mergedKind, outcome: "auth_required" });
          } else if (stepOutcome === "not_found") {
            const keptOutcome: MediaStepOutcome =
              prev.outcome === "queued" || prev.outcome === "running"
                ? prev.outcome
                : prev.terminalFailed
                  ? "failed"
                  : "not_found";
            logicalMedia.set(key, {
              kind: mergedKind,
              outcome: keptOutcome,
              ...(prev.terminalFailed ? { terminalFailed: true } : {}),
            });
          } else if (stepOutcome === "poll_unavailable") {
            // A transient HTTP/network poll error does not kill an already queued/running cloud media job.
            const keptOutcome: MediaStepOutcome =
              prev.outcome === "queued" || prev.outcome === "running"
                ? prev.outcome
                : prev.outcome === "download_expired" || prev.outcome === "auth_required" || prev.outcome === "not_found"
                  ? prev.outcome
                  : prev.terminalFailed
                    ? "failed"
                    : "poll_unavailable";
            logicalMedia.set(key, {
              kind: mergedKind,
              outcome: keptOutcome,
              ...(prev.terminalFailed ? { terminalFailed: true } : {}),
            });
          } else if (prev.terminalFailed) {
            logicalMedia.set(key, { kind: mergedKind, outcome: "failed", terminalFailed: true });
          } else {
            logicalMedia.set(key, { kind: mergedKind, outcome: stepOutcome });
          }
        }
        break;
      }
      case "web_search": webSearchCount += 1; break;
      case "subagent": subagentCount += 1; break;
      case "approval":
        if (step.approvalStatus === "rejected") rejectedApprovalCount += 1;
        else if (step.approvalStatus === "expired") expiredApprovalCount += 1;
        else approvedApprovalCount += 1;
        break;
      case "mcp":
      case "tool":
      case "plan":
        otherToolCount += 1;
        break;
      case "error":
      case "terminal":
        break;
    }
  }

  const parts: string[] = [];
  if (logicalMedia.size > 0) {
    const deliveredCounts = { image: 0, video: 0, music: 0, speech: 0, job: 0 };
    const queuedCounts = { image: 0, video: 0, music: 0, speech: 0, job: 0 };
    const unavailableCounts = { image: 0, video: 0, music: 0, speech: 0, job: 0 };
    const authRequiredCounts = { image: 0, video: 0, music: 0, speech: 0, job: 0 };
    const downloadExpiredCounts = { image: 0, video: 0, music: 0, speech: 0, job: 0 };
    const notFoundCounts = { image: 0, video: 0, music: 0, speech: 0, job: 0 };
    const failedCounts = { image: 0, video: 0, music: 0, speech: 0, job: 0 };
    let deliveredTotal = 0;
    let queuedTotal = 0;
    let unavailableTotal = 0;
    let authRequiredTotal = 0;
    let downloadExpiredTotal = 0;
    let notFoundTotal = 0;
    let failedTotal = 0;
    for (const item of logicalMedia.values()) {
      if (item.outcome === "delivered") {
        deliveredCounts[item.kind] += 1;
        deliveredTotal += 1;
      } else if (item.outcome === "failed") {
        failedCounts[item.kind] += 1;
        failedTotal += 1;
      } else if (item.outcome === "download_expired") {
        downloadExpiredCounts[item.kind] += 1;
        downloadExpiredTotal += 1;
      } else if (item.outcome === "auth_required") {
        authRequiredCounts[item.kind] += 1;
        authRequiredTotal += 1;
      } else if (item.outcome === "not_found") {
        notFoundCounts[item.kind] += 1;
        notFoundTotal += 1;
      } else if (item.outcome === "poll_unavailable") {
        unavailableCounts[item.kind] += 1;
        unavailableTotal += 1;
      } else {
        queuedCounts[item.kind] += 1;
        queuedTotal += 1;
      }
    }

    if (deliveredTotal > 0) {
      const deliveredKinds = (Object.values(deliveredCounts).filter((n) => n > 0)).length;
      if (deliveredKinds === 1) {
        if (deliveredCounts.image > 0) parts.push(tr(`生成 ${deliveredCounts.image} 张图片`, `Generated ${deliveredCounts.image} image${deliveredCounts.image === 1 ? "" : "s"}`));
        else if (deliveredCounts.video > 0) parts.push(tr(`生成 ${deliveredCounts.video} 段视频`, `Generated ${deliveredCounts.video} video${deliveredCounts.video === 1 ? "" : "s"}`));
        else if (deliveredCounts.music > 0) parts.push(tr(`生成 ${deliveredCounts.music} 首音乐`, `Generated ${deliveredCounts.music} track${deliveredCounts.music === 1 ? "" : "s"}`));
        else if (deliveredCounts.speech > 0) parts.push(tr(`合成 ${deliveredCounts.speech} 段语音`, `Synthesized ${deliveredCounts.speech} audio clip${deliveredCounts.speech === 1 ? "" : "s"}`));
        else parts.push(tr(`完成 ${deliveredCounts.job} 项媒体任务`, `Completed ${deliveredCounts.job} media job${deliveredCounts.job === 1 ? "" : "s"}`));
      } else {
        parts.push(tr(`生成 ${deliveredTotal} 项媒体`, `Generated ${deliveredTotal} media items`));
      }
    }

    if (queuedTotal > 0) {
      const queuedKinds = (Object.values(queuedCounts).filter((n) => n > 0)).length;
      if (queuedKinds === 1) {
        if (queuedCounts.video > 0) parts.push(tr(`${queuedCounts.video} 段视频排队生成中`, `${queuedCounts.video} video${queuedCounts.video === 1 ? "" : "s"} queued`));
        else if (queuedCounts.music > 0) parts.push(tr(`${queuedCounts.music} 首音乐排队生成中`, `${queuedCounts.music} track${queuedCounts.music === 1 ? "" : "s"} queued`));
        else if (queuedCounts.image > 0) parts.push(tr(`${queuedCounts.image} 张图片生成中`, `${queuedCounts.image} image${queuedCounts.image === 1 ? "" : "s"} generating`));
        else if (queuedCounts.speech > 0) parts.push(tr(`${queuedCounts.speech} 段语音合成中`, `${queuedCounts.speech} audio clip${queuedCounts.speech === 1 ? "" : "s"} synthesizing`));
        else parts.push(tr(`${queuedCounts.job} 项媒体排队生成中`, `${queuedCounts.job} media job${queuedCounts.job === 1 ? "" : "s"} queued`));
      } else {
        parts.push(tr(`${queuedTotal} 项媒体排队生成中`, `${queuedTotal} media items queued`));
      }
    }

    if (downloadExpiredTotal > 0) {
      if (deliveredTotal === 0 && queuedTotal === 0 && failedTotal === 0 && unavailableTotal === 0 && authRequiredTotal === 0 && notFoundTotal === 0) {
        const expKinds = (Object.values(downloadExpiredCounts).filter((n) => n > 0)).length;
        if (expKinds === 1 && downloadExpiredCounts.video > 0) parts.push(tr("视频取件已过期", "Video download expired"));
        else if (expKinds === 1 && downloadExpiredCounts.music > 0) parts.push(tr("音乐取件已过期", "Music download expired"));
        else parts.push(tr("媒体取件已过期", "Media download expired"));
      } else {
        parts.push(tr(`${downloadExpiredTotal} 项媒体取件已过期`, `${downloadExpiredTotal} media download expired`));
      }
    }

    if (authRequiredTotal > 0) {
      parts.push(tr("需重新登录后查询媒体进度", "Sign in required to check media status"));
    }

    if (notFoundTotal > 0) {
      if (deliveredTotal === 0 && queuedTotal === 0 && failedTotal === 0 && unavailableTotal === 0 && downloadExpiredTotal === 0 && authRequiredTotal === 0) {
        const nfKinds = (Object.values(notFoundCounts).filter((n) => n > 0)).length;
        if (nfKinds === 1 && notFoundCounts.video > 0) parts.push(tr("未找到视频任务", "Video job not found"));
        else if (nfKinds === 1 && notFoundCounts.music > 0) parts.push(tr("未找到音乐任务", "Music job not found"));
        else parts.push(tr("未找到媒体任务", "Media job not found"));
      } else {
        parts.push(tr(`${notFoundTotal} 项媒体任务未找到`, `${notFoundTotal} media job not found`));
      }
    }

    if (unavailableTotal > 0) {
      if (deliveredTotal === 0 && queuedTotal === 0 && failedTotal === 0 && downloadExpiredTotal === 0 && authRequiredTotal === 0 && notFoundTotal === 0) {
        const unavailableKinds = (Object.values(unavailableCounts).filter((n) => n > 0)).length;
        if (unavailableKinds === 1 && unavailableCounts.video > 0) parts.push(tr("视频进度暂不可查", "Video status temporarily unavailable"));
        else if (unavailableKinds === 1 && unavailableCounts.music > 0) parts.push(tr("音乐进度暂不可查", "Music status temporarily unavailable"));
        else parts.push(tr("媒体进度暂不可查", "Media status temporarily unavailable"));
      } else {
        parts.push(tr(`${unavailableTotal} 项媒体进度暂不可查`, `${unavailableTotal} media status unavailable`));
      }
    }

    if (failedTotal > 0) {
      if (deliveredTotal === 0 && queuedTotal === 0 && unavailableTotal === 0 && downloadExpiredTotal === 0 && authRequiredTotal === 0 && notFoundTotal === 0) {
        const failedKinds = (Object.values(failedCounts).filter((n) => n > 0)).length;
        if (failedKinds === 1 && failedCounts.video > 0) parts.push(tr("视频生成失败", "Video generation failed"));
        else if (failedKinds === 1 && failedCounts.image > 0) parts.push(tr("图片生成失败", "Image generation failed"));
        else if (failedKinds === 1 && failedCounts.music > 0) parts.push(tr("音乐生成失败", "Music generation failed"));
        else if (failedKinds === 1 && failedCounts.speech > 0) parts.push(tr("语音合成失败", "Speech synthesis failed"));
        else parts.push(tr("媒体生成失败", "Media generation failed"));
      } else {
        parts.push(tr(`${failedTotal} 项媒体失败`, `${failedTotal} media failed`));
      }
    }
  }
  if (commandCount > 0) parts.push(tr(`运行 ${commandCount} 条命令`, `Ran ${commandCount} command${commandCount === 1 ? "" : "s"}`));
  if (fileChangeCount > 0) parts.push(tr(`修改 ${fileChangeCount} 个文件`, `Changed ${fileChangeCount} file${fileChangeCount === 1 ? "" : "s"}`));
  if (fileReadCount > 0) parts.push(tr(`查阅 ${fileReadCount} 处文件`, `Read ${fileReadCount} file${fileReadCount === 1 ? "" : "s"}`));
  if (imageViewCount > 0) parts.push(tr(`查看 ${imageViewCount} 张图片`, `Viewed ${imageViewCount} image${imageViewCount === 1 ? "" : "s"}`));
  if (webSearchCount > 0) parts.push(tr(`搜索 ${webSearchCount} 次网页`, `Searched the web ${webSearchCount} time${webSearchCount === 1 ? "" : "s"}`));
  if (subagentCount > 0) parts.push(tr(`协同处理 ${subagentCount} 项`, `${subagentCount} delegated step${subagentCount === 1 ? "" : "s"}`));
  if (otherToolCount > 0) parts.push(tr(`调用 ${otherToolCount} 个工具`, `Used ${otherToolCount} tool${otherToolCount === 1 ? "" : "s"}`));
  if (approvedApprovalCount > 0 && rejectedApprovalCount > 0) {
    parts.push(
      tr(parts.length > 0
        ? `含 ${approvedApprovalCount} 次授权、${rejectedApprovalCount} 次拒绝`
        : `${approvedApprovalCount} 次授权、${rejectedApprovalCount} 次拒绝`,
      `${approvedApprovalCount} approved, ${rejectedApprovalCount} rejected`),
    );
  } else if (approvedApprovalCount > 0) {
    parts.push(tr(parts.length > 0 ? `含 ${approvedApprovalCount} 次授权` : `${approvedApprovalCount} 次权限确认`, `${approvedApprovalCount} approved`));
  } else if (rejectedApprovalCount > 0) {
    parts.push(tr(parts.length > 0 ? `含 ${rejectedApprovalCount} 次拒绝` : `已拒绝 ${rejectedApprovalCount} 次请求`, `${rejectedApprovalCount} rejected`));
  } else if (expiredApprovalCount > 0) {
    parts.push(tr(parts.length > 0 ? `含 ${expiredApprovalCount} 次失效审批` : `${expiredApprovalCount} 次审批已失效`, `${expiredApprovalCount} approval${expiredApprovalCount === 1 ? "" : "s"} expired`));
  }

  if (parts.length === 0 && thoughtCount > 0) {
    if (!includeDuration) return tr("思考过程", "Thought process");
    return durationPart ? tr(`已思考 ${durationPart}`, `Thought for ${durationPart}`) : tr("已思考", "Thought");
  }
  if (parts.length === 0) {
    return durationPart ? tr(`执行过程 · ${durationPart}`, `Execution · ${durationPart}`) : tr("执行过程", "Execution");
  }
  if (durationPart) parts.push(durationPart);
  return parts.join(" · ");
}

export interface TraceDigestToolRow {
  id: string;
  name: string;
  label?: string | null;
  status: ToolExecution["status"];
  input?: string | null;
  output?: string | null;
  error?: string | null;
}

/**
 * Builds a compact, zero-LLM summary digest from a run's tool executions so paged
 * thread rows and autonomous timelines can show real command/action labels without
 * fetching full trace payloads.
 */
export function buildRunTraceDigest(
  tools: readonly TraceDigestToolRow[],
  tr: ExecutionTraceTranslator = defaultTraceTranslator,
): RunTraceDigest | undefined {
  if (!tools.length) return undefined;

  let commandCount = 0;
  let fileChangeCount = 0;
  let fileReadCount = 0;
  let webSearchCount = 0;
  let otherToolCount = 0;

  const primaryHighlights: string[] = [];
  const secondaryHighlights: string[] = [];
  const seenHighlights = new Set<string>();
  let activeLabel: string | undefined;
  let failedLabel: string | undefined;
  let failedExitCode: number | undefined;
  let latestPlan: RunTraceDigestPlanItem[] | undefined;

  const pushHighlight = (bucket: string[], raw: string) => {
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) return;
    const short = truncateText(clean, 40);
    const key = short.toLowerCase();
    if (seenHighlights.has(key) || bucket.length >= 4) return;
    seenHighlights.add(key);
    bucket.push(short);
  };

  for (let i = 0; i < tools.length; i += 1) {
    const row = tools[i]!;
    if (row.name === INTERNAL_OVERVIEW_TOOL) continue;
    const toolExec: ToolExecution = {
      id: row.id,
      name: row.name,
      ...(row.label ? { label: row.label } : {}),
      status: row.status,
      ...(row.input ? { input: row.input } : {}),
      ...(row.output ? { output: row.output } : {}),
      ...(row.error ? { error: row.error } : {}),
    };
    const step = classifyToolExecution(toolExec, i, tr);
    const lower = row.name.trim().toLowerCase();

    if (step.status === "running") {
      activeLabel = truncateText(step.title.replace(/\s+/g, " ").trim(), 48);
    }

    if (step.status === "failed" && !failedLabel && step.kind !== "plan") {
      failedLabel = truncateText(step.title.replace(/\s+/g, " ").trim(), 44);
      if (typeof step.exitCode === "number" && Number.isFinite(step.exitCode)) {
        failedExitCode = step.exitCode;
      }
    }

    switch (step.kind) {
      case "command":
        commandCount += 1;
        pushHighlight(primaryHighlights, step.title);
        break;
      case "file_change":
        fileChangeCount += step.files?.length || 1;
        if (step.files?.length === 1) {
          pushHighlight(secondaryHighlights, step.title);
        }
        break;
      case "file_read":
      case "image_view":
        fileReadCount += 1;
        break;
      case "web_search":
        webSearchCount += 1;
        pushHighlight(secondaryHighlights, step.title);
        break;
      case "plan":
        if (step.planItems && step.planItems.length > 0) {
          latestPlan = step.planItems.map((it) => ({ text: it.text, status: it.status }));
        }
        break;
      case "subagent":
        otherToolCount += 1;
        pushHighlight(primaryHighlights, step.title);
        break;
      case "mcp":
      case "tool":
      case "media_gen":
        otherToolCount += 1;
        if (
          lower === "wakeup_watch_create"
          || lower.endsWith("__wakeup_watch_create")
          || step.kind === "media_gen"
        ) {
          pushHighlight(primaryHighlights, step.title);
        } else {
          pushHighlight(secondaryHighlights, step.title);
        }
        break;
      default:
        break;
    }
  }

  const totalActions = commandCount + fileChangeCount + fileReadCount + webSearchCount + otherToolCount;
  if (totalActions === 0 && !latestPlan?.length && !activeLabel && !failedLabel) {
    return undefined;
  }

  const highlights = [...primaryHighlights, ...secondaryHighlights].slice(0, 3);
  return {
    commandCount,
    fileChangeCount,
    fileReadCount,
    webSearchCount,
    otherToolCount,
    highlights,
    ...(activeLabel ? { activeLabel } : {}),
    ...(failedLabel ? { failedLabel } : {}),
    ...(failedExitCode !== undefined ? { failedExitCode } : {}),
    ...(latestPlan?.length ? { latestPlan } : {}),
  };
}

/**
 * Formats a compact one-line execution summary from a `RunTraceDigest` for collapsed
 * trace triggers, replacing opaque "查看执行过程" placeholders with concrete action info.
 */
export function summarizeRunTraceDigest(
  digest: RunTraceDigest | undefined,
  tr: ExecutionTraceTranslator = defaultTraceTranslator,
): string | undefined {
  if (!digest) return undefined;

  const countParts: string[] = [];
  if (digest.commandCount > 0) {
    countParts.push(tr(`${digest.commandCount} 条命令`, `${digest.commandCount} cmd${digest.commandCount === 1 ? "" : "s"}`));
  }
  if (digest.fileChangeCount > 0) {
    countParts.push(tr(`改 ${digest.fileChangeCount} 文件`, `${digest.fileChangeCount} edit${digest.fileChangeCount === 1 ? "" : "s"}`));
  }
  if (digest.fileReadCount > 0 && countParts.length < 2) {
    countParts.push(tr(`读 ${digest.fileReadCount} 处`, `${digest.fileReadCount} read${digest.fileReadCount === 1 ? "" : "s"}`));
  }
  if (digest.webSearchCount > 0 && countParts.length < 2) {
    countParts.push(tr(`${digest.webSearchCount} 次搜索`, `${digest.webSearchCount} search${digest.webSearchCount === 1 ? "" : "es"}`));
  }
  if (digest.otherToolCount > 0 && countParts.length < 2) {
    countParts.push(tr(`${digest.otherToolCount} 工具`, `${digest.otherToolCount} tool${digest.otherToolCount === 1 ? "" : "s"}`));
  }

  const totalActions =
    digest.commandCount
    + digest.fileChangeCount
    + digest.fileReadCount
    + digest.webSearchCount
    + digest.otherToolCount;

  if (digest.failedLabel) {
    const label = truncateText(digest.failedLabel, 32);
    if (digest.failedExitCode !== undefined) {
      return tr(`${label} · 退出码 ${digest.failedExitCode}`, `${label} · exit ${digest.failedExitCode}`);
    }
    return tr(`${label} 失败`, `${label} failed`);
  }

  const lead = digest.highlights[0] ? truncateText(digest.highlights[0], 34) : "";
  if (lead) {
    if (totalActions <= 1) return lead;
    if (countParts.length > 0) {
      return `${lead} · ${countParts.slice(0, 2).join(" / ")}`;
    }
    return lead;
  }

  if (countParts.length > 0) {
    return countParts.join(" · ");
  }

  if (digest.latestPlan?.length) {
    const done = digest.latestPlan.filter((it) => it.status === "completed").length;
    return tr(`更新计划 (${done}/${digest.latestPlan.length})`, `Plan (${done}/${digest.latestPlan.length})`);
  }

  return undefined;
}
