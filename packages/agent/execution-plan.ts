import { createHash } from "node:crypto";
import {
  boundText,
  type ExecutionPlanStep,
  type ExecutionPlanStepStatus,
  type MatterExecutionPlan,
} from "./protocol.ts";

const MAX_PLAN_STEPS = 24;
const MAX_PLAN_TITLE_BYTES = 120;
const MAX_STEP_TITLE_BYTES = 180;
const MAX_STEP_NOTE_BYTES = 200;
const MAX_EXPLANATION_BYTES = 280;

export interface ParsedExecutionPlanItem {
  title: string;
  status: ExecutionPlanStepStatus;
  note?: string;
}

export interface ParsedExecutionPlanPayload {
  items: ParsedExecutionPlanItem[];
  title?: string;
  explanation?: string;
  linkedDocId?: string;
  linkedDocKey?: string;
  linkedDocTitle?: string;
  linkedDocRevision?: number;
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
    out.push({ title, status, ...(note ? { note } : {}) });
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
  const linkedDocObj = asRecord(unwrappedOutput?.linkedDoc) ?? asRecord(parsedInput?.linkedDoc);
  const linkedDocId = readTrimmedString(unwrappedOutput, ["linkedDocId"])
    || readTrimmedString(linkedDocObj, ["id", "documentId"])
    || readTrimmedString(parsedInput, ["linkedDocId"])
    || undefined;
  const linkedDocKey = readTrimmedString(unwrappedOutput, ["linkedDocKey"])
    || readTrimmedString(linkedDocObj, ["docKey", "key"])
    || readTrimmedString(parsedInput, ["linkedDocKey"])
    || undefined;
  const linkedDocTitle = readTrimmedString(unwrappedOutput, ["linkedDocTitle"])
    || readTrimmedString(linkedDocObj, ["title"])
    || readTrimmedString(parsedInput, ["linkedDocTitle"])
    || undefined;
  const rawRev = unwrappedOutput?.linkedDocRevision ?? linkedDocObj?.revision ?? linkedDocObj?.currentRevision;
  const linkedDocRevision = typeof rawRev === "number" && Number.isFinite(rawRev) && rawRev > 0
    ? Math.floor(rawRev)
    : undefined;
  return {
    items,
    ...(title ? { title } : {}),
    ...(explanation ? { explanation } : {}),
    ...(linkedDocId ? { linkedDocId } : {}),
    ...(linkedDocKey ? { linkedDocKey } : {}),
    ...(linkedDocTitle ? { linkedDocTitle } : {}),
    ...(linkedDocRevision ? { linkedDocRevision } : {}),
  };
}

export function isExecutionPlanSemanticallyEqual(
  a: MatterExecutionPlan | undefined,
  b: MatterExecutionPlan | undefined,
): boolean {
  if (!a || !b) return false;
  if ((a.title ?? "") !== (b.title ?? "")) return false;
  if ((a.explanation ?? "") !== (b.explanation ?? "")) return false;
  if ((a.linkedDocId ?? "") !== (b.linkedDocId ?? "")) return false;
  if ((a.linkedDocKey ?? "") !== (b.linkedDocKey ?? "")) return false;
  if ((a.linkedDocTitle ?? "") !== (b.linkedDocTitle ?? "")) return false;
  if ((a.linkedDocRevision ?? 0) !== (b.linkedDocRevision ?? 0)) return false;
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
    if (sa.title !== sb.title || sa.status !== sb.status || (sa.note ?? "") !== (sb.note ?? "")) {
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
    linkedDoc?: {
      id: string;
      docKey: string;
      title: string;
      revision?: number;
    };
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

    return {
      id,
      title: item.title,
      status: item.status,
      ...(note ? { note } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      ...(taskId ? { taskId } : {}),
    };
  });

  const taskIds = new Set<string>(sameChain && prev?.taskIds ? prev.taskIds : []);
  if (ctx.chainStartTaskId) taskIds.add(ctx.chainStartTaskId);
  if (ctx.taskId) taskIds.add(ctx.taskId);

  const title = update.title ?? (sameChain ? prev?.title : undefined);
  const explanation = update.explanation ?? (sameChain ? prev?.explanation : undefined);
  // Treat proposal-doc linkage as an atomic unit validated by the caller/store:
  // never mix a partial raw linkedDocId/linkedDocKey with stale metadata from a previous doc.
  const resolvedLink = ctx.linkedDoc
    ? {
        id: ctx.linkedDoc.id,
        docKey: ctx.linkedDoc.docKey,
        title: ctx.linkedDoc.title,
        revision: ctx.linkedDoc.revision,
      }
    : (sameChain && prev?.linkedDocId
        ? {
            id: prev.linkedDocId,
            docKey: prev.linkedDocKey,
            title: prev.linkedDocTitle,
            revision: prev.linkedDocRevision,
          }
        : undefined);
  const linkedDocId = resolvedLink?.id;
  const linkedDocKey = resolvedLink?.docKey;
  const linkedDocTitle = resolvedLink?.title;
  const linkedDocRevision = resolvedLink?.revision;

  return {
    revision: (prev?.revision ?? 0) + 1,
    ...(title ? { title } : {}),
    ...(explanation ? { explanation } : {}),
    ...(linkedDocId ? { linkedDocId } : {}),
    ...(linkedDocKey ? { linkedDocKey } : {}),
    ...(linkedDocTitle ? { linkedDocTitle } : {}),
    ...(linkedDocRevision ? { linkedDocRevision } : {}),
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

const STATUS_LABEL_ZH: Record<ExecutionPlanStepStatus, string> = {
  completed: "已完成",
  in_progress: "进行中",
  blocked: "受阻",
  pending: "待执行",
  skipped: "已跳过",
};

/**
 * Compact checkpoint injected on autonomous wakeups / continuation turns ONLY while
 * unfinished steps remain, preventing context loss across long multi-round runs at
 * minimal token overhead (~80-160 tokens).
 */
export function formatExecutionPlanPromptBlock(plan?: MatterExecutionPlan | null): string | undefined {
  if (!plan || plan.steps.length === 0) return undefined;
  const stats = summarizeExecutionPlanProgress(plan);
  if (stats.inProgress === 0 && stats.pending === 0 && stats.blocked === 0) {
    return undefined;
  }

  const header = plan.title?.trim()
    ? `【当前执行计划「${plan.title.trim()}」（共 ${stats.total} 步，已完成 ${stats.completed} 步）】`
    : `【当前执行进度（共 ${stats.total} 步，已完成 ${stats.completed} 步）】`;
  const lines: string[] = [header];
  if (plan.linkedDocKey || plan.linkedDocTitle) {
    const label = plan.linkedDocTitle ? `「${plan.linkedDocTitle}」` : "";
    const keyPart = plan.linkedDocKey ? `（docKey: ${plan.linkedDocKey}）` : "";
    lines.push(`关联方案文档：${label}${keyPart}，需核对细节时可调用 matter_doc_read 读取。`);
  }
  for (const step of plan.steps.slice(0, 14)) {
    const suffix = step.note ? `（${step.note}）` : "";
    lines.push(`- [${STATUS_LABEL_ZH[step.status]}] ${step.title}${suffix}`);
  }
  if (plan.steps.length > 14) {
    lines.push(`- …其余 ${plan.steps.length - 14} 步略`);
  }
  lines.push("推进、切换阶段或响应用户调整步骤时，请先用计划工具（matter_plan_update / update_plan / TodoWrite）同步更新状态，避免重复已完成步骤。");
  return lines.join("\n");
}
