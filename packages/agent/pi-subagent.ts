import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  DEFAULT_EXECUTION_SAFETY_MODE,
  boundText,
  errorMessage,
  type AgentProfile,
  type ApprovalDecisionResult,
  type ExecutionSafetyMode,
  type MatterDocument,
  type ReasoningEffortLevel,
  type RunUsage,
  type RuntimeProviderRecord,
} from "./protocol.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import type { RuntimeEvent, RuntimeLaunchRequest } from "./runtime-adapter.ts";
import { buildRuntimePermissionOptions, PauseableTimeout, type RuntimePermissionRequest } from "./runtime-permissions.ts";
import {
  codeReadTools,
  codeWriteTools,
  commitWorkspaceEdit,
  commitWorkspacePatch,
  prepareWorkspaceEdit,
  prepareWorkspacePatch,
  workspaceGlob,
  workspaceGrep,
  workspaceReadFile,
} from "./pi-code-tools.ts";
import { mergeUsage } from "./execution-trace.ts";
import type { McpRunGrant } from "./mcp/types.ts";
import {
  PI_SUBAGENT_DEFAULT_TIMEOUT_SEC,
  SubagentProgressTracker,
  buildSubagentSystemPrompt,
  buildSubagentUserPrompt,
  inspectSubagentPaths,
  resolveSubagentPath,
  resolveSubagentWorkingDirectory,
  type PiSubagentInput,
  type RunEngineSubagentResult,
  type SubagentProgressPayload,
} from "./subagent-runner.ts";

export const PI_SUBAGENT_MAX_CONCURRENCY = 4;
const MAX_DIRECT_TOOL_RESULT_BYTES = 10_240;

export interface KeylineSubagentCloudModel {
  id: string;
  displayName: string;
  supportsImages: boolean;
  supportsReasoning: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

const FAST_MODEL_TIER_PATTERNS: readonly RegExp[] = [
  /(?:^|[-_./])(?:flash-lite|flash|mini|nano|haiku|fast|lite)(?:$|[-_./])/i,
  /(?:^|[-_./])(?:sonnet|chat|turbo)(?:$|[-_./])/i,
];

function modelVendorPrefix(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  if (lower.includes("/")) return lower.split("/", 1)[0]!;
  if (/^gemini/.test(lower)) return "google";
  if (/^claude/.test(lower)) return "anthropic";
  if (/^(?:gpt|o[134]|codex)/.test(lower)) return "openai";
  if (/^deepseek/.test(lower)) return "deepseek";
  if (/^qwen/.test(lower)) return "qwen";
  if (/^kimi/.test(lower)) return "moonshot";
  if (/^glm/.test(lower)) return "zhipu";
  return "";
}

/**
 * Resolves `model: "inherit" | "fast" | "<explicit-id>"` against the active Keyline-Cloud catalog.
 */
export function resolveKeylineSubagentModel(
  models: readonly KeylineSubagentCloudModel[],
  requestedModel: string | undefined,
  parentModelId: string | undefined,
  defaultModelId: string,
): KeylineSubagentCloudModel {
  if (models.length === 0) {
    throw new Error("当前 Keyline AI 目录没有可用模型，请检查账号状态。");
  }
  const clean = requestedModel?.trim();
  const findById = (id?: string) => (id ? models.find((m) => m.id === id) : undefined);
  const fallbackModel = findById(parentModelId) ?? findById(defaultModelId) ?? models[0]!;

  if (!clean || clean.toLowerCase() === "inherit") {
    return fallbackModel;
  }

  if (clean.toLowerCase() === "fast") {
    const parentVendor = modelVendorPrefix(fallbackModel.id);
    for (const pattern of FAST_MODEL_TIER_PATTERNS) {
      if (parentVendor) {
        const sameVendorHit = models.find((m) => modelVendorPrefix(m.id) === parentVendor && pattern.test(m.id));
        if (sameVendorHit) return sameVendorHit;
      }
      const anyVendorHit = models.find((m) => pattern.test(m.id));
      if (anyVendorHit) return anyVendorHit;
    }
    return fallbackModel;
  }

  const exact = findById(clean);
  if (!exact) {
    const available = models.map((m) => m.id).slice(0, 12).join("、");
    throw new Error(`指定的 Keyline AI 模型「${clean}」不在当前可用目录中。可用模型：${available}`);
  }
  return exact;
}

/**
 * Concurrency limiter per parent run:
 * - Read-only subagents run up to `maxConcurrency` (default 4) concurrently.
 * - Scoped-write subagents (`readOnly: false`) run exclusively so concurrent edits never collide.
 */
export class PiSubagentConcurrencyGate {
  private readonly maxConcurrency: number;
  private activeReadOnly = 0;
  private activeWrite = false;
  private readonly waiters: Array<{
    readOnly: boolean;
    resolve: () => void;
    reject: (err: Error) => void;
    cleanup?: () => void;
  }> = [];

  constructor(maxConcurrency = PI_SUBAGENT_MAX_CONCURRENCY) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
  }

  private canAcquire(readOnly: boolean): boolean {
    if (this.activeWrite) return false;
    if (readOnly) return this.activeReadOnly < this.maxConcurrency;
    return this.activeReadOnly === 0;
  }

  private drain() {
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i]!;
      if (!this.canAcquire(waiter.readOnly)) {
        // Keep FIFO order when a write waiter is at the head to avoid starvation.
        if (!waiter.readOnly) break;
        i += 1;
        continue;
      }
      this.waiters.splice(i, 1);
      waiter.cleanup?.();
      if (waiter.readOnly) this.activeReadOnly += 1;
      else this.activeWrite = true;
      waiter.resolve();
    }
  }

  async run<T>(readOnly: boolean, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw new Error("当前任务或对话已停止，子任务已取消。");
    }
    if (this.waiters.length === 0 && this.canAcquire(readOnly)) {
      if (readOnly) this.activeReadOnly += 1;
      else this.activeWrite = true;
    } else {
      await new Promise<void>((resolve, reject) => {
        const entry: (typeof this.waiters)[number] = { readOnly, resolve, reject };
        if (signal) {
          const onAbort = () => {
            const idx = this.waiters.indexOf(entry);
            if (idx >= 0) {
              this.waiters.splice(idx, 1);
              this.drain();
            }
            reject(new Error("当前任务或对话已停止，子任务已取消。"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanup = () => signal.removeEventListener("abort", onAbort);
        }
        this.waiters.push(entry);
      });
    }
    try {
      return await fn();
    } finally {
      if (readOnly) this.activeReadOnly = Math.max(0, this.activeReadOnly - 1);
      else this.activeWrite = false;
      this.drain();
    }
  }
}

function directTextResult(payload: unknown, isError = false): AgentToolResult {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    content: [{ type: "text", text: boundText(raw, MAX_DIRECT_TOOL_RESULT_BYTES) }],
    details: undefined,
    isError,
  };
}

function isApprovedDecision(res: ApprovalDecisionResult | undefined): boolean {
  if (!res) return false;
  if (typeof res === "string") return res === "approved";
  return res.status === "approved";
}

/**
 * Builds a deterministic, sorted set of direct in-process `AgentTool` instances
 * for `PiSubAgent` (zero MCP HTTP roundtrip; cache-stable schemas & order).
 * Never exposes `team`, external send, or nested `subagent` / `run_engine_subagent`.
 */
export function buildPiSubagentDirectTools(params: {
  cwd: string;
  readOnly: boolean;
  safetyMode: ExecutionSafetyMode;
  signal: AbortSignal;
  requestPermission?: (
    permission: RuntimePermissionRequest,
    safetyMode: ExecutionSafetyMode,
  ) => Promise<ApprovalDecisionResult>;
}): AgentTool[] {
  const { cwd, readOnly, safetyMode, signal, requestPermission } = params;
  const descriptors = [
    ...codeReadTools.filter((d) => d.name === "read_file" || d.name === "glob" || d.name === "grep"),
    ...(!readOnly && safetyMode !== "readonly"
      ? codeWriteTools.filter((d) => d.name === "edit_file" || d.name === "apply_patch")
      : []),
  ].sort((a, b) => a.name.localeCompare(b.name));

  const tools: AgentTool[] = [];
  for (const desc of descriptors) {
    const isRead = desc.name === "read_file" || desc.name === "glob" || desc.name === "grep";
    tools.push({
      name: desc.name,
      label: desc.name,
      description: desc.description,
      parameters: desc.inputSchema,
      ...(isRead ? {} : { executionMode: "sequential" as const }),
      execute: async (_toolCallId, rawArgs) => {
        signal.throwIfAborted();
        const args = (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? rawArgs
          : {}) as Record<string, unknown>;
        if (!cwd || !existsSync(cwd)) {
          return directTextResult({ ok: false, error: "当前工作区目录不存在，无法访问文件。" }, true);
        }
        try {
          if (desc.name === "read_file") {
            return directTextResult(workspaceReadFile(cwd, args));
          }
          if (desc.name === "glob") {
            return directTextResult(workspaceGlob(cwd, args));
          }
          if (desc.name === "grep") {
            return directTextResult(workspaceGrep(cwd, args));
          }
          if (readOnly || safetyMode === "readonly") {
            return directTextResult({ ok: false, error: "当前子任务处于只读模式，禁止修改文件。" }, true);
          }
          if (desc.name === "edit_file") {
            const prepared = prepareWorkspaceEdit(cwd, args);
            if (safetyMode !== "full_auto" && requestPermission) {
              const verb = prepared.created ? "新建文件" : "编辑文件";
              const decision = await requestPermission(
                {
                  actionKind: "extension_write",
                  title: `允许${verb} ${boundText(prepared.relPath, 80)}`,
                  summary: prepared.diff ? boundText(prepared.diff, 400) : `${verb} ${prepared.relPath}`,
                  options: buildRuntimePermissionOptions({ allowSession: false }),
                  detail: { engine: "Keyline AI", toolName: "edit_file", paths: [prepared.relPath] },
                },
                safetyMode,
              );
              if (!isApprovedDecision(decision)) {
                return directTextResult({ ok: false, error: "用户已拒绝该文件修改操作。" }, true);
              }
            }
            return directTextResult(commitWorkspaceEdit(prepared));
          }
          if (desc.name === "apply_patch") {
            const patch = typeof args.patch === "string" ? args.patch : "";
            const prepared = prepareWorkspacePatch(cwd, patch);
            if (safetyMode !== "full_auto" && requestPermission) {
              const decision = await requestPermission(
                {
                  actionKind: "extension_write",
                  title: `允许应用多文件补丁（${prepared.plans.length} 个文件）`,
                  summary: prepared.summary ? boundText(prepared.summary, 400) : undefined,
                  options: buildRuntimePermissionOptions({ allowSession: false }),
                  detail: {
                    engine: "Keyline AI",
                    toolName: "apply_patch",
                    paths: prepared.paths,
                  },
                },
                safetyMode,
              );
              if (!isApprovedDecision(decision)) {
                return directTextResult({ ok: false, error: "用户已拒绝该补丁修改操作。" }, true);
              }
            }
            return directTextResult(commitWorkspacePatch(prepared));
          }
          return directTextResult({ ok: false, error: `不支持的内部工具：${desc.name}` }, true);
        } catch (err) {
          signal.throwIfAborted();
          return directTextResult({ ok: false, error: errorMessage(err) }, true);
        }
      },
    });
  }
  return tools;
}

export interface RunInProcessPiSubagentDeps {
  grant: McpRunGrant;
  input: PiSubagentInput;
  parentModelId?: string;
  effectiveSafetyMode: ExecutionSafetyMode;
  documents: MatterDocument[];
  parentSignal?: AbortSignal;
  gate?: PiSubagentConcurrencyGate;
  requestPermission?: (
    permission: RuntimePermissionRequest,
    safetyMode: ExecutionSafetyMode,
  ) => Promise<ApprovalDecisionResult>;
  runHarness: (params: {
    request: RuntimeLaunchRequest;
    requestedModel?: string;
    parentModelId?: string;
    staticSystemPrompt: string;
    directTools: readonly AgentTool[];
    promptCacheKeySeed: string;
    emit: (event: RuntimeEvent) => void;
  }) => Promise<{ modelId: string }>;
  touchRunTimeout: () => void;
  onProgress: (payload: SubagentProgressPayload, headlineLabel: string, force: boolean) => void;
  onRecordUsage?: (entry: {
    providerId: string;
    model?: string;
    usage: RunUsage;
    durationMs: number;
  }) => void;
}

export async function runInProcessPiSubagent(
  deps: RunInProcessPiSubagentDeps,
): Promise<RunEngineSubagentResult> {
  const {
    grant,
    input,
    parentModelId,
    effectiveSafetyMode,
    documents,
    parentSignal,
    gate,
    requestPermission,
    runHarness,
    touchRunTimeout,
    onProgress,
    onRecordUsage,
  } = deps;

  const readOnly = input.readOnly !== false;
  if (!readOnly && effectiveSafetyMode === "readonly") {
    throw new Error("当前运行处于只读安全模式，禁止以可写模式拉起子代理（readOnly: false）。");
  }
  if (parentSignal?.aborted) {
    throw new Error("当前任务或对话已停止，子任务已取消。");
  }

  const resolvedCwd = resolveSubagentWorkingDirectory(grant, input.cwd);
  const checkedPaths = inspectSubagentPaths(input.paths, (raw) => resolveSubagentPath(grant, resolvedCwd, raw));

  const execute = async (): Promise<RunEngineSubagentResult> => {
    if (parentSignal?.aborted) {
      throw new Error("当前任务或对话已停止，子任务已取消。");
    }

    const timeoutSec = input.timeoutSec ?? PI_SUBAGENT_DEFAULT_TIMEOUT_SEC;
    const timeoutMs = timeoutSec * 1000;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    const timeout = new PauseableTimeout(timeoutMs, () => controller.abort());
    let childTimeoutControl: { pause: () => void; resume: () => void } | undefined;

    const pauseableRequestPermission: RunInProcessPiSubagentDeps["requestPermission"] = requestPermission
      ? async (perm, safetyMode) => {
          timeout.pause();
          childTimeoutControl?.pause();
          try {
            return await requestPermission(perm, safetyMode);
          } finally {
            childTimeoutControl?.resume();
            timeout.resume();
          }
        }
      : undefined;

    const startedAt = Date.now();
    const staticSystemPrompt = buildSubagentSystemPrompt({
      readOnly,
      executionPath: "in_process_pi",
    });
    const userPrompt = buildSubagentUserPrompt({
      prompt: input.prompt,
      checkedPaths,
      documents,
    });
    const directTools = buildPiSubagentDirectTools({
      cwd: resolvedCwd,
      readOnly,
      safetyMode: readOnly ? "readonly" : effectiveSafetyMode,
      signal: controller.signal,
      requestPermission: pauseableRequestPermission,
    });

    const isolatedAgent: AgentProfile = {
      ...grant.agent,
      runtimeProviderId: KEYLINE_RUNTIME_ID,
      executionSafetyMode: readOnly
        ? "readonly"
        : (effectiveSafetyMode === "readonly" ? "readonly" : (effectiveSafetyMode || DEFAULT_EXECUTION_SAFETY_MODE)),
      mcpPolicy: {
        team: false,
        artifacts: false,
        extensions: false,
        memoryRead: false,
        memoryWrite: false,
        partnerAdmin: false,
      },
    };

    const providerStub: RuntimeProviderRecord = {
      id: KEYLINE_RUNTIME_ID,
      name: "Keyline AI",
      preset: "keyline",
      kind: "acp_local",
      command: "builtin:keyline",
      available: true,
    } as RuntimeProviderRecord;

    const initialTrackerModel = input.model === "fast"
      ? undefined
      : (input.model && input.model !== "inherit" ? input.model : parentModelId);
    const tracker = new SubagentProgressTracker({
      executionPath: "in_process_pi",
      providerId: KEYLINE_RUNTIME_ID,
      providerName: "Keyline AI",
      providerPreset: "keyline",
      model: initialTrackerModel,
      title: input.title,
      readOnly,
      startedAt,
      onPublish: onProgress,
    });
    tracker.emitInitial();

    let streamed = "";
    let finalText = "";
    let runtimeError: string | undefined;
    let usage: RunUsage | undefined;
    let resolvedModelId: string | undefined;

    // Cache-stable key shared by sibling subagents with identical profile & workspace.
    const promptCacheKeySeed = [
      "pi_subagent",
      grant.agentId,
      grant.channelId,
      resolvedCwd,
      readOnly ? "ro" : "rw",
      input.model ?? "inherit",
    ].join("|");

    try {
      const { modelId } = await runHarness({
        request: {
          runId: `pi-subagent:${randomUUID().slice(0, 12)}`,
          channelId: grant.channelId,
          agent: isolatedAgent,
          provider: providerStub,
          cwd: resolvedCwd || grant.cwd,
          prompt: userPrompt,
          systemContext: staticSystemPrompt,
          attachments: [],
          executionSafetyMode: isolatedAgent.executionSafetyMode ?? DEFAULT_EXECUTION_SAFETY_MODE,
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          taskDir: grant.taskDir,
          timeoutMs,
          signal: controller.signal,
          onTimeoutControlReady: (control) => {
            childTimeoutControl = control ?? undefined;
          },
        },
        requestedModel: input.model,
        parentModelId,
        staticSystemPrompt,
        directTools,
        promptCacheKeySeed,
        emit: (event) => {
          touchRunTimeout();
          timeout.touch();
          if (event.type === "usage" && event.usage?.model) {
            resolvedModelId = event.usage.model;
            tracker.setModel(resolvedModelId);
          }
          tracker.onEvent(event);
          if (event.type === "text_delta" && event.text) {
            streamed += event.text;
          } else if (event.type === "usage") {
            usage = mergeUsage(usage, event.usage);
          } else if (event.type === "completed") {
            if (event.finalText) finalText = event.finalText;
          } else if (event.type === "failed") {
            runtimeError = event.error;
          }
        },
      });
      resolvedModelId = modelId;
      tracker.setModel(resolvedModelId);

      if (controller.signal.aborted) {
        const msg = parentSignal?.aborted
          ? "当前任务或对话已停止，子任务已取消。"
          : `子任务执行超过 ${timeoutSec} 秒已超时，请缩小范围后重试。`;
        tracker.finish({ error: msg, usage });
        throw new Error(msg);
      }
      if (runtimeError) {
        const msg = `子任务执行失败：${runtimeError}`;
        tracker.finish({ error: msg, usage });
        throw new Error(msg);
      }

      const output = finalText.trim() || streamed.trim();
      if (!output) {
        const msg = "子任务未返回有效结果，请检查 Keyline AI 状态。";
        tracker.finish({ error: msg, usage });
        throw new Error(msg);
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      tracker.finish({ output, usage });

      return {
        ok: true,
        executionPath: "in_process_pi",
        providerId: KEYLINE_RUNTIME_ID,
        providerName: "Keyline AI",
        ...(resolvedModelId ? { model: resolvedModelId } : {}),
        readOnly,
        durationMs,
        output,
        ...(usage ? { usage } : {}),
      };
    } catch (err) {
      if (tracker.snapshot().status === "running") {
        tracker.finish({
          error: err instanceof Error ? err.message : String(err),
          usage,
        });
      }
      throw err;
    } finally {
      if (usage && onRecordUsage) {
        try {
          onRecordUsage({
            providerId: KEYLINE_RUNTIME_ID,
            model: resolvedModelId ?? usage.model,
            usage,
            durationMs: Math.max(0, Date.now() - startedAt),
          });
        } catch {
          // Non-fatal usage accounting
        }
      }
      timeout.dispose();
      parentSignal?.removeEventListener("abort", onParentAbort);
      tracker.dispose();
    }
  };

  return gate ? gate.run(readOnly, parentSignal, execute) : execute();
}
