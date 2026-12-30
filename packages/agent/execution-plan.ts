import { createHash } from "node:crypto";
import {
  boundText,
  type ExecutionPlanStep,
  type ExecutionPlanStepExecution,
  type ExecutionPlanStepStatus,
  type MatterExecutionPlan,
} from "./protocol.ts";
import {
  defaultTierForTaskKind,
  normalizeSubagentTaskKind,
  normalizeSubagentTier,
  type SubagentModelTier,
  type SubagentTaskKind,
} from "./subagent-tiers.ts";

const MAX_PLAN_STEPS = 24;
const MAX_PLAN_TITLE_BYTES = 120;
const MAX_STEP_TITLE_BYTES = 180;
const MAX_STEP_NOTE_BYTES = 200;
const MAX_EXPLANATION_BYTES = 280;

export interface ParsedExecutionPlanItem {
  title: string;
  status: ExecutionPlanStepStatus;
  note?: string;
  execution?: ExecutionPlanStepExecution;
  taskKind?: SubagentTaskKind;
  tier?: SubagentModelTier;
}

export interface ActivePlanStepRouting {
  stepId: string;
  stepTitle: string;
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  readOnly: boolean;
  hint: string;
}

export interface ResolvedPlanStepForSubagent {
  step: ExecutionPlanStep;
  explicit: boolean;
  suggestedTaskKind?: SubagentTaskKind;
  suggestedTier?: SubagentModelTier;
}

export function normalizeExecutionPlanStepExecution(raw: unknown): ExecutionPlanStepExecution | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase();
  if (clean === "main") return "main";
  if (clean === "subagent") return "subagent";
  return undefined;
}

export interface ParsedExecutionPlanPayload {
  items: ParsedExecutionPlanItem[];
  title?: string;
  explanation?: string;
}

export interface ExecutionPlanProgressSummary {
  total: number;
  completed: number;
  inProgress: number;
  blocked: number;
  pending: number;
  skipped: number;
  activeStep?: ExecutionPlanStep;
  nextPendingStep?: ExecutionPlanStep;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tryParseJson(raw?: string): unknown {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function isKeylineMcpPlanToolName(name?: string | null): boolean {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  return lower === "matter_plan_update" || lower.endsWith("__matter_plan_update");
}

export function isExecutionPlanToolName(name?: string | null): boolean {
  if (!name) return false;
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

export function normalizeExecutionPlanStatus(
  rawStatus: unknown,
  completedFlag?: unknown,
): ExecutionPlanStepStatus {
  if (completedFlag === true) return "completed";
  const normalized = typeof rawStatus === "string"
    ? rawStatus.trim().toLowerCase().replace(/[\s-]+/g, "_")
    : "";
  if (normalized === "completed" || normalized === "done" || normalized === "finished") {
    return "completed";
  }
  if (normalized === "in_progress" || normalized === "inprogress" || normalized === "running" || normalized === "active") {
    return "in_progress";
  }
  if (normalized === "blocked" || normalized === "failed" || normalized === "error") {
    return "blocked";
  }
  if (normalized === "skipped" || normalized === "cancelled" || normalized === "canceled") {
    return "skipped";
  }
  return "pending";
}

function normalizeStepKey(title: string): string {
  return title
    .replace(/^\s*(?:\d+[.、)\]]|[-*•])\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function makeStepId(title: string, fallbackIdx: number): string {
  const key = normalizeStepKey(title) || `step-${fallbackIdx + 1}`;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `step_${digest}`;
}

function extractRawPlanArray(record?: Record<string, unknown>): unknown[] | undefined {
  if (!record) return undefined;
  for (const candidate of [record.items, record.plan, record.todos, record.steps]) {
    if (Array.isArray(candidate) && candidate.length > 0) return candidate;
  }
  // Unwrap MCP content blocks: { content: [{ type: "text", text: "{...}" }] }
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      const partRec = asRecord(part);
      if (partRec?.type === "text" && typeof partRec.text === "string") {
        const nested = asRecord(tryParseJson(partRec.text));
        const nestedArr = extractRawPlanArray(nested);
        if (nestedArr) return nestedArr;
      }
    }
  }
  return undefined;
}

export function parseExecutionPlanItems(raw: unknown): ParsedExecutionPlanItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedExecutionPlanItem[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_PLAN_STEPS) break;
    if (typeof entry === "string") {
      const title = boundText(entry.replace(/\s+/g, " ").trim(), MAX_STEP_TITLE_BYTES);
      if (title) out.push({ title, status: "pending" });
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) continue;
    const rawTitle = typeof rec.step === "string" ? rec.step
      : typeof rec.text === "string" ? rec.text
        : typeof rec.content === "string" ? rec.content
          : typeof rec.title === "string" ? rec.title
            : "";
    const title = boundText(rawTitle.replace(/\s+/g, " ").trim(), MAX_STEP_TITLE_BYTES);
    if (!title) continue;
    const status = normalizeExecutionPlanStatus(rec.status, rec.completed);
    const rawNote = typeof rec.note === "string" ? rec.note
      : typeof rec.summary === "string" ? rec.summary
        : typeof rec.outcome === "string" ? rec.outcome
          : "";
    const note = rawNote.trim()
      ? boundText(rawNote.replace(/\s+/g, " ").trim(), MAX_STEP_NOTE_BYTES)
      : undefined;
    const execution = normalizeExecutionPlanStepExecution(rec.execution);
    const taskKind = normalizeSubagentTaskKind(rec.taskKind);
    const tier = execution === "main" ? undefined : normalizeSubagentTier(rec.tier);
    out.push({
      title,
      status,
      ...(note ? { note } : {}),
      ...(execution ? { execution } : {}),
      ...(taskKind ? { taskKind } : {}),
      ...(tier ? { tier } : {}),
    });
  }
  return out;
}

function unwrapStructuredRecord(record?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!record) return undefined;
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      const partRec = asRecord(part);
      if (partRec?.type === "text" && typeof partRec.text === "string") {
        const nested = asRecord(tryParseJson(partRec.text));
        if (nested) return nested;
      }
    }
  }
  return record;
}

function readTrimmedString(record: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!record) return "";
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

export function extractExecutionPlanFromTool(
  name: string,
  input?: string,
  output?: string,
): ParsedExecutionPlanPayload | null {
  if (!isExecutionPlanToolName(name)) return null;
  const parsedOutput = asRecord(tryParseJson(output));
  const parsedInput = asRecord(tryParseJson(input));
  const unwrappedOutput = unwrapStructuredRecord(parsedOutput);
  const rawList = extractRawPlanArray(parsedOutput) ?? extractRawPlanArray(parsedInput);
  if (!rawList) return null;
  const items = parseExecutionPlanItems(rawList);
  if (items.length === 0) return null;
  const rawTitle = readTrimmedString(parsedInput, ["title", "planTitle"])
    || readTrimmedString(unwrappedOutput, ["title", "planTitle"]);
  const title = rawTitle
    ? boundText(rawTitle.replace(/\s+/g, " ").trim(), MAX_PLAN_TITLE_BYTES)
    : undefined;
  const rawExplanation = readTrimmedString(parsedInput, ["explanation"])
    || readTrimmedString(unwrappedOutput, ["explanation"]);
  const explanation = rawExplanation
    ? boundText(rawExplanation.replace(/\s+/g, " ").trim(), MAX_EXPLANATION_BYTES)
    : undefined;
  return {
    items,
    ...(title ? { title } : {}),
    ...(explanation ? { explanation } : {}),
  };
}

export function isExecutionPlanSemanticallyEqual(
  a: MatterExecutionPlan | undefined,
  b: MatterExecutionPlan | undefined,
): boolean {
  if (!a || !b) return false;
  if ((a.title ?? "") !== (b.title ?? "")) return false;
  if ((a.explanation ?? "") !== (b.explanation ?? "")) return false;
  if ((a.chainStartTaskId ?? "") !== (b.chainStartTaskId ?? "")) return false;
  if ((a.updatedByTaskId ?? "") !== (b.updatedByTaskId ?? "")) return false;
  const prevTaskIds = new Set(a.taskIds ?? []);
  for (const tid of b.taskIds ?? []) {
    if (!prevTaskIds.has(tid)) return false;
  }
  if (a.steps.length !== b.steps.length) return false;
  for (let i = 0; i < a.steps.length; i += 1) {
    const sa = a.steps[i]!;
    const sb = b.steps[i]!;
    if (
      sa.title !== sb.title
      || sa.status !== sb.status
      || (sa.note ?? "") !== (sb.note ?? "")
      || (sa.execution ?? "") !== (sb.execution ?? "")
      || (sa.taskKind ?? "") !== (sb.taskKind ?? "")
      || (sa.tier ?? "") !== (sb.tier ?? "")
    ) {
      return false;
    }
  }
  return true;
}

export function mergeMatterExecutionPlan(
  prev: MatterExecutionPlan | undefined,
  update: ParsedExecutionPlanPayload,
  ctx: {
    taskId?: string;
    agentId?: string;
    chainStartTaskId?: string;
    now?: number;
  },
): MatterExecutionPlan {
  const now = ctx.now ?? Date.now();
  const sameChain = Boolean(
    prev
    && (!ctx.chainStartTaskId
      || !prev.chainStartTaskId
      || prev.chainStartTaskId === ctx.chainStartTaskId
      || (ctx.taskId && prev.taskIds?.includes(ctx.taskId))),
  );
  const prevSteps = sameChain && prev ? prev.steps : [];
  const prevByKey = new Map<string, ExecutionPlanStep>();
  for (const step of prevSteps) {
    prevByKey.set(normalizeStepKey(step.title), step);
  }

  const usedIds = new Set<string>();
  const nextSteps: ExecutionPlanStep[] = update.items.map((item, idx) => {
    const key = normalizeStepKey(item.title);
    const matched = prevByKey.get(key)
      ?? (sameChain && prevSteps.length === update.items.length ? prevSteps[idx] : undefined);
    let id = matched?.id ?? makeStepId(item.title, idx);
    if (usedIds.has(id)) {
      id = `${id}_${idx + 1}`;
    }
    usedIds.add(id);

    const prevStatus = matched?.status;
    let startedAt = matched?.startedAt;
    let finishedAt = matched?.finishedAt;
    if (item.status === "in_progress" || item.status === "blocked") {
      startedAt ??= now;
      finishedAt = undefined;
    } else if (item.status === "completed" || item.status === "skipped") {
      startedAt ??= now;
      finishedAt = prevStatus === item.status && matched?.finishedAt ? matched.finishedAt : now;
    } else {
      // pending
      finishedAt = undefined;
    }

    const statusChanged = prevStatus !== item.status;
    const taskId = (statusChanged && item.status !== "pending" && ctx.taskId)
      ? ctx.taskId
      : (matched?.taskId ?? (item.status !== "pending" ? ctx.taskId : undefined));
    const note = item.note ?? matched?.note;
    const execution = item.execution ?? matched?.execution;
    const taskKind = item.taskKind ?? matched?.taskKind;
    const tier = execution === "main"
      ? undefined
      : (item.tier ?? (item.execution === undefined || execution === matched?.execution ? matched?.tier : undefined));

    return {
      id,
      title: item.title,
      status: item.status,
      ...(note ? { note } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      ...(taskId ? { taskId } : {}),
      ...(execution ? { execution } : {}),
      ...(taskKind ? { taskKind } : {}),
      ...(tier ? { tier } : {}),
    };
  });

  const taskIds = new Set<string>(sameChain && prev?.taskIds ? prev.taskIds : []);
  if (ctx.chainStartTaskId) taskIds.add(ctx.chainStartTaskId);
  if (ctx.taskId) taskIds.add(ctx.taskId);

  const title = update.title ?? (sameChain ? prev?.title : undefined);
  const explanation = update.explanation ?? (sameChain ? prev?.explanation : undefined);

  return {
    revision: (prev?.revision ?? 0) + 1,
    ...(title ? { title } : {}),
    ...(explanation ? { explanation } : {}),
    steps: nextSteps,
    ...(ctx.taskId ? { updatedByTaskId: ctx.taskId } : prev?.updatedByTaskId && sameChain ? { updatedByTaskId: prev.updatedByTaskId } : {}),
    ...(ctx.agentId ? { updatedByAgentId: ctx.agentId } : prev?.updatedByAgentId && sameChain ? { updatedByAgentId: prev.updatedByAgentId } : {}),
    ...(ctx.chainStartTaskId
      ? { chainStartTaskId: ctx.chainStartTaskId }
      : sameChain && prev?.chainStartTaskId
        ? { chainStartTaskId: prev.chainStartTaskId }
        : ctx.taskId
          ? { chainStartTaskId: ctx.taskId }
          : {}),
    ...(taskIds.size > 0 ? { taskIds: [...taskIds].slice(-32) } : {}),
    updatedAt: now,
  };
}

export function summarizeExecutionPlanProgress(plan?: MatterExecutionPlan | null): ExecutionPlanProgressSummary {
  const steps = plan?.steps ?? [];
  let completed = 0;
  let inProgress = 0;
  let blocked = 0;
  let pending = 0;
  let skipped = 0;
  let activeStep: ExecutionPlanStep | undefined;
  let nextPendingStep: ExecutionPlanStep | undefined;

  for (const step of steps) {
    if (step.status === "completed") completed += 1;
    else if (step.status === "in_progress") {
      inProgress += 1;
      activeStep ??= step;
    } else if (step.status === "blocked") {
      blocked += 1;
      activeStep ??= step;
    } else if (step.status === "skipped") {
      skipped += 1;
    } else {
      pending += 1;
      nextPendingStep ??= step;
    }
  }

  return {
    total: steps.length,
    completed,
    inProgress,
    blocked,
    pending,
    skipped,
    ...(activeStep ? { activeStep } : {}),
    ...(nextPendingStep ? { nextPendingStep } : {}),
  };
}

export function resolveActivePlanStepRouting(plan?: MatterExecutionPlan | null): ActivePlanStepRouting | undefined {
  const steps = plan?.steps ?? [];
  const inProgressSteps = steps.filter((step) => step.status === "in_progress");
  // Stay consistent with resolvePlanStepForSubagent: never guess a single routing hint when multiple steps run concurrently.
  if (inProgressSteps.length !== 1) return undefined;
  const active = inProgressSteps[0]!;
  if (active.execution !== "subagent") return undefined;
  const taskKind: SubagentTaskKind = active.taskKind ?? "general";
  const tier: SubagentModelTier = active.tier ?? defaultTierForTaskKind(taskKind);
  const readOnly = taskKind !== "code_edit";
  return {
    stepId: active.id,
    stepTitle: active.title,
    taskKind,
    tier,
    readOnly,
    hint: "该步骤计划由隔离上下文子代理执行；若现场复杂度变化，可直接覆写 tier 或留在主会话完成。",
  };
}

export function buildPlanStepAttributionKey(
  plan: MatterExecutionPlan | undefined | null,
  stepId: string | undefined,
): string | undefined {
  const cleanId = stepId?.trim();
  if (!cleanId) return undefined;
  const chainPrefix = plan?.chainStartTaskId?.trim();
  return chainPrefix ? `${chainPrefix}:${cleanId}` : cleanId;
}

export function resolvePlanStepForSubagent(
  plan: MatterExecutionPlan | undefined | null,
  requestedPlanStepId?: string,
): ResolvedPlanStepForSubagent | undefined {
  const steps = plan?.steps ?? [];
  if (steps.length === 0) return undefined;
  const cleanId = requestedPlanStepId?.trim();
  let matched: ExecutionPlanStep | undefined;
  let explicit = false;
  if (cleanId) {
    matched = steps.find((step) => step.id === cleanId);
    explicit = true;
  } else {
    const inProgress = steps.filter((step) => step.status === "in_progress");
    if (inProgress.length === 1) {
      matched = inProgress[0];
    }
  }
  if (!matched) return undefined;
  if (matched.execution !== "subagent") {
    return { step: matched, explicit };
  }
  const suggestedTaskKind: SubagentTaskKind = matched.taskKind ?? "general";
  const suggestedTier: SubagentModelTier = matched.tier ?? defaultTierForTaskKind(suggestedTaskKind);
  return {
    step: matched,
    explicit,
    suggestedTaskKind,
    suggestedTier,
  };
}

const STATUS_LABEL_ZH: Record<ExecutionPlanStepStatus, string> = {
  completed: "已完成",
  in_progress: "进行中",
  blocked: "受阻",
  pending: "待执行",
  skipped: "已跳过",
};

/**
 * Compact checkpoint injected on autonomous wakeups / continuation turns for the active turn chain.
 * Even when all currently listed steps are marked completed, keep injecting the plan while the chain
 * is still waking up so the agent can append/adjust remaining steps instead of leaving a stale "all done"
 * checklist on screen while continuing to work.
 */
export function formatExecutionPlanPromptBlock(plan?: MatterExecutionPlan | null): string | undefined {
  if (!plan || plan.steps.length === 0) return undefined;
  const stats = summarizeExecutionPlanProgress(plan);
  const allStepsClosed = stats.inProgress === 0 && stats.pending === 0 && stats.blocked === 0;

  const titlePart = plan.title?.trim() ? `「${plan.title.trim()}」` : "";
  const header = allStepsClosed
    ? `【当前推进链计划${titlePart}（已有 ${stats.total} 步已全部标记完成，但本轮尚未最终交付）】`
    : `【当前推进链计划${titlePart}（共 ${stats.total} 步，已完成 ${stats.completed} 步）】`;
  const lines: string[] = [header];
  for (const step of plan.steps.slice(0, 14)) {
    const suffix = step.note ? `（${step.note}）` : "";
    const routingTag = step.execution === "subagent"
      ? (() => {
          const tk = step.taskKind ?? "general";
          const tr = step.tier ?? defaultTierForTaskKind(tk);
          return ` [subagent · ${tk}/${tr}]`;
        })()
      : "";
    lines.push(`- [${STATUS_LABEL_ZH[step.status]}] ${step.title}${routingTag}${suffix}`);
  }
  if (plan.steps.length > 14) {
    lines.push(`- …其余 ${plan.steps.length - 14} 步略`);
  }
  if (allStepsClosed) {
    lines.push("当前计划已有步骤已全部标记完成，但本轮推进仍在继续；若接下来还有新增或后续工作（如核验回调/评审结果、修复问题、重新构建或收尾交付），请先调用步骤进度工具（matter_plan_update / update_plan / TodoWrite）追加或调整计划步骤，让用户实时看到剩余进度。");
  } else {
    lines.push("这是当前任务从接单到最终交付的实时计划；推进、进入等待或发现新事项需要调整路径时，请用步骤进度工具（matter_plan_update / update_plan / TodoWrite）同步更新或增改步骤，避免重复已完成步骤。");
  }
  return lines.join("\n");
}
