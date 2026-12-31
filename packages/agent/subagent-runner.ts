import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  DEFAULT_EXECUTION_SAFETY_MODE,
  boundText,
  normalizeReasoningEffort,
  type AgentProfile,
  type ExecutionSafetyMode,
  type MatterDocument,
  type ReasoningEffortLevel,
  type RunUsage,
  type RuntimeProviderRecord,
} from "./protocol.ts";
import { findRuntimeCatalogEntry, KEYLINE_RUNTIME_ID, runtimeEngineKey } from "./runtime-catalog.ts";
import type { AgentRuntimeAdapter, RuntimeEvent, RuntimeLaunchRequest } from "./runtime-adapter.ts";
import { PauseableTimeout } from "./runtime-permissions.ts";
import { mergeUsage, summarizeToolCallLabel } from "./execution-trace.ts";
import { isPathInside, resolveGrantPath, type McpRunGrant } from "./mcp/types.ts";
import {
  SUBAGENT_MAX_STEPS,
  extractCanonicalSubagentToolName,
  isSubagentToolName,
  parseSubagentProgressPayload,
  type SubagentLiveStep,
  type SubagentProgressPayload,
} from "./subagent-protocol.ts";
import {
  appendOutsideMarkdownFence,
  isUltraWeakNanoModel,
  normalizeSubagentTaskKindArg,
  normalizeSubagentTierArg,
  parseSubagentModelArg,
  redactSensitiveSubagentText,
  type SubagentModelTier,
  type SubagentTaskKind,
} from "./subagent-tiers.ts";
import type { SubagentRoutingMetadata } from "./subagent-router.ts";
export {
  SUBAGENT_MAX_STEPS,
  extractCanonicalSubagentToolName,
  isSubagentToolName,
  parseSubagentProgressPayload,
  type SubagentLiveStep,
  type SubagentProgressPayload,
};
export type { SubagentModelTier, SubagentTaskKind, SubagentRoutingMetadata };

export const RUN_ENGINE_SUBAGENT_DEFAULT_TIMEOUT_SEC = 600;
export const RUN_ENGINE_SUBAGENT_MAX_TIMEOUT_SEC = 900;
export const ANTIGRAVITY_DEFAULT_SYNC_WAIT_SEC = 120;
export const SUBAGENT_MIN_SYNC_WAIT_SEC = 1;
export const PI_SUBAGENT_DEFAULT_TIMEOUT_SEC = 300;
export const PI_SUBAGENT_MAX_TIMEOUT_SEC = 600;
export const SUBAGENT_MIN_TIMEOUT_SEC = 15;
export const SUBAGENT_PROGRESS_THROTTLE_MS = 250;
export const SUBAGENT_MAX_DOCUMENTS = 6;
export const SUBAGENT_MAX_DOCUMENT_BYTES = 12_000;
export const SUBAGENT_MAX_TOTAL_DOCUMENT_BYTES = 36_000;
export const SUBAGENT_MAX_OUTPUT_SNAPSHOT_BYTES = 48_000;

import { parseWork, type WorkUnit } from "./subagent-work.ts";

export interface RunEngineSubagentInput {
  workUnit?: WorkUnit;
  engine?: string;
  prompt: string;
  title?: string;
  planStepId?: string;
  taskKind?: SubagentTaskKind;
  tier?: SubagentModelTier;
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  readOnly?: boolean;
  cwd?: string;
  paths?: string[];
  documentIds?: string[];
  timeoutSec?: number;
  async?: boolean;
  syncWaitSec?: number;
  wakeNote?: string;
}

export interface RunEngineSubagentResult {
  attemptId?: string;
  suggestedStages?: string[];
  ok: true;
  executionPath: "external_adapter" | "in_process_pi";
  providerId: string;
  providerName: string;
  model?: string;
  tier?: SubagentModelTier;
  taskKind?: SubagentTaskKind;
  routing?: SubagentRoutingMetadata;
  readOnly: boolean;
  durationMs: number;
  stepCount?: number;
  output: string;
  usage?: RunUsage;
}

export interface RunEngineSubagentAsyncResult {
  attemptId?: string;
  suggestedStages?: string[];
  ok: true;
  mode: "async" | "detached_async";
  status: "running";
  detached?: boolean;
  jobId: string;
  executionPath: "external_adapter" | "in_process_pi";
  providerId: string;
  providerName: string;
  providerPreset?: string;
  model?: string;
  tier?: SubagentModelTier;
  taskKind?: SubagentTaskKind;
  routing?: SubagentRoutingMetadata;
  title?: string;
  readOnly: boolean;
  wakeOnComplete: boolean;
  elapsedMs?: number;
  stepCount?: number;
  activeLabel?: string;
  message: string;
}

export type RunEngineSubagentCallResult = RunEngineSubagentResult | RunEngineSubagentAsyncResult;

export function defaultSyncWaitSecForCaller(
  callerProvider?: Pick<RuntimeProviderRecord, "id" | "name" | "preset" | "kind" | "command">,
): number | undefined {
  if (!callerProvider) return undefined;
  const preset = (callerProvider.preset ?? "").toLowerCase();
  const key = runtimeEngineKey(callerProvider as RuntimeProviderRecord).toLowerCase();
  if (preset === "agy" || key === "antigravity" || key === "agy") {
    return ANTIGRAVITY_DEFAULT_SYNC_WAIT_SEC;
  }
  return undefined;
}

export interface PiSubagentInput {
  prompt: string;
  title?: string;
  planStepId?: string;
  tier?: SubagentModelTier;
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  readOnly?: boolean;
  cwd?: string;
  paths?: string[];
  documentIds?: string[];
  timeoutSec?: number;
}

export interface CheckedSubagentPath {
  raw: string;
  resolved: string;
  exists: boolean;
  kind: "file" | "dir" | "symlink" | "missing";
}

export function resolveSubagentTargetProvider(
  providers: readonly RuntimeProviderRecord[],
  rawTarget?: string,
): RuntimeProviderRecord | undefined {
  const clean = rawTarget?.trim();
  if (!clean) return undefined;
  const direct = providers.find((p) => p.id === clean);
  if (direct) return direct;
  const needle = clean.toLowerCase();
  const aliasMap: Record<string, string> = {
    agy: "antigravity",
    antigravity: "antigravity",
    claude: "claude-code",
    "claude-code": "claude-code",
    "claude code": "claude-code",
    codex: "codex",
    opencode: "opencode",
    gemini: "gemini",
    keyline: "keyline-ai",
    "keyline-ai": "keyline-ai",
    "keyline ai": "keyline-ai",
  };
  const canonicalNeedle = aliasMap[needle] ?? needle;
  const candidates = providers.filter((p) => {
    const key = runtimeEngineKey(p).toLowerCase();
    const preset = (p.preset ?? "").toLowerCase();
    const cat = findRuntimeCatalogEntry(p);
    const catId = (cat?.id ?? "").toLowerCase();
    const shortName = (cat?.shortName ?? "").toLowerCase();
    const name = p.name.toLowerCase();
    return (
      key === canonicalNeedle
      || preset === canonicalNeedle
      || catId === canonicalNeedle
      || shortName === canonicalNeedle
      || name === canonicalNeedle
      || key === needle
      || preset === needle
      || shortName === needle
      || name.includes(needle)
    );
  });
  return candidates.find((p) => p.available) ?? candidates[0];
}

function cleanStringArray(value: unknown, maxItems = 24, maxLength = 512): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    out.push(trimmed.slice(0, maxLength));
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

function parseTimeoutSec(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(SUBAGENT_MIN_TIMEOUT_SEC, Math.min(max, Math.floor(value)));
}

export function normalizeRunEngineSubagentInput(args: Record<string, unknown>): RunEngineSubagentInput {
  const rawEngine = typeof args.engine === "string" ? args.engine.trim() : "";
  const engine = rawEngine && rawEngine.toLowerCase() !== "auto" ? rawEngine : undefined;
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    throw new Error("请提供必填参数 prompt（明确的子任务目标、范围与输出要求）。");
  }
  const title = typeof args.title === "string" ? redactSensitiveSubagentText(args.title.trim()).slice(0, 120) : undefined;
  const planStepId = typeof args.planStepId === "string" && args.planStepId.trim()
    ? args.planStepId.trim().slice(0, 80)
    : undefined;
  const taskKind = args.taskKind !== undefined && args.taskKind !== null
    ? normalizeSubagentTaskKindArg(args.taskKind)
    : undefined;
  const rawModel = typeof args.model === "string" && args.model.trim() ? args.model.trim().slice(0, 160) : undefined;
  const parsedModel = parseSubagentModelArg(rawModel);
  const explicitTier = normalizeSubagentTierArg(args.tier);
  // Prevent pure tier keywords ("light"/"balanced"/"heavy"/"fast"/"inherit") from being forwarded as literal CLI model IDs.
  const model = parsedModel.explicitModel;
  const tier = explicitTier ?? parsedModel.tier;
  const reasoningEffort = normalizeReasoningEffort(args.reasoningEffort);
  const readOnly = args.readOnly === false ? false : true;
  const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim().slice(0, 512) : undefined;
  const paths = cleanStringArray(args.paths, 24, 512);
  const documentIds = cleanStringArray(args.documentIds, SUBAGENT_MAX_DOCUMENTS, 120);
  const timeoutSec = parseTimeoutSec(args.timeoutSec, RUN_ENGINE_SUBAGENT_DEFAULT_TIMEOUT_SEC, RUN_ENGINE_SUBAGENT_MAX_TIMEOUT_SEC);
  const workUnit = parseWork(args.workUnit);
  const async = args.async === true;
  const rawSyncWait = typeof args.syncWaitSec === "number" && Number.isFinite(args.syncWaitSec)
    ? Math.max(SUBAGENT_MIN_SYNC_WAIT_SEC, Math.min(RUN_ENGINE_SUBAGENT_MAX_TIMEOUT_SEC, Math.floor(args.syncWaitSec)))
    : undefined;
  const wakeNote = typeof args.wakeNote === "string" && args.wakeNote.trim()
    ? boundText(redactSensitiveSubagentText(args.wakeNote.trim()), 500)
    : undefined;
  return {
    ...(workUnit ? { workUnit } : {}),
    ...(engine ? { engine } : {}),
    prompt,
    ...(title ? { title } : {}),
    ...(planStepId ? { planStepId } : {}),
    ...(taskKind ? { taskKind } : {}),
    ...(tier ? { tier } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    readOnly,
    ...(cwd ? { cwd } : {}),
    ...(paths ? { paths } : {}),
    ...(documentIds ? { documentIds } : {}),
    timeoutSec: Math.min(timeoutSec,workUnit?.budgetSec ?? timeoutSec),
    ...(async ? { async: true } : {}),
    ...(rawSyncWait !== undefined ? { syncWaitSec: rawSyncWait } : {}),
    ...(wakeNote ? { wakeNote } : {}),
  };
}

export function normalizePiSubagentInput(args: Record<string, unknown>): PiSubagentInput {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    throw new Error("请提供必填参数 prompt（明确的子任务目标、范围与输出要求）。");
  }
  const title = typeof args.title === "string" ? redactSensitiveSubagentText(args.title.trim()).slice(0, 120) : undefined;
  const planStepId = typeof args.planStepId === "string" && args.planStepId.trim()
    ? args.planStepId.trim().slice(0, 80)
    : undefined;
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim().slice(0, 160) : undefined;
  const tier = normalizeSubagentTierArg(args.tier);
  const reasoningEffort = normalizeReasoningEffort(args.reasoningEffort);
  const readOnly = args.readOnly === false ? false : true;
  const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim().slice(0, 512) : undefined;
  const paths = cleanStringArray(args.paths, 24, 512);
  const documentIds = cleanStringArray(args.documentIds, SUBAGENT_MAX_DOCUMENTS, 120);
  const timeoutSec = parseTimeoutSec(args.timeoutSec, PI_SUBAGENT_DEFAULT_TIMEOUT_SEC, PI_SUBAGENT_MAX_TIMEOUT_SEC);
  return {
    prompt,
    ...(title ? { title } : {}),
    ...(planStepId ? { planStepId } : {}),
    ...(tier ? { tier } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    readOnly,
    ...(cwd ? { cwd } : {}),
    ...(paths ? { paths } : {}),
    ...(documentIds ? { documentIds } : {}),
    timeoutSec,
  };
}

export function inspectSubagentPaths(
  rawPaths: readonly string[] | undefined,
  resolvePath: (raw: string) => string,
): CheckedSubagentPath[] {
  if (!rawPaths?.length) return [];
  const seen = new Set<string>();
  const out: CheckedSubagentPath[] = [];
  for (const raw of rawPaths) {
    const clean = raw.trim();
    if (!clean) continue;
    const resolved = resolvePath(clean);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    let exists = false;
    let kind: CheckedSubagentPath["kind"] = "missing";
    try {
      const stat = lstatSync(resolved);
      exists = true;
      kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : "file";
    } catch {
      exists = false;
      kind = "missing";
    }
    out.push({ raw: clean, resolved, exists, kind });
  }
  return out;
}

function isInsideSubagentSandbox(baseCwd: string, candidate: string): boolean {
  if (!baseCwd) return true;
  const rel = relative(resolve(baseCwd), resolve(candidate));
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    return false;
  }
  let probe = resolve(candidate);
  while (probe) {
    if (existsSync(probe)) {
      return isPathInside(baseCwd, probe);
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return false;
}

export function resolveSubagentPath(
  grant: McpRunGrant,
  resolvedCwd: string,
  raw: string,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const baseCwd = grant.cwd && existsSync(grant.cwd) ? grant.cwd : "";
  const assertWithinSandbox = (candidate: string): string => {
    if (baseCwd && !isInsideSubagentSandbox(baseCwd, candidate)) {
      throw new Error(`路径「${trimmed}」超出当前任务授权工作区范围。`);
    }
    return candidate;
  };
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\") || isAbsolute(trimmed)) {
    return assertWithinSandbox(resolveGrantPath(grant, trimmed));
  }
  if (resolvedCwd && resolvedCwd !== baseCwd) {
    const relativeToSubCwd = resolve(resolvedCwd, trimmed);
    const subAllowed = !baseCwd || isInsideSubagentSandbox(baseCwd, relativeToSubCwd);
    const existsInSubCwd = subAllowed && (() => {
      try {
        lstatSync(relativeToSubCwd);
        return true;
      } catch {
        return false;
      }
    })();
    if (existsInSubCwd) {
      return relativeToSubCwd;
    }
    const relativeToGrant = resolveGrantPath(grant, trimmed);
    const grantAllowed = !baseCwd || isInsideSubagentSandbox(baseCwd, relativeToGrant);
    const existsInGrant = grantAllowed && (() => {
      try {
        lstatSync(relativeToGrant);
        return true;
      } catch {
        return false;
      }
    })();
    if (existsInGrant) {
      return relativeToGrant;
    }
    return assertWithinSandbox(relativeToSubCwd);
  }
  return assertWithinSandbox(resolveGrantPath(grant, trimmed));
}

export function resolveSubagentWorkingDirectory(grant: McpRunGrant, requestedCwd?: string): string {
  const baseCwd = grant.cwd && existsSync(grant.cwd) ? grant.cwd : "";
  if (!requestedCwd) {
    return baseCwd;
  }
  const candidate = resolveGrantPath(grant, requestedCwd);
  if (!candidate || !existsSync(candidate)) {
    throw new Error(`指定的子目录不存在：${requestedCwd}`);
  }
  if (baseCwd && !isPathInside(baseCwd, candidate)) {
    throw new Error(`cwd 必须位于当前授权工作区内：${requestedCwd}`);
  }
  return candidate;
}

export function buildSubagentSystemPrompt(params: {
  readOnly: boolean;
  executionPath: "external_adapter" | "in_process_pi";
  tier?: SubagentModelTier;
}): string {
  const lines = [
    "你正在 Keyline 宿主的隔离执行上下文中完成主对话委派的单个自包含子任务。",
    "你的完整输出会直接返回给主对话继续推进，因此请结论先行、提供精确依据（文件路径、行号、命令/校验结果或未核实项），避免寒暄与无关铺垫。",
    params.readOnly
      ? "【只读边界】本次执行严格处于只读模式：禁止修改、写入、删除文件，禁止执行写状态命令或对外发送。"
      : "【受限执行边界】本次执行允许在授权工作区内进行必要操作，涉及敏感或高风险动作将由宿主审批门禁把关；请严格限定在子任务目标范围内。",
    "【隔离约束】禁止嵌套发起新的跨引擎/内部子代理，禁止修改长期记忆或对外发送消息。",
  ];
  if (params.tier === "light") {
    lines.push("【轻装交付】严格提炼结论与精确文件/行号证据返回，禁止将大段原始日志或冗余全文原样回灌主对话。");
  } else if (params.tier === "heavy") {
    lines.push("【深度攻坚】聚焦根因验证、关键边界条件、潜在回归风险与可直接落地的裁决或修复方案。");
  }
  if (params.executionPath === "in_process_pi") {
    lines.push("优先使用只读代码与文档检索工具快速定位事实，收集完关键证据后立即整理返回。");
  }
  return lines.join("\n");
}

export function buildSubagentUserPrompt(params: {
  prompt: string;
  checkedPaths?: readonly CheckedSubagentPath[];
  documents?: readonly MatterDocument[];
}): string {
  let out = redactSensitiveSubagentText(params.prompt.trim());
  const inline = (value: string) => redactSensitiveSubagentText(value).replace(/[\r\n]+/g, " ");
  const inlinePath = (path: string) => inline(path).split(/([/\\])/).map(inline).join("");
  if (params.checkedPaths && params.checkedPaths.length > 0) {
    const pathLines = params.checkedPaths.map((item) => {
      const status = item.exists ? item.kind : "missing";
      return `- ${inlinePath(item.raw)} -> ${inlinePath(item.resolved)} (${status})`;
    });
    out = appendOutsideMarkdownFence(out, `## 重点关注路径\n${pathLines.join("\n")}`);
  }
  if (params.documents && params.documents.length > 0) {
    out = appendOutsideMarkdownFence(out, "## 附带任务文档");
    let remaining = SUBAGENT_MAX_TOTAL_DOCUMENT_BYTES;
    for (const doc of params.documents.slice(0, SUBAGENT_MAX_DOCUMENTS)) {
      if (remaining < 3) break;
      const budget = Math.min(SUBAGENT_MAX_DOCUMENT_BYTES, remaining);
      const excerpt = boundText(redactSensitiveSubagentText(doc.content ?? ""), budget);
      remaining -= Buffer.byteLength(excerpt, "utf8");
      out = appendOutsideMarkdownFence(out, `### ${inline(doc.title)} (${inline(doc.id)}, v${doc.currentRevision})\n${excerpt}`);
    }
  }
  return out;
}

function compactEngineLabel(providerName: string, preset?: string): string {
  if (preset) {
    const entry = findRuntimeCatalogEntry({ preset } as RuntimeProviderRecord);
    if (entry?.shortName) return entry.shortName;
  }
  return providerName.trim() || "执行引擎";
}

function sanitizeSubagentStepLabel(name: string, label?: string, input?: string): string {
  const cleanLabel = redactSensitiveSubagentText(label ?? "").trim();
  if (cleanLabel && cleanLabel.toLowerCase() !== name.trim().toLowerCase()) {
    return boundText(cleanLabel, 96);
  }
  return boundText(summarizeToolCallLabel(name, redactSensitiveSubagentText(input ?? "")), 96);
}

export class SubagentDeadlineError extends Error {}

export function sanitizeSubagentError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const safe = redactSensitiveSubagentText(message);
  return error instanceof Error && safe === message ? error : new Error(safe);
}

export class SubagentProgressTracker {
  private readonly executionPath: "external_adapter" | "in_process_pi";
  private readonly providerId: string;
  private readonly providerName: string;
  private readonly providerPreset?: string;
  private model?: string;
  private observedModel?: string;
  private readonly tier?: SubagentModelTier;
  private readonly title?: string;
  private readonly readOnly: boolean;
  private readonly startedAt: number;
  private readonly onPublish: (payload: SubagentProgressPayload, headlineLabel: string, force: boolean) => void;
  private readonly steps: SubagentLiveStep[] = [];
  private readonly stepIndexById = new Map<string, number>();
  private thinkingSeq = 0;
  private activeThinkingId: string | undefined;
  private activeLabel: string | undefined;
  private usage: RunUsage | undefined;
  private lastPublishedAt = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private status: "running" | "completed" | "failed" = "running";
  private finishedAt: number | undefined;
  private output: string | undefined;
  private error: string | undefined;
  private jobId: string | undefined;
  private asyncMode: "sync" | "async" | "detached" | undefined;

  constructor(params: {
    executionPath: "external_adapter" | "in_process_pi";
    providerId: string;
    providerName: string;
    providerPreset?: string;
    model?: string;
    tier?: SubagentModelTier;
    title?: string;
    readOnly: boolean;
    startedAt?: number;
    jobId?: string;
    asyncMode?: "sync" | "async" | "detached";
    onPublish: (payload: SubagentProgressPayload, headlineLabel: string, force: boolean) => void;
  }) {
    this.executionPath = params.executionPath;
    this.providerId = params.providerId;
    this.providerName = params.providerName;
    this.providerPreset = params.providerPreset;
    this.model = params.model;
    this.tier = params.tier;
    this.title = params.title;
    this.readOnly = params.readOnly;
    this.startedAt = params.startedAt ?? Date.now();
    this.jobId = params.jobId;
    this.asyncMode = params.asyncMode;
    this.onPublish = params.onPublish;
  }

  private pushOrUpdateStep(step: SubagentLiveStep) {
    const existingIdx = this.stepIndexById.get(step.id);
    if (existingIdx !== undefined && this.steps[existingIdx]) {
      this.steps[existingIdx] = {
        ...this.steps[existingIdx]!,
        ...step,
        startedAt: this.steps[existingIdx]!.startedAt,
      };
      return;
    }
    this.steps.push(step);
    if (this.steps.length > SUBAGENT_MAX_STEPS) {
      // Preserve earliest 10 steps + most recent 30 steps.
      const keepHead = 10;
      const keepTail = SUBAGENT_MAX_STEPS - keepHead;
      const trimmed = [
        ...this.steps.slice(0, keepHead),
        ...this.steps.slice(-keepTail),
      ];
      this.steps.length = 0;
      this.steps.push(...trimmed);
      this.stepIndexById.clear();
      this.steps.forEach((item, idx) => this.stepIndexById.set(item.id, idx));
      return;
    }
    this.stepIndexById.set(step.id, this.steps.length - 1);
  }

  private closeOpenThinking(now: number, detail?: string) {
    if (!this.activeThinkingId) return;
    const idx = this.stepIndexById.get(this.activeThinkingId);
    if (idx !== undefined && this.steps[idx]) {
      this.steps[idx] = {
        ...this.steps[idx]!,
        status: "completed",
        finishedAt: now,
        ...(detail ? { detail: boundText(detail, 240) } : {}),
      };
    }
    this.activeThinkingId = undefined;
  }

  snapshot(): SubagentProgressPayload {
    const now = this.finishedAt ?? Date.now();
    const model = this.currentModel;
    const usage = this.currentUsage;
    return {
      __keylineSubagent: 1,
      executionPath: this.executionPath,
      providerId: this.providerId,
      providerName: this.providerName,
      ...(this.providerPreset ? { providerPreset: this.providerPreset } : {}),
      ...(model ? { model } : {}),
      ...(this.tier ? { tier: this.tier } : {}),
      ...(this.title ? { title: this.title } : {}),
      readOnly: this.readOnly,
      status: this.status,
      startedAt: this.startedAt,
      ...(this.finishedAt ? { finishedAt: this.finishedAt } : {}),
      durationMs: Math.max(0, now - this.startedAt),
      ...(this.activeLabel ? { activeLabel: this.activeLabel } : {}),
      steps: this.steps.map((s) => ({ ...s })),
      ...(this.output !== undefined ? { output: boundText(this.output, SUBAGENT_MAX_OUTPUT_SNAPSHOT_BYTES) } : {}),
      ...(this.error ? { error: boundText(this.error, 800) } : {}),
      ...(usage ? { usage } : {}),
      ...(this.jobId ? { jobId: this.jobId } : {}),
      ...(this.asyncMode ? { asyncMode: this.asyncMode } : {}),
    };
  }

  headlineLabel(): string {
    const engine = compactEngineLabel(this.providerName, this.providerPreset);
    const parts: string[] = [engine];
    if (this.title) parts.push(boundText(this.title, 48));
    if (this.status === "running" && this.activeLabel) {
      parts.push(boundText(this.activeLabel, 48));
    }
    return parts.join(" · ");
  }

  private schedulePublish(force = false) {
    if (force) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      this.lastPublishedAt = Date.now();
      this.onPublish(this.snapshot(), this.headlineLabel(), true);
      return;
    }
    const elapsed = Date.now() - this.lastPublishedAt;
    if (elapsed >= SUBAGENT_PROGRESS_THROTTLE_MS) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      this.lastPublishedAt = Date.now();
      this.onPublish(this.snapshot(), this.headlineLabel(), false);
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.lastPublishedAt = Date.now();
        this.onPublish(this.snapshot(), this.headlineLabel(), false);
      }, Math.max(20, SUBAGENT_PROGRESS_THROTTLE_MS - elapsed));
      this.flushTimer.unref?.();
    }
  }

  emitInitial() {
    this.activeLabel = "准备执行";
    this.schedulePublish(true);
  }

  get currentModel(): string | undefined {
    return this.observedModel ?? this.model;
  }

  get runtimeModel(): string | undefined {
    return this.observedModel;
  }

  get currentUsage(): RunUsage | undefined {
    const model = this.currentModel;
    return this.usage && model ? { ...this.usage, model } : this.usage;
  }

  setFallbackModel(model?: string) {
    if (model?.trim()) this.model = model.trim();
  }

  private observeModel(raw?: string) {
    const model = redactSensitiveSubagentText(raw ?? "").trim();
    if (!model) return;
    const changed = model !== this.currentModel;
    this.observedModel = model;
    if (changed) this.schedulePublish(true);
  }

  setAsyncMeta(meta: { jobId?: string; asyncMode?: "sync" | "async" | "detached" }, publish = true) {
    if (meta.jobId) this.jobId = meta.jobId;
    if (meta.asyncMode) this.asyncMode = meta.asyncMode;
    if (publish) {
      this.schedulePublish(true);
    }
  }

  onEvent(event: RuntimeEvent) {
    if (this.status !== "running") return;
    const now = Date.now();
    switch (event.type) {
      case "session_bound": {
        this.observeModel(event.model);
        break;
      }
      case "thinking": {
        const clean = redactSensitiveSubagentText(event.detail).trim();
        if (!clean) break;
        if (!this.activeThinkingId) {
          this.thinkingSeq += 1;
          this.activeThinkingId = `think-${this.thinkingSeq}`;
          this.pushOrUpdateStep({
            id: this.activeThinkingId,
            kind: "thinking",
            name: "thinking",
            label: boundText(clean.split(/\r?\n/, 1)[0] || "分析思路", 80),
            status: "running",
            startedAt: now,
            detail: boundText(clean, 240),
          });
        } else {
          this.pushOrUpdateStep({
            id: this.activeThinkingId,
            kind: "thinking",
            name: "thinking",
            label: boundText(clean.split(/\r?\n/, 1)[0] || "分析思路", 80),
            status: "running",
            startedAt: now,
            detail: boundText(clean, 240),
          });
        }
        this.activeLabel = boundText(clean.split(/\r?\n/, 1)[0] || "思考中", 64);
        this.schedulePublish(false);
        break;
      }
      case "tool_start": {
        this.closeOpenThinking(now);
        const label = sanitizeSubagentStepLabel(event.name, event.label, event.input);
        this.pushOrUpdateStep({
          id: event.id,
          kind: "tool",
          name: event.name,
          label,
          status: "running",
          startedAt: now,
        });
        this.activeLabel = label;
        this.schedulePublish(false);
        break;
      }
      case "tool_end": {
        this.closeOpenThinking(now);
        const existingIdx = this.stepIndexById.get(event.id);
        const existing = existingIdx !== undefined ? this.steps[existingIdx] : undefined;
        const label = sanitizeSubagentStepLabel(
          event.name || existing?.name || "tool",
          event.label || existing?.label,
          event.input,
        );
        const status = event.status ?? (event.error ? "failed" : "completed");
        this.pushOrUpdateStep({
          id: event.id,
          kind: "tool",
          name: event.name || existing?.name || "tool",
          label,
          status,
          startedAt: existing?.startedAt ?? now,
          finishedAt: now,
          ...(event.error ? { detail: boundText(redactSensitiveSubagentText(event.error), 200) } : {}),
        });
        this.schedulePublish(false);
        break;
      }
      case "text_delta": {
        if (event.text.trim()) {
          this.closeOpenThinking(now);
          this.activeLabel = "整理结论";
          this.schedulePublish(false);
        }
        break;
      }
      case "usage": {
        this.usage = mergeUsage(this.usage, event.usage);
        this.observeModel(event.usage.model);
        break;
      }
      default:
        break;
    }
  }

  finish(result: { output?: string; error?: string; usage?: RunUsage }): SubagentProgressPayload {
    if (this.status !== "running") {
      return this.snapshot();
    }
    const now = Date.now();
    this.closeOpenThinking(now);
    if (result.usage) {
      this.usage = mergeUsage(this.usage, result.usage);
    }
    for (let i = 0; i < this.steps.length; i += 1) {
      if (this.steps[i]!.status === "running") {
        this.steps[i] = {
          ...this.steps[i]!,
          status: result.error ? "failed" : "completed",
          finishedAt: now,
        };
      }
    }
    this.finishedAt = now;
    if (result.error) {
      this.status = "failed";
      this.error = result.error;
      this.activeLabel = undefined;
    } else {
      this.status = "completed";
      this.output = result.output ?? "";
      this.activeLabel = undefined;
    }
    this.schedulePublish(true);
    return this.snapshot();
  }

  dispose() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }
}

export interface RunIsolatedSubagentDeps {
  dataDir: string;
  grant: McpRunGrant;
  input: RunEngineSubagentInput;
  targetProvider: RuntimeProviderRecord;
  resolvedAgent: AgentProfile;
  resolvedModel?: string;
  resolvedTier?: SubagentModelTier;
  resolvedReasoningEffort?: ReasoningEffortLevel;
  effectiveSafetyMode: ExecutionSafetyMode;
  adapter: AgentRuntimeAdapter;
  documents: MatterDocument[];
  parentSignal?: AbortSignal;
  requestSignal?: AbortSignal;
  shouldIgnoreRequestAbort?: () => boolean;
  shouldIgnoreParentAbort?: () => boolean;
  externalController?: AbortController;
  jobId?: string;
  asyncMode?: "sync" | "async" | "detached";
  onTrackerReady?: (tracker: SubagentProgressTracker) => void;
  onPermissionRequest?: RuntimeLaunchRequest["onPermissionRequest"];
  touchRunTimeout: () => void;
  onProgress: (payload: SubagentProgressPayload, headlineLabel: string, force: boolean) => void;
  onRecordUsage?: (entry: {
    providerId: string;
    model?: string;
    usage: RunUsage;
    durationMs: number;
  }) => void;
}

export async function runIsolatedEngineSubagent(
  deps: RunIsolatedSubagentDeps,
): Promise<RunEngineSubagentResult> {
  const {
    dataDir,
    grant,
    input,
    targetProvider,
    resolvedAgent,
    resolvedModel,
    resolvedTier,
    resolvedReasoningEffort,
    effectiveSafetyMode,
    adapter,
    documents,
    parentSignal,
    requestSignal,
    shouldIgnoreRequestAbort,
    shouldIgnoreParentAbort,
    externalController,
    jobId,
    asyncMode,
    onTrackerReady,
    onPermissionRequest,
    touchRunTimeout,
    onProgress,
    onRecordUsage,
  } = deps;

  const readOnly = input.readOnly !== false;
  if (!readOnly && effectiveSafetyMode === "readonly") {
    throw new Error("当前运行处于只读安全模式，禁止以可写模式拉起子代理（readOnly: false）。");
  }
  if (parentSignal?.aborted && !shouldIgnoreParentAbort?.()) {
    throw new Error("当前任务或对话已停止，子任务已取消。");
  }
  if (requestSignal?.aborted && !shouldIgnoreRequestAbort?.()) {
    throw new Error("调用方连接已中断，子任务已取消。");
  }
  if (externalController?.signal.aborted) {
    throw new Error("子任务已取消。");
  }

  const resolvedCwd = resolveSubagentWorkingDirectory(grant, input.cwd);
  const checkedPaths = inspectSubagentPaths(input.paths, (raw) => resolveSubagentPath(grant, resolvedCwd, raw));

  const effectiveTier = resolvedTier ?? input.tier;
  const systemPrompt = buildSubagentSystemPrompt({
    readOnly,
    executionPath: "external_adapter",
    ...(effectiveTier ? { tier: effectiveTier } : {}),
  });
  const userPrompt = buildSubagentUserPrompt({
    prompt: input.prompt,
    checkedPaths,
    documents,
  });

  // Strictly isolated agent profile: disable all host MCP mutations/recursion and never pass mcpEndpoint.
  const isolatedAgent: AgentProfile = {
    ...resolvedAgent,
    ...(effectiveTier || resolvedModel || resolvedReasoningEffort
      ? {
          runtimeOverride: {
            ...(resolvedAgent.runtimeOverride ?? {}),
            ...(effectiveTier || resolvedModel ? { model: resolvedModel } : {}),
            ...(effectiveTier || resolvedReasoningEffort ? { reasoningEffort: resolvedReasoningEffort } : {}),
          },
        }
      : {}),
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

  const timeoutSec = input.timeoutSec ?? RUN_ENGINE_SUBAGENT_DEFAULT_TIMEOUT_SEC;
  const timeoutMs = timeoutSec * 1000;
  const controller = new AbortController();
  let abortReason: "timeout" | "parent_aborted" | "request_disconnected" | "cancelled" | null = null;
  const abortWith = (reason: "timeout" | "parent_aborted" | "request_disconnected" | "cancelled") => {
    if (!abortReason) abortReason = reason;
    if (!controller.signal.aborted) controller.abort();
  };
  const onParentAbort = () => {
    if (shouldIgnoreParentAbort?.()) return;
    abortWith("parent_aborted");
  };
  const onRequestAbort = () => {
    if (shouldIgnoreRequestAbort?.()) return;
    abortWith("request_disconnected");
  };
  const onExternalAbort = () => {
    abortWith("cancelled");
  };
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
  externalController?.signal.addEventListener("abort", onExternalAbort, { once: true });
  const timeout = new PauseableTimeout(timeoutMs, () => abortWith("timeout"));
  const wrappedPermissionRequest: RuntimeLaunchRequest["onPermissionRequest"] = !readOnly && onPermissionRequest
    ? async (perm) => {
        timeout.pause();
        try {
          return await onPermissionRequest(perm);
        } finally {
          timeout.resume();
        }
      }
    : undefined;

  const subagentDir = join(dataDir, "subagent-runs", randomUUID().slice(0, 12));
  mkdirSync(subagentDir, { recursive: true, mode: 0o700 });
  const cwd = resolvedCwd || subagentDir;
  const startedAt = Date.now();

  const tracker = new SubagentProgressTracker({
    executionPath: "external_adapter",
    providerId: targetProvider.id,
    providerName: findRuntimeCatalogEntry(targetProvider)?.shortName ?? targetProvider.name,
    providerPreset: targetProvider.preset,
    model: resolvedModel,
    ...(effectiveTier ? { tier: effectiveTier } : {}),
    title: input.title,
    readOnly,
    startedAt,
    ...(jobId ? { jobId } : {}),
    ...(asyncMode ? { asyncMode } : {}),
    onPublish: onProgress,
  });
  onTrackerReady?.(tracker);
  tracker.emitInitial();

  let streamed = "";
  let finalText = "";
  let runtimeError: string | undefined;
  let blockedModelError: Error | undefined;
  const protectAutomaticWrite = !readOnly && Boolean(effectiveTier) && !input.model;

  try {
    await adapter.run(
      {
        runId: `subagent:${randomUUID().slice(0, 12)}`,
        channelId: grant.channelId,
        agent: isolatedAgent,
        provider: targetProvider,
        cwd,
        prompt: userPrompt,
        systemContext: systemPrompt,
        attachments: [],
        executionSafetyMode: isolatedAgent.executionSafetyMode ?? DEFAULT_EXECUTION_SAFETY_MODE,
        taskDir: subagentDir,
        timeoutMs,
        signal: controller.signal,
        // Intentionally omit mcpEndpoint and resumeSessionId:
        // - Zero recursion (child cannot invoke run_engine_subagent or mutate host state)
        // - Zero pollution of parent channel_sessions
        ...(wrappedPermissionRequest ? { onPermissionRequest: wrappedPermissionRequest } : {}),
      },
      (event) => {
        touchRunTimeout();
        timeout.touch();
        tracker.onEvent(event);
        if (event.type === "usage" && input.workUnit) {
          const u=tracker.currentUsage;
          const {tokenBudget,costBudgetUsd}=input.workUnit;
          if ((tokenBudget !== undefined && (u?.totalTokens ?? ((u?.inputTokens??0)+(u?.outputTokens??0))) >= tokenBudget)
            || (costBudgetUsd !== undefined && u?.costUsd !== undefined && u.costUsd > costBudgetUsd)) {
            blockedModelError ??= new Error("工作单元已到预算，停止执行并保留检查点。");
            controller.abort();
            return;
          }
        }
        if (protectAutomaticWrite && isUltraWeakNanoModel(tracker.runtimeModel)) {
          blockedModelError ??= new Error("目标引擎报告使用了极弱档模型，已停止自动派发的可写子任务。");
          controller.abort();
          return;
        }
        if (event.type === "text_delta" && event.text) {
          streamed += event.text;
        } else if (event.type === "completed") {
          if (event.finalText) finalText = event.finalText;
        } else if (event.type === "failed") {
          runtimeError = event.error;
        }
      },
    );

    if (blockedModelError) throw blockedModelError;
    if (controller.signal.aborted) {
      const msg = abortReason === "cancelled"
        ? "子任务已取消。"
        : abortReason === "request_disconnected"
          ? "调用方连接已中断，子任务已中止。"
          : abortReason === "parent_aborted" || (parentSignal?.aborted && !shouldIgnoreParentAbort?.())
            ? "当前任务或对话已停止，子任务已取消。"
            : `子任务执行超过 ${timeoutSec} 秒已超时，请缩小范围后重试。`;
      if (abortReason === "timeout") throw new SubagentDeadlineError(msg);
      throw new Error(msg);
    }
    if (runtimeError) {
      throw new Error(`子任务执行失败：${runtimeError}`);
    }

    const output = redactSensitiveSubagentText(finalText.trim() || streamed.trim());
    if (!output) {
      throw new Error("子任务未返回有效结果，请检查目标执行引擎状态。");
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const { model, usage } = tracker.finish({ output });

    return {
      ok: true,
      executionPath: "external_adapter",
      providerId: targetProvider.id,
      providerName: findRuntimeCatalogEntry(targetProvider)?.shortName ?? targetProvider.name,
      ...(model ? { model } : {}),
      ...(effectiveTier ? { tier: effectiveTier } : {}),
      readOnly,
      durationMs,
      output,
      ...(usage ? { usage } : {}),
    };
  } catch (err) {
    const error = abortReason === "timeout"
      ? new SubagentDeadlineError(`子任务执行超过 ${timeoutSec} 秒已超时，请缩小范围后重试。`)
      : sanitizeSubagentError(blockedModelError ?? err);
    tracker.finish({ error: error.message });
    throw error;
  } finally {
    const { currentUsage: usage, currentModel: model } = tracker;
    if (usage && onRecordUsage) {
      try {
        onRecordUsage({
          providerId: targetProvider.id,
          model,
          usage,
          durationMs: Math.max(0, Date.now() - startedAt),
        });
      } catch {
        // Non-fatal usage accounting
      }
    }
    timeout.dispose();
    parentSignal?.removeEventListener("abort", onParentAbort);
    requestSignal?.removeEventListener("abort", onRequestAbort);
    externalController?.signal.removeEventListener("abort", onExternalAbort);
    tracker.dispose();
    try { rmSync(subagentDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function isSameLogicalEngine(
  a: RuntimeProviderRecord | undefined,
  b: RuntimeProviderRecord | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.id === b.id) return true;
  if (a.id === KEYLINE_RUNTIME_ID && b.id === KEYLINE_RUNTIME_ID) return true;
  return runtimeEngineKey(a) === runtimeEngineKey(b);
}
