import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  boundText,
  errorMessage,
  type ActiveAsyncSubagentSummary,
  type AgentProfile,
  type ExecutionSafetyMode,
  type MatterDocument,
  type ReasoningEffortLevel,
  type RunUsage,
  type RuntimeProviderRecord,
} from "./protocol.ts";
import type { AgentRuntimeAdapter, RuntimeLaunchRequest } from "./runtime-adapter.ts";
import { findRuntimeCatalogEntry, runtimeEngineKey } from "./runtime-catalog.ts";
import type { McpRunGrant } from "./mcp/types.ts";
import { formatAsyncCommandDuration } from "./async-command-manager.ts";
import {
  compactSubagentProgressPayload,
  type SubagentLiveStep,
  type SubagentProgressPayload,
} from "./subagent-protocol.ts";
import {
  RUN_ENGINE_SUBAGENT_DEFAULT_TIMEOUT_SEC,
  runIsolatedEngineSubagent,
  sanitizeSubagentError,
  SubagentDeadlineError,
  type RunEngineSubagentAsyncResult,
  type RunEngineSubagentCallResult,
  type RunEngineSubagentInput,
  type RunEngineSubagentResult,
  type SubagentModelTier,
  type SubagentProgressTracker,
  type SubagentRoutingMetadata,
  type SubagentTaskKind,
} from "./subagent-runner.ts";
import { appendOutsideMarkdownFence, redactSensitiveSubagentText } from "./subagent-tiers.ts";

export type AsyncSubagentStatus =
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled";

export interface AsyncSubagentJobSnapshot {
  jobId: string;
  engine: string;
  providerId: string;
  providerName: string;
  providerPreset?: string;
  model?: string;
  tier?: SubagentModelTier;
  title: string;
  readOnly: boolean;
  status: AsyncSubagentStatus;
  detached: boolean;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  rootTaskId?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  timeoutSec: number;
  stepCount: number;
  activeLabel?: string;
  steps: SubagentLiveStep[];
  output?: string;
  outputPath?: string;
  error?: string;
  usage?: RunUsage;
  wakeOnComplete: boolean;
  wakeNote?: string;
  wakeTriggered: boolean;
  wakeAcknowledged: boolean;
  compactPayloadJson?: string;
}

interface AsyncSubagentJobInternal {
  jobId: string;
  engine: string;
  providerId: string;
  providerName: string;
  providerPreset?: string;
  model?: string;
  tier?: SubagentModelTier;
  title: string;
  readOnly: boolean;
  status: AsyncSubagentStatus;
  isAsync: boolean;
  detached: boolean;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  rootTaskId?: string;
  startedAt: number;
  finishedAt?: number;
  timeoutSec: number;
  latestPayload?: SubagentProgressPayload;
  output?: string;
  outputPath?: string;
  error?: string;
  usage?: RunUsage;
  wakeOnComplete: boolean;
  wakeNote?: string;
  wakeTriggered: boolean;
  wakeAcknowledged: boolean;
  suppressWakeup: boolean;
  controller: AbortController;
  tracker?: SubagentProgressTracker;
  onAsyncCompleted?: (snapshot: AsyncSubagentJobSnapshot) => void;
  finalized: boolean;
  onRunFinished?: StartOrWaitSubagentParams["onRunFinished"];
  lastStatePublishAt: number;
}

export interface AsyncSubagentManagerOptions {
  logDir: string;
  maxConcurrentPerScope?: number;
  maxConcurrentGlobal?: number;
  maxHistoryEntries?: number;
  onJobFinished?: (snapshot: AsyncSubagentJobSnapshot) => void;
  onJobStateChanged?: (snapshot: AsyncSubagentJobSnapshot) => void;
}

export interface StartOrWaitSubagentParams {
  dataDir: string;
  grant: McpRunGrant;
  input: RunEngineSubagentInput;
  targetProvider: RuntimeProviderRecord;
  resolvedAgent: AgentProfile;
  resolvedModel?: string;
  resolvedTier?: SubagentModelTier;
  resolvedTaskKind?: SubagentTaskKind;
  resolvedReasoningEffort?: ReasoningEffortLevel;
  routing?: SubagentRoutingMetadata;
  effectiveSafetyMode: ExecutionSafetyMode;
  adapter: AgentRuntimeAdapter;
  documents: MatterDocument[];
  parentSignal?: AbortSignal;
  requestSignal?: AbortSignal;
  effectiveSyncWaitSec?: number;
  onPermissionRequest?: RuntimeLaunchRequest["onPermissionRequest"];
  touchRunTimeout: () => void;
  onProgress: (payload: SubagentProgressPayload, headlineLabel: string, force: boolean) => void;
  onRecordUsage?: (entry: {
    providerId: string;
    model?: string;
    usage: RunUsage;
    durationMs: number;
  }) => void;
  tryResume?: () => Promise<boolean>;
  onSyncCompleted?: (result: RunEngineSubagentResult) => void;
  onAsyncCompleted?: (snapshot: AsyncSubagentJobSnapshot) => void;
  onRunFinished?: (outcome: {
    status: "completed" | "failed" | "timed_out" | "cancelled";
    model?: string;
    durationMs: number;
    stepCount: number;
    usage?: RunUsage;
    outputChars: number;
    error?: string;
  }) => void;
}

const DEFAULT_MAX_CONCURRENT_PER_SCOPE = 4;
const DEFAULT_MAX_CONCURRENT_GLOBAL = 12;
const DEFAULT_MAX_HISTORY_ENTRIES = 60;
const STATE_PUBLISH_THROTTLE_MS = 800;
const WAKEUP_INLINE_OUTPUT_CHARS = 6_000;

function deriveSubagentTitle(input: RunEngineSubagentInput, providerName: string): string {
  const explicit = redactSensitiveSubagentText(input.title ?? "").replace(/\s+/g, " ").trim();
  if (explicit) return boundText(explicit, 72);
  const firstLine = redactSensitiveSubagentText(input.prompt)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => Boolean(l));
  if (firstLine) return boundText(firstLine.replace(/\s+/g, " "), 56);
  return `${providerName} 子代理任务`;
}

function scopeKey(ref: { rootTaskId?: string; taskId?: string; channelId: string }): string {
  return ref.rootTaskId ? `matter:${ref.rootTaskId}` : ref.taskId ? `task:${ref.taskId}` : `channel:${ref.channelId}`;
}

export function buildAsyncSubagentTriggerLabel(job: AsyncSubagentJobSnapshot): string {
  const dur = formatAsyncCommandDuration(job.durationMs);
  const title = boundText(job.title, 42);
  if (job.status === "completed") {
    return `${job.providerName} 子代理已完成（${title}，${dur}）`;
  }
  if (job.status === "timed_out") {
    return `${job.providerName} 子代理超时终止（${title}，${dur}）`;
  }
  if (job.status === "cancelled") {
    return `${job.providerName} 子代理已取消（${title}，${dur}）`;
  }
  return `${job.providerName} 子代理执行失败（${title}，${dur}）`;
}

export function buildAsyncSubagentWakeupPrompt(job: AsyncSubagentJobSnapshot): string {
  const dur = formatAsyncCommandDuration(job.durationMs);
  const statusText = job.status === "completed"
    ? "已完成"
    : job.status === "timed_out"
      ? `执行超时（上限 ${job.timeoutSec}s）`
      : "执行失败";
  const lines: string[] = [
    "【Keyline 跨引擎异步子代理完成通知】",
    `- 任务标识：${job.jobId}`,
    `- 子代理引擎：${job.providerName}${job.model ? ` (${job.model})` : ""}${job.readOnly ? " · 只读" : ""}`,
    `- 子任务主题：${job.title}`,
    `- 执行方式：${job.detached ? "同步超时后自动无损转后台" : "显式异步独立节点"}`,
    `- 运行状态：${statusText}（${job.stepCount > 0 ? `${job.stepCount} 步，` : ""}耗时 ${dur}）`,
  ];
  if (job.outputPath) {
    lines.push(`- 完整输出文件：\`${job.outputPath}\``);
  }
  if (job.error) {
    const error = redactSensitiveSubagentText(job.error).replace(/[\r\n]+/g, " ");
    lines.push(`- 错误信息：${boundText(error, 600)}`);
  }
  let prompt = lines.join("\n");
  if (job.wakeNote) {
    prompt = appendOutsideMarkdownFence(prompt, `唤醒备注：\n\n${boundText(redactSensitiveSubagentText(job.wakeNote), 500)}`);
  }
  const output = redactSensitiveSubagentText(job.output ?? "").trim();
  if (output) {
    const truncated = output.length > WAKEUP_INLINE_OUTPUT_CHARS;
    const excerpt = truncated
      ? `${output.slice(0, WAKEUP_INLINE_OUTPUT_CHARS).trimEnd()}\n…（输出已截断，完整正文见上方输出文件）`
      : output;
    let fenceLength = 3;
    for (const marker of excerpt.matchAll(/`+/g)) {
      fenceLength = Math.max(fenceLength, marker[0].length + 1);
    }
    const fence = "`".repeat(fenceLength);
    prompt = appendOutsideMarkdownFence(prompt, `子代理返回正文：\n\n${fence}markdown\n${excerpt}\n${fence}`);
  }
  return appendOutsideMarkdownFence(
    prompt,
    "请直接基于上述子代理结果在当前主模型与会话中继续推进或收口（主对话模型保持不变，无需重复调用同一子代理）。",
  );
}

export class AsyncSubagentManager {
  private readonly logDir: string;
  private readonly maxConcurrentPerScope: number;
  private readonly maxConcurrentGlobal: number;
  private readonly maxHistoryEntries: number;
  private readonly onJobFinished?: (snapshot: AsyncSubagentJobSnapshot) => void;
  private readonly onJobStateChanged?: (snapshot: AsyncSubagentJobSnapshot) => void;
  private readonly jobs = new Map<string, AsyncSubagentJobInternal>();
  private readonly historyOrder: string[] = [];
  private closed = false;

  constructor(opts: AsyncSubagentManagerOptions) {
    this.logDir = opts.logDir;
    this.maxConcurrentPerScope = opts.maxConcurrentPerScope ?? DEFAULT_MAX_CONCURRENT_PER_SCOPE;
    this.maxConcurrentGlobal = opts.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_GLOBAL;
    this.maxHistoryEntries = opts.maxHistoryEntries ?? DEFAULT_MAX_HISTORY_ENTRIES;
    this.onJobFinished = opts.onJobFinished;
    this.onJobStateChanged = opts.onJobStateChanged;
  }

  private countActive(scope?: string): number {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.isAsync) continue;
      if (scope && scopeKey(job) !== scope) continue;
      n += 1;
    }
    return n;
  }

  private assertConcurrencyHeadroom(ref: { rootTaskId?: string; taskId?: string; channelId: string }) {
    const globalActive = this.countActive();
    if (globalActive >= this.maxConcurrentGlobal) {
      throw new Error(`当前正在运行的异步子代理已达全局上限（${this.maxConcurrentGlobal}），请等待已有子代理完成后重试。`);
    }
    const localActive = this.countActive(scopeKey(ref));
    if (localActive >= this.maxConcurrentPerScope) {
      throw new Error(`当前任务或对话正在运行的异步子代理已达上限（${this.maxConcurrentPerScope}），请等待已有子代理完成后重试。`);
    }
  }

  private recordHistory(jobId: string) {
    this.historyOrder.push(jobId);
    while (this.historyOrder.length > this.maxHistoryEntries) {
      const oldest = this.historyOrder.shift();
      if (!oldest) break;
      const candidate = this.jobs.get(oldest);
      if (candidate && candidate.status !== "running") {
        this.jobs.delete(oldest);
      }
    }
  }

  private writeOutputFile(jobId: string, content: string): string | undefined {
    if (!content.trim()) return undefined;
    try {
      mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
      const filePath = join(this.logDir, `${jobId}.md`);
      writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
      return filePath;
    } catch {
      return undefined;
    }
  }

  private toSnapshot(job: AsyncSubagentJobInternal): AsyncSubagentJobSnapshot {
    const payload = job.tracker?.snapshot() ?? job.latestPayload;
    const now = job.finishedAt ?? Date.now();
    const durationMs = Math.max(0, now - job.startedAt);
    const steps = payload?.steps ? payload.steps.map((s) => ({ ...s })) : [];
    let compactPayloadJson: string | undefined;
    if (payload) {
      const normalizedPayload: SubagentProgressPayload = {
        ...payload,
        jobId: job.jobId,
        asyncMode: job.detached ? "detached" : (job.isAsync ? "async" : "sync"),
        durationMs,
        status: job.status === "completed" ? "completed" : job.status === "running" ? "running" : "failed",
        ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
        ...(job.output !== undefined ? { output: job.output } : {}),
        ...(job.error ? { error: job.error } : {}),
        ...(job.usage ? { usage: job.usage } : {}),
      };
      compactPayloadJson = compactSubagentProgressPayload(JSON.stringify(normalizedPayload))?.compactJson;
    }
    return {
      jobId: job.jobId,
      engine: job.engine,
      providerId: job.providerId,
      providerName: job.providerName,
      ...(job.providerPreset ? { providerPreset: job.providerPreset } : {}),
      ...(job.model ? { model: job.model } : {}),
      ...(job.tier ? { tier: job.tier } : {}),
      title: job.title,
      readOnly: job.readOnly,
      status: job.status,
      detached: job.detached,
      runId: job.runId,
      channelId: job.channelId,
      agentId: job.agentId,
      ...(job.taskId ? { taskId: job.taskId } : {}),
      ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
      startedAt: job.startedAt,
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
      durationMs,
      timeoutSec: job.timeoutSec,
      stepCount: steps.length,
      ...(job.status === "running" && payload?.activeLabel ? { activeLabel: payload.activeLabel } : {}),
      steps,
      ...(job.output !== undefined ? { output: job.output } : {}),
      ...(job.outputPath ? { outputPath: job.outputPath } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.usage ? { usage: job.usage } : {}),
      wakeOnComplete: job.wakeOnComplete,
      ...(job.wakeNote ? { wakeNote: job.wakeNote } : {}),
      wakeTriggered: job.wakeTriggered,
      wakeAcknowledged: job.wakeAcknowledged,
      ...(compactPayloadJson ? { compactPayloadJson } : {}),
    };
  }

  private toActiveSummary(job: AsyncSubagentJobInternal): ActiveAsyncSubagentSummary {
    const payload = job.tracker?.snapshot() ?? job.latestPayload;
    const rawSteps = payload?.steps ?? [];
    const recentSteps = rawSteps.slice(-16).map((s) => ({
      id: s.id,
      kind: s.kind,
      name: s.name,
      label: s.label.length > 96 ? `${s.label.slice(0, 95)}…` : s.label,
      status: s.status,
      startedAt: s.startedAt,
      ...(s.finishedAt !== undefined ? { finishedAt: s.finishedAt } : {}),
      ...(s.detail ? { detail: s.detail.length > 120 ? `${s.detail.slice(0, 119)}…` : s.detail } : {}),
    }));
    return {
      jobId: job.jobId,
      engine: job.engine,
      providerId: job.providerId,
      providerName: job.providerName,
      ...(job.providerPreset ? { providerPreset: job.providerPreset } : {}),
      ...(job.model ? { model: job.model } : {}),
      ...(job.tier ? { tier: job.tier } : {}),
      title: job.title,
      readOnly: job.readOnly,
      status: "running",
      agentId: job.agentId,
      channelId: job.channelId,
      runId: job.runId,
      ...(job.taskId ? { taskId: job.taskId } : {}),
      ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
      startedAt: job.startedAt,
      timeoutSec: job.timeoutSec,
      stepCount: rawSteps.length,
      ...(payload?.activeLabel ? { activeLabel: payload.activeLabel } : {}),
      ...(recentSteps.length > 0 ? { steps: recentSteps } : {}),
      ...(job.detached ? { detachedFromSync: true } : {}),
      wakeOnComplete: job.wakeOnComplete,
      ...(job.wakeNote ? { wakeNote: job.wakeNote } : {}),
    };
  }

  private emitStateChanged(job: AsyncSubagentJobInternal, force = false) {
    if (!job.isAsync || this.closed) return;
    const now = Date.now();
    if (!force && now - job.lastStatePublishAt < STATE_PUBLISH_THROTTLE_MS) return;
    job.lastStatePublishAt = now;
    this.onJobStateChanged?.(this.toSnapshot(job));
  }

  async startOrWait(params: StartOrWaitSubagentParams): Promise<RunEngineSubagentCallResult> {
    if (this.closed) {
      throw new Error("引擎已关闭，无法拉起跨引擎子任务。");
    }

    const {
      dataDir,
      grant,
      input,
      targetProvider,
      resolvedAgent,
      resolvedModel,
      resolvedTier,
      resolvedTaskKind,
      resolvedReasoningEffort,
      routing,
      effectiveSafetyMode,
      adapter,
      documents,
      parentSignal,
      requestSignal,
      effectiveSyncWaitSec,
      onPermissionRequest,
      touchRunTimeout,
      onProgress,
      onRecordUsage,
      onSyncCompleted,
      onAsyncCompleted,
      onRunFinished,
    } = params;

    const explicitAsync = input.async === true;
    if (parentSignal?.aborted) {
      throw new Error("当前任务或对话已停止，子任务已取消。");
    }
    if (requestSignal?.aborted) {
      throw new Error("调用方连接已中断，子任务已取消。");
    }
    if (explicitAsync) {
      this.assertConcurrencyHeadroom({
        rootTaskId: grant.rootTaskId,
        taskId: grant.taskId,
        channelId: grant.channelId,
      });
    }

    const providerName = findRuntimeCatalogEntry(targetProvider)?.shortName ?? targetProvider.name;
    const title = deriveSubagentTitle(input, providerName);
    const timeoutSec = input.timeoutSec ?? RUN_ENGINE_SUBAGENT_DEFAULT_TIMEOUT_SEC;
    const jobId = `sub_${randomBytes(6).toString("hex")}`;
    const controller = new AbortController();

    const job: AsyncSubagentJobInternal = {
      jobId,
      engine: input.engine?.trim() || runtimeEngineKey(targetProvider),
      providerId: targetProvider.id,
      providerName,
      providerPreset: targetProvider.preset,
      model: resolvedModel,
      tier: resolvedTier ?? input.tier,
      title,
      readOnly: input.readOnly !== false,
      status: "running",
      isAsync: explicitAsync,
      detached: false,
      runId: grant.runId,
      channelId: grant.channelId,
      agentId: grant.agentId,
      taskId: grant.taskId,
      rootTaskId: grant.rootTaskId,
      startedAt: Date.now(),
      timeoutSec,
      wakeOnComplete: explicitAsync,
      wakeNote: input.wakeNote ? boundText(redactSensitiveSubagentText(input.wakeNote), 500) : undefined,
      wakeTriggered: false,
      wakeAcknowledged: false,
      suppressWakeup: false,
      controller,
      onAsyncCompleted,
      finalized: false,
      onRunFinished,
      lastStatePublishAt: 0,
    };

    if (explicitAsync) {
      this.jobs.set(jobId, job);
      this.emitStateChanged(job, true);
    }

    let syncSettled = false;
    let settledOutcome:
      | { ok: true; result: RunEngineSubagentResult }
      | { ok: false; error: unknown }
      | undefined;

    const runPromise: Promise<{ ok: true; result: RunEngineSubagentResult } | { ok: false; error: unknown }> =
      runIsolatedEngineSubagent({
        dataDir,
        grant,
        input,
        targetProvider,
        resolvedAgent,
        resolvedModel,
        resolvedTier: job.tier,
        resolvedReasoningEffort,
        effectiveSafetyMode,
        adapter,
        documents,
        parentSignal,
        requestSignal,
        shouldIgnoreRequestAbort: () => job.isAsync || syncSettled,
        shouldIgnoreParentAbort: () => job.isAsync,
        externalController: controller,
        jobId,
        asyncMode: explicitAsync ? "async" : "sync",
        onTrackerReady: (tracker) => {
          job.tracker = tracker;
        },
        onPermissionRequest,
        touchRunTimeout: () => {
          if (!job.isAsync) touchRunTimeout();
        },
        onProgress: (payload, headlineLabel, force) => {
          job.latestPayload = payload;
          if (payload.model) job.model = payload.model;
          onProgress(payload, headlineLabel, force);
          if (job.isAsync && payload.status === "running") {
            this.emitStateChanged(job, force);
          }
        },
        onRecordUsage,
      }).then(
        (result) => ({ ok: true as const, result }),
        (error) => ({ ok: false as const, error: sanitizeSubagentError(error) }),
      );

    // Finalization handler for async / detached jobs.
    const finalizeAsync = (outcome: { ok: true; result: RunEngineSubagentResult } | { ok: false; error: unknown }) => {
      if (job.finalized || !job.isAsync) return;
      job.finalized = true;
      job.finishedAt = Date.now();
      job.onRunFinished = undefined;
      if (outcome.ok) {
        job.status = "completed";
        job.output = outcome.result.output;
        job.usage = outcome.result.usage;
        if (outcome.result.model) job.model = outcome.result.model;
        job.outputPath = this.writeOutputFile(job.jobId, outcome.result.output);
      } else {
        job.usage = job.tracker?.currentUsage ?? job.latestPayload?.usage;
        const msg = errorMessage(outcome.error);
        if (job.status === "cancelled") {
          job.error = job.error || msg;
        } else if (outcome.error instanceof SubagentDeadlineError) {
          job.status = "timed_out";
          job.error = msg;
        } else {
          job.status = "failed";
          job.error = msg;
        }
      }
      this.recordHistory(job.jobId);
      const snapshot = this.toSnapshot(job);
      this.emitStateChanged(job, true);
      try {
        onRunFinished?.({
          status: snapshot.status === "running" ? "failed" : snapshot.status,
          model: snapshot.model,
          durationMs: snapshot.durationMs,
          stepCount: snapshot.stepCount,
          usage: snapshot.usage,
          outputChars: snapshot.output?.length ?? 0,
          error: snapshot.error,
        });
      } catch {
        // Non-fatal telemetry error
      }
      try {
        onAsyncCompleted?.(snapshot);
      } catch {
        // Non-fatal callback error
      }
      if (job.wakeOnComplete && !job.suppressWakeup && job.status !== "cancelled" && !this.closed) {
        if (snapshot.status === "timed_out" && params.tryResume) {
          void params.tryResume().catch(() => false).then(resumed => {
            if (!resumed && !this.closed && !job.suppressWakeup) this.onJobFinished?.(snapshot);
          });
        } else this.onJobFinished?.(snapshot);
      }
    };

    void runPromise.then((outcome) => {
      settledOutcome = outcome;
      finalizeAsync(outcome);
    });

    if (explicitAsync) {
      const response: RunEngineSubagentAsyncResult = {
        ok: true,
        mode: "async",
        status: "running",
        jobId,
        executionPath: "external_adapter",
        providerId: job.providerId,
        providerName: job.providerName,
        ...(job.providerPreset ? { providerPreset: job.providerPreset } : {}),
        ...(job.model ? { model: job.model } : {}),
        ...(job.tier ? { tier: job.tier } : {}),
        ...(resolvedTaskKind ? { taskKind: resolvedTaskKind } : {}),
        ...(routing ? { routing } : {}),
        title: job.title,
        readOnly: job.readOnly,
        wakeOnComplete: true,
        message: `${job.providerName} 子代理已在后台独立节点启动（${jobId}），完成后将自动唤醒当前主对话继续推进（主模型与原会话保持不变）；请简要告知用户已派发后结束本轮，切勿轮询。`,
      };
      return response;
    }

    // Determine whether we should auto-promote to async if sync execution exceeds safe threshold.
    const shouldAutoDetach = typeof effectiveSyncWaitSec === "number"
      && Number.isFinite(effectiveSyncWaitSec)
      && effectiveSyncWaitSec > 0
      && effectiveSyncWaitSec < timeoutSec;

    const enrichSyncResult = (result: RunEngineSubagentResult): RunEngineSubagentResult => {
      const stepCount = job.latestPayload?.steps.length ?? result.stepCount ?? 0;
      const enriched: RunEngineSubagentResult = {
        ...result,
        ...(resolvedTaskKind ? { taskKind: resolvedTaskKind } : {}),
        ...(routing ? { routing } : {}),
        stepCount,
      };
      try {
        onRunFinished?.({
          status: "completed",
          model: enriched.model,
          durationMs: enriched.durationMs,
          stepCount,
          usage: enriched.usage,
          outputChars: enriched.output.length,
        });
      } catch {
        // Non-fatal telemetry error
      }
      return enriched;
    };

    const reportSyncFailure = (err: unknown) => {
      const msg = errorMessage(err);
      const isCancelled = Boolean(parentSignal?.aborted || requestSignal?.aborted || controller.signal.aborted);
      const status = isCancelled ? "cancelled" : err instanceof SubagentDeadlineError ? "timed_out" : "failed";
      try {
        onRunFinished?.({
          status,
          usage: job.tracker?.currentUsage ?? job.latestPayload?.usage,
          model: job.model,
          durationMs: Math.max(0, Date.now() - job.startedAt),
          stepCount: job.latestPayload?.steps.length ?? 0,
          outputChars: 0,
          error: msg,
        });
      } catch {
        // Non-fatal telemetry error
      }
    };

    if (!shouldAutoDetach) {
      const outcome = await runPromise;
      syncSettled = true;
      if (outcome.ok) {
        const enriched = enrichSyncResult(outcome.result);
        onSyncCompleted?.(enriched);
        return enriched;
      }
      reportSyncFailure(outcome.error);
      throw outcome.error;
    }

    const waitMs = Math.max(1_000, Math.floor(effectiveSyncWaitSec * 1_000));
    let detachTimer: ReturnType<typeof setTimeout> | undefined;
    const raceResult = await new Promise<
      | { kind: "settled"; outcome: { ok: true; result: RunEngineSubagentResult } | { ok: false; error: unknown } }
      | { kind: "detach" }
    >((resolveRace) => {
      let resolved = false;
      detachTimer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        resolveRace({ kind: "detach" });
      }, waitMs);
      detachTimer.unref?.();
      void runPromise.then((outcome) => {
        if (resolved) return;
        resolved = true;
        if (detachTimer) clearTimeout(detachTimer);
        resolveRace({ kind: "settled", outcome });
      });
    });

    if (raceResult.kind === "settled" || settledOutcome) {
      const outcome = raceResult.kind === "settled" ? raceResult.outcome : settledOutcome!;
      syncSettled = true;
      if (outcome.ok) {
        const enriched = enrichSyncResult(outcome.result);
        onSyncCompleted?.(enriched);
        return enriched;
      }
      reportSyncFailure(outcome.error);
      throw outcome.error;
    }

    if (requestSignal?.aborted || parentSignal?.aborted || controller.signal.aborted) {
      const outcome = await runPromise;
      syncSettled = true;
      if (outcome.ok) {
        const enriched = enrichSyncResult(outcome.result);
        onSyncCompleted?.(enriched);
        return enriched;
      }
      reportSyncFailure(outcome.error);
      throw outcome.error;
    }

    // Lossless promotion from sync -> background async!
    // Never abort the running child; promote it in-place and immediately return before client MCP timeout.
    try {
      this.assertConcurrencyHeadroom({
        rootTaskId: grant.rootTaskId,
        taskId: grant.taskId,
        channelId: grant.channelId,
      });
    } catch {
      // Even if concurrency headroom is tight, never kill an already-running promoted job;
      // keep tracking it so it completes cleanly and wakes the parent.
    }
    job.isAsync = true;
    job.detached = true;
    job.wakeOnComplete = true;
    syncSettled = true;
    this.jobs.set(jobId, job);
    job.tracker?.setAsyncMeta({ jobId, asyncMode: "detached" }, true);
    this.emitStateChanged(job, true);

    const elapsedMs = Math.max(0, Date.now() - job.startedAt);
    const stepCount = job.latestPayload?.steps.length ?? 0;
    const activeLabel = job.latestPayload?.activeLabel;
    const response: RunEngineSubagentAsyncResult = {
      ok: true,
      mode: "detached_async",
      status: "running",
      detached: true,
      jobId,
      executionPath: "external_adapter",
      providerId: job.providerId,
      providerName: job.providerName,
      ...(job.providerPreset ? { providerPreset: job.providerPreset } : {}),
      ...(job.model ? { model: job.model } : {}),
      ...(job.tier ? { tier: job.tier } : {}),
      ...(resolvedTaskKind ? { taskKind: resolvedTaskKind } : {}),
      ...(routing ? { routing } : {}),
      title: job.title,
      readOnly: job.readOnly,
      wakeOnComplete: true,
      elapsedMs,
      stepCount,
      ...(activeLabel ? { activeLabel } : {}),
      message: `${job.providerName} 子代理已运行 ${Math.round(elapsedMs / 1000)} 秒仍在推进，已自动无损转为后台独立时间轴节点继续执行（未中断已有 ${stepCount} 步进度，任务 ID：${jobId}）。完成后会自动唤醒当前主对话并带回完整结果（主模型与原会话保持不变）；请简短告知用户正在后台继续后结束本轮，切勿重复发起或轮询。`,
    };
    return response;
  }

  listActiveSummaries(filter?: { rootTaskId?: string; channelId?: string }): ActiveAsyncSubagentSummary[] {
    const out: ActiveAsyncSubagentSummary[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.isAsync) continue;
      if (filter?.rootTaskId && job.rootTaskId !== filter.rootTaskId && job.taskId !== filter.rootTaskId) continue;
      if (filter?.channelId && job.channelId !== filter.channelId) continue;
      out.push(this.toActiveSummary(job));
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  listActiveForMatter(rootTaskId: string): ActiveAsyncSubagentSummary[] {
    return this.listActiveSummaries({ rootTaskId }).filter((job) => job.wakeOnComplete);
  }

  listActiveRunRefs(): Array<{
    jobId: string;
    runId: string;
    agentId: string;
    channelId: string;
    taskId?: string;
    rootTaskId?: string;
    title: string;
    providerId: string;
    providerName: string;
    model?: string;
    startedAt: number;
    wakeOnComplete: boolean;
  }> {
    const out: Array<{
      jobId: string;
      runId: string;
      agentId: string;
      channelId: string;
      taskId?: string;
      rootTaskId?: string;
      title: string;
      providerId: string;
      providerName: string;
      model?: string;
      startedAt: number;
      wakeOnComplete: boolean;
    }> = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.isAsync) continue;
      out.push({
        jobId: job.jobId,
        runId: job.runId,
        agentId: job.agentId,
        channelId: job.channelId,
        ...(job.taskId ? { taskId: job.taskId } : {}),
        ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
        title: job.title,
        providerId: job.providerId,
        providerName: job.providerName,
        ...(job.model ? { model: job.model } : {}),
        startedAt: job.startedAt,
        wakeOnComplete: job.wakeOnComplete,
      });
    }
    return out;
  }

  getStatus(jobId: string): AsyncSubagentJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.toSnapshot(job) : undefined;
  }

  listForScope(filter?: { rootTaskId?: string; channelId?: string }): AsyncSubagentJobSnapshot[] {
    const out: AsyncSubagentJobSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (!job.isAsync) continue;
      if (filter?.rootTaskId && job.rootTaskId !== filter.rootTaskId && job.taskId !== filter.rootTaskId) continue;
      if (filter?.channelId && job.channelId !== filter.channelId) continue;
      out.push(this.toSnapshot(job));
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  markWakeTriggered(jobId: string) {
    const job = this.jobs.get(jobId);
    if (job) job.wakeTriggered = true;
  }

  acknowledgeWake(jobId: string) {
    const job = this.jobs.get(jobId);
    if (job) job.wakeAcknowledged = true;
  }

  isWakeAcknowledged(jobId: string): boolean {
    return Boolean(this.jobs.get(jobId)?.wakeAcknowledged);
  }

  private settleCancelled(job: AsyncSubagentJobInternal) {
    job.usage = job.tracker?.currentUsage ?? job.latestPayload?.usage;
    job.tracker?.finish({ error: job.error, usage: job.usage });
    job.controller.abort();
    try {
      job.onRunFinished?.({status:"cancelled", model:job.model, usage:job.usage,
        durationMs:Math.max(0,(job.finishedAt ?? Date.now())-job.startedAt),
        stepCount:job.latestPayload?.steps.length ?? 0, outputChars:0,error:job.error});
    } catch { /* telemetry must not prevent cancellation */ }
    job.onRunFinished = undefined;
  }

  cancel(
    jobId: string,
    opts?: { reason?: string; suppressWakeup?: boolean },
  ): { ok: boolean; job?: AsyncSubagentJobSnapshot } {
    const job = this.jobs.get(jobId);
    if (!job || !job.isAsync) return { ok: false };
    if (job.status !== "running") {
      return { ok: false, job: this.toSnapshot(job) };
    }
    job.status = "cancelled";
    job.finishedAt = Date.now();
    job.error = redactSensitiveSubagentText(opts?.reason ?? "").trim() || "子任务已取消。";
    job.suppressWakeup = opts?.suppressWakeup !== false;
    job.finalized = true;
    this.settleCancelled(job);
    this.recordHistory(job.jobId);
    const snapshot = this.toSnapshot(job);
    this.emitStateChanged(job, true);
    try {
      job.onAsyncCompleted?.(snapshot);
    } catch {
      // Non-fatal callback error
    }
    return { ok: true, job: snapshot };
  }

  cancelForRun(runId: string, reason = "发起轮次已被手动停止"): number {
    let cancelled = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.isAsync || job.runId !== runId) continue;
      if (this.cancel(job.jobId, { reason, suppressWakeup: true }).ok) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  cancelForMatter(rootTaskId: string, reason = "任务已停止，后台子代理已取消"): number {
    let cancelled = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.isAsync) continue;
      if (job.rootTaskId !== rootTaskId && job.taskId !== rootTaskId) continue;
      if (this.cancel(job.jobId, { reason, suppressWakeup: true }).ok) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  cancelForChannel(channelId: string, reason = "对话已停止，后台子代理已取消"): number {
    let cancelled = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.isAsync) continue;
      if (job.channelId !== channelId) continue;
      if (this.cancel(job.jobId, { reason, suppressWakeup: true }).ok) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  close(reason = "应用或后台服务已重启，后台子代理已中断。") {
    this.closed = true;
    const at = Date.now();
    const message = redactSensitiveSubagentText(reason);
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        job.status = "cancelled";
        job.finishedAt = at;
        job.error = message;
        job.suppressWakeup = true;
        job.finalized = true;
        this.settleCancelled(job);
      }
    }
  }
}
