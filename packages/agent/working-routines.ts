import { matchesRoutine, type TurnRequest } from "./turn-context.ts";
import { createHash } from "node:crypto";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  boundText,
  type MatterExecutionTrack,
  type MatterExecutionTrackStep,
  type MatterExecutionTrackStepStatus,
  type WorkingRoutine,
  type WorkingRoutineIntentKind,
  type WorkingRoutineRiskTier,
  type WorkingRoutineSource,
  type WorkingRoutineStatus,
  type WorkingRoutineStep,
  type WorkingRoutineStepAutonomy,
  type WorkingRoutineStepExecutionHint,
  type WorkingRoutineStepExecutionMode,
} from "./protocol.ts";

export const MAX_ROUTINES_PER_SCOPE = 12;
export const MAX_STEPS_PER_ROUTINE = 16;
export const MAX_PROJECT_FACTS = 16;
export const MIN_EXTERNAL_COLLAB_AUTO_CONFIRMATIONS = 3;
export const MIN_REVERSIBLE_AUTO_CONFIRMATIONS = 2;

const VALID_INTENT_KINDS = new Set<WorkingRoutineIntentKind>([
  "bugfix",
  "feature_dev",
  "delivery",
  "ops",
  "qa_only",
  "other",
]);

const VALID_AUTONOMY = new Set<WorkingRoutineStepAutonomy>([
  "auto",
  "human_checkpoint",
  "async_wait",
]);

const VALID_RISK_TIERS = new Set<WorkingRoutineRiskTier>([
  "reversible",
  "external_collab",
  "irreversible_prod",
]);

const VALID_SOURCES = new Set<WorkingRoutineSource>([
  "observed",
  "user_stated",
  "hybrid",
]);

const VALID_STATUSES = new Set<WorkingRoutineStatus>([
  "learning",
  "active",
  "paused",
]);

const VALID_EXEC_MODES = new Set<WorkingRoutineStepExecutionMode>([
  "owner_continue",
  "fresh_verify",
  "peer_handoff",
]);

const VALID_TRACK_STATUSES = new Set<MatterExecutionTrackStepStatus>([
  "pending",
  "active",
  "waiting_external",
  "waiting_human",
  "done",
  "skipped",
]);

const IRREVERSIBLE_PROD_RE =
  /(?:正式(?:上线|发布|部署)|生产(?:环境)?(?:发布|部署|变更|写入|删)|上线发布|production\s+(?:deploy|release|rollout|push)|prod\s+(?:deploy|release)|删库|删除生产|资金|付款|支付|对外群发全员|force\s+push|reset\s+--hard)/i;

const EXTERNAL_COLLAB_RE =
  /(?:合[并入].{0,8}(?:主分支|主干|发布分支|main|master|pre|release)|提.{0,6}(?:审批单|工单|PR|MR|合并请求)|发布群|群里|@\s*[^\s,，。]+|找.{1,8}审批|发(?:外部)?(?:消息|通知|邮件|飞书|钉钉|企微)|create\s+(?:pr|mr|pull request|merge request)|merge\s+(?:to|into)\s+(?:main|master|pre|release)|notify\s+group)/i;

function clip(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  return boundText(raw.replace(/\s+/g, " ").trim(), maxChars);
}

export function sanitizeWorkingRoutineId(raw: unknown, seed: string): string {
  if (typeof raw === "string") {
    const clean = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_:-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64);
    if (clean.length >= 3) {
      return clean.startsWith("rt-") || clean.startsWith("routine-") ? clean : `rt-${clean}`;
    }
  }
  const digest = createHash("sha256").update(seed.trim().toLowerCase() || "routine").digest("hex").slice(0, 12);
  return `rt-${digest}`;
}

function sanitizeStepId(raw: unknown, label: string, idx: number): string {
  if (typeof raw === "string") {
    const clean = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (clean.length >= 2) return clean;
  }
  const digest = createHash("sha256").update(`${idx}:${label.trim().toLowerCase()}`).digest("hex").slice(0, 8);
  return `step-${idx + 1}-${digest}`;
}

export function inferWorkingRoutineStepRiskTier(
  label: string,
  goal: string,
  declared?: unknown,
): WorkingRoutineRiskTier {
  const combined = `${label}\n${goal}`;
  // Never downgrade an obviously irreversible production step or external collaboration step.
  if (IRREVERSIBLE_PROD_RE.test(combined)) {
    return "irreversible_prod";
  }
  if (declared === "irreversible_prod") return "irreversible_prod";
  if (EXTERNAL_COLLAB_RE.test(combined)) {
    return "external_collab";
  }
  if (typeof declared === "string" && VALID_RISK_TIERS.has(declared as WorkingRoutineRiskTier)) {
    return declared as WorkingRoutineRiskTier;
  }
  return "reversible";
}

function normalizeExecutionHint(raw: unknown): WorkingRoutineStepExecutionHint | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = typeof obj.mode === "string" && VALID_EXEC_MODES.has(obj.mode as WorkingRoutineStepExecutionMode)
    ? (obj.mode as WorkingRoutineStepExecutionMode)
    : undefined;
  const requireIndependentVerify = obj.requireIndependentVerify === true ? true : undefined;
  const verifyCommandHint = clip(obj.verifyCommandHint, 220) || undefined;
  const wakeupHint = clip(obj.wakeupHint, 220) || undefined;
  if (!mode && !requireIndependentVerify && !verifyCommandHint && !wakeupHint) return undefined;
  if (
    (verifyCommandHint && CREDENTIAL_IN_MEMORY.test(verifyCommandHint))
    || (wakeupHint && CREDENTIAL_IN_MEMORY.test(wakeupHint))
  ) {
    return undefined;
  }
  return {
    ...(mode ? { mode } : {}),
    ...(requireIndependentVerify ? { requireIndependentVerify: true } : {}),
    ...(verifyCommandHint ? { verifyCommandHint } : {}),
    ...(wakeupHint ? { wakeupHint } : {}),
  };
}

export function normalizeWorkingRoutineStep(
  raw: unknown,
  idx: number,
  opts?: {
    source?: WorkingRoutineSource;
    previousStep?: WorkingRoutineStep;
    explicitUserAuthorized?: boolean;
  },
): WorkingRoutineStep | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const label = clip(obj.label, 80);
  const goal = clip(obj.goal, 260) || label;
  if (!label) return null;
  if (CREDENTIAL_IN_MEMORY.test(`${label}\n${goal}`)) return null;

  const condition = clip(obj.condition, 140) || undefined;
  if (condition && CREDENTIAL_IN_MEMORY.test(condition)) return null;

  const riskTier = inferWorkingRoutineStepRiskTier(label, goal, obj.riskTier);
  const requestedAutonomy: WorkingRoutineStepAutonomy =
    typeof obj.autonomy === "string" && VALID_AUTONOMY.has(obj.autonomy as WorkingRoutineStepAutonomy)
      ? (obj.autonomy as WorkingRoutineStepAutonomy)
      : (riskTier === "reversible" ? "auto" : "human_checkpoint");

  const prev = opts?.previousStep;
  // Never let a passive/observed LLM output forge `userPinned: true` to bypass risk-tier guardrails.
  const canSetUserPinned = Boolean(opts?.explicitUserAuthorized);
  const userPinned = canSetUserPinned
    ? (obj.userPinned === true ? true : (obj.userPinned === false ? false : prev?.userPinned))
    : prev?.userPinned;
  const explicitUserAuthorized = Boolean(
    opts?.explicitUserAuthorized
    || (prev?.userPinned === true && prev.autonomy === "auto"),
  );
  const autoConfirmedCount = Math.max(
    0,
    Math.min(
      99,
      typeof obj.autoConfirmedCount === "number" && Number.isFinite(obj.autoConfirmedCount)
        ? Math.floor(obj.autoConfirmedCount)
        : (prev?.autoConfirmedCount ?? 0),
    ),
  );
  const lastInterruptedAt = typeof obj.lastInterruptedAt === "number" && Number.isFinite(obj.lastInterruptedAt)
    ? Math.floor(obj.lastInterruptedAt)
    : prev?.lastInterruptedAt;

  // Enforce strict risk-tier autonomy guardrails:
  // - irreversible_prod: NEVER auto without explicit user pinning/authorization.
  // - external_collab: stays human_checkpoint on passive observation until confirmed >= 3x or explicitly user-authorized.
  // - reversible: may run auto once user-stated or confirmed >= 2x (or when not interrupted & default reversible).
  let autonomy: WorkingRoutineStepAutonomy = requestedAutonomy;
  if (autonomy === "auto") {
    if (riskTier === "irreversible_prod" && !explicitUserAuthorized) {
      autonomy = "human_checkpoint";
    } else if (
      riskTier === "external_collab"
      && !explicitUserAuthorized
      && autoConfirmedCount < MIN_EXTERNAL_COLLAB_AUTO_CONFIRMATIONS
    ) {
      autonomy = "human_checkpoint";
    } else if (
      riskTier === "reversible"
      && opts?.source === "observed"
      && !explicitUserAuthorized
      && lastInterruptedAt
      && autoConfirmedCount < MIN_REVERSIBLE_AUTO_CONFIRMATIONS
    ) {
      autonomy = "human_checkpoint";
    }
  }

  const executionHint = normalizeExecutionHint(obj.executionHint);

  return {
    id: sanitizeStepId(obj.id, label, idx),
    label,
    goal,
    ...(condition ? { condition } : {}),
    autonomy,
    riskTier,
    ...(executionHint ? { executionHint } : {}),
    autoConfirmedCount,
    ...(userPinned !== undefined ? { userPinned } : {}),
    ...(lastInterruptedAt !== undefined ? { lastInterruptedAt } : {}),
  };
}

export function normalizeProjectFacts(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_PROJECT_FACTS) break;
    const key = clip(k, 48);
    const val = clip(v, 180);
    if (!key || !val) continue;
    if (CREDENTIAL_IN_MEMORY.test(`${key}\n${val}`)) continue;
    out[key] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

export function normalizeWorkingRoutineInput(
  raw: Omit<Partial<WorkingRoutine>, "steps"> & {
    orgId: string;
    title: string;
    steps: readonly unknown[];
  },
  opts?: {
    existing?: WorkingRoutine;
    now?: number;
    explicitUserAuthorized?: boolean;
  },
): WorkingRoutine | null {
  const now = opts?.now ?? Date.now();
  const title = clip(raw.title, 100);
  if (!title || CREDENTIAL_IN_MEMORY.test(title)) return null;

  const triggerSummary = clip(raw.triggerSummary, 240) || title;
  if (CREDENTIAL_IN_MEMORY.test(triggerSummary)) return null;

  const source: WorkingRoutineSource =
    typeof raw.source === "string" && VALID_SOURCES.has(raw.source as WorkingRoutineSource)
      ? (raw.source as WorkingRoutineSource)
      : (opts?.existing?.source ?? "observed");

  const prevStepById = new Map((opts?.existing?.steps ?? []).map((s) => [s.id, s]));
  const prevStepByLabel = new Map((opts?.existing?.steps ?? []).map((s) => [s.label.toLowerCase(), s]));
  const steps: WorkingRoutineStep[] = [];
  const seenStepIds = new Set<string>();
  const rawSteps = Array.isArray(raw.steps) ? raw.steps.slice(0, MAX_STEPS_PER_ROUTINE) : [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const entry = rawSteps[i];
    const obj = entry && typeof entry === "object" && !Array.isArray(entry)
      ? (entry as unknown as Record<string, unknown>)
      : undefined;
    const prevStep = (typeof obj?.id === "string" ? prevStepById.get(obj.id) : undefined)
      ?? (typeof obj?.label === "string" ? prevStepByLabel.get(obj.label.trim().toLowerCase()) : undefined);
    const step = normalizeWorkingRoutineStep(entry, i, {
      source,
      previousStep: prevStep,
      explicitUserAuthorized: opts?.explicitUserAuthorized && (obj?.userPinned === true || source === "user_stated"),
    });
    if (!step || seenStepIds.has(step.id)) continue;
    seenStepIds.add(step.id);
    steps.push(step);
  }
  if (steps.length === 0) return null;

  const intentKinds: WorkingRoutineIntentKind[] = [];
  for (const kind of Array.isArray(raw.intentKinds) ? raw.intentKinds : []) {
    if (typeof kind === "string" && VALID_INTENT_KINDS.has(kind as WorkingRoutineIntentKind)) {
      if (kind !== "qa_only" && !intentKinds.includes(kind as WorkingRoutineIntentKind)) {
        intentKinds.push(kind as WorkingRoutineIntentKind);
      }
    }
  }
  if (intentKinds.length === 0) {
    intentKinds.push("bugfix", "feature_dev");
  }

  const evidenceMatterIds = [...new Set([
    ...(opts?.existing?.evidenceMatterIds ?? []),
    ...(Array.isArray(raw.evidenceMatterIds)
      ? raw.evidenceMatterIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim().slice(0, 80))
      : []),
  ])].slice(-24);

  const confidence = typeof raw.confidence === "number" && Number.isFinite(raw.confidence)
    ? Math.max(0.1, Math.min(1, Number(raw.confidence.toFixed(2))))
    : (source === "user_stated" ? 0.95 : (opts?.existing?.confidence ?? 0.65));

  const status: WorkingRoutineStatus =
    typeof raw.status === "string" && VALID_STATUSES.has(raw.status as WorkingRoutineStatus)
      ? (raw.status as WorkingRoutineStatus)
      : (source === "user_stated" || confidence >= 0.65 ? "active" : "learning");

  const projectId = typeof raw.projectId === "string" && raw.projectId.trim()
    ? raw.projectId.trim()
    : (raw.projectId === undefined ? opts?.existing?.projectId : undefined);

  const projectFacts = raw.projectFacts !== undefined
    ? normalizeProjectFacts({ ...(opts?.existing?.projectFacts ?? {}), ...(raw.projectFacts ?? {}) })
    : opts?.existing?.projectFacts;

  const id = sanitizeWorkingRoutineId(raw.id ?? opts?.existing?.id, `${raw.orgId}:${projectId ?? "org"}:${title}`);

  return {
    id,
    orgId: raw.orgId,
    ...(projectId ? { projectId } : {}),
    title,
    intentKinds,
    triggerSummary,
    ...(projectFacts ? { projectFacts } : {}),
    steps,
    source: opts?.existing
      ? (opts.existing.source !== source ? "hybrid" : source)
      : source,
    evidenceMatterIds,
    confidence,
    status,
    createdAt: opts?.existing?.createdAt ?? raw.createdAt ?? now,
    updatedAt: now,
    ...(raw.lastMatchedAt ?? opts?.existing?.lastMatchedAt
      ? { lastMatchedAt: raw.lastMatchedAt ?? opts?.existing?.lastMatchedAt }
      : {}),
  };
}

/**
 * Resolve applicable active WorkingRoutines for a Matter run in priority order:
 * 1) Current project-scoped active routines
 * 2) Organization-wide fallback active routines (not shadowed by project routines of same title)
 */
export function resolveActiveWorkingRoutinesForContext(params: {
  allOrgRoutines: readonly WorkingRoutine[];
  request?: TurnRequest;
  projectId?: string;
  limit?: number;
}): WorkingRoutine[] {
  const limit = Math.max(1, Math.min(6, params.limit ?? 3));
  const active = params.allOrgRoutines.filter((r) => r.status === "active" && r.steps.length > 0
    && (!params.request || matchesRoutine(r, params.request)));
  const projectScoped = params.projectId
    ? active
        .filter((r) => r.projectId === params.projectId)
        .sort((a, b) => b.confidence - a.confidence || b.updatedAt - a.updatedAt)
    : [];
  const orgWide = active
    .filter((r) => !r.projectId)
    .sort((a, b) => b.confidence - a.confidence || b.updatedAt - a.updatedAt);

  const merged: WorkingRoutine[] = [];
  const seenTitles = new Set<string>();
  for (const routine of [...projectScoped, ...orgWide]) {
    const key = routine.title.trim().toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    merged.push(routine);
    if (merged.length >= limit) break;
  }
  return merged;
}

function formatRunwayLine(routine: WorkingRoutine): string {
  const autoRunway: string[] = [];
  let firstCheckpoint: WorkingRoutineStep | undefined;
  for (const step of routine.steps) {
    if (step.autonomy === "auto") {
      autoRunway.push(step.condition ? `${step.label}（${step.condition}）` : step.label);
    } else {
      firstCheckpoint = step;
      break;
    }
  }
  const chain = routine.steps.map((s) => {
    const tag = s.autonomy === "auto"
      ? "直通"
      : s.autonomy === "async_wait"
        ? "异步等"
        : "停下确认";
    const cond = s.condition ? `·${s.condition}` : "";
    return `${s.label}[${tag}${cond}]`;
  }).join(" → ");

  const parts: string[] = [
    `- **${routine.title}**（适用：${routine.triggerSummary}）`,
    `  推进链：${chain}`,
  ];
  if (autoRunway.length > 0 && firstCheckpoint) {
    parts.push(`  默认跑道：授权直接连续完成「${autoRunway.join(" → ")}」，到达「${firstCheckpoint.label}」前禁止中途停下请示。`);
  } else if (autoRunway.length > 0) {
    parts.push(`  默认跑道：授权直接连续完成「${autoRunway.join(" → ")}」，中间可逆验证禁止停下请示。`);
  }
  if (routine.projectFacts && Object.keys(routine.projectFacts).length > 0) {
    const facts = Object.entries(routine.projectFacts)
      .slice(0, 8)
      .map(([k, v]) => `${k}=${v}`)
      .join("；");
    parts.push(`  项目参数：${facts}`);
  }
  return parts.join("\n");
}

/**
 * Compact, high-priority Runway Brief injected into Matter & Followup turns.
 * Intentionally immune to `focusedExternalCoding` memory/autonomy compression so
 * local coding sessions always know the user's continuous runway and checkpoints.
 */
export function buildWorkingRoutineRunwayBrief(params: {
  routines: readonly WorkingRoutine[];
  executionTrack?: MatterExecutionTrack;
  projectName?: string;
  isMatter?: boolean;
  isFollowup?: boolean;
  readOnly?: boolean;
  isExternalNonOwner?: boolean;
}): string | undefined {
  if (params.readOnly || params.isExternalNonOwner) return undefined;
  if (!params.isMatter && !params.isFollowup && !params.executionTrack) return undefined;

  const lines: string[] = ["【工作习惯与连续推进跑道（系统自动维护，对用户无感生效）】"];

  if (params.routines.length > 0) {
    lines.push(
      `已识别${params.projectName ? `项目「${params.projectName}」` : "当前工作区"}的既定办事习惯（仅当本次任务符合对应适用场景时生效；纯问答、只读查代码或用户明确指定局部范围时直接答复，切勿强套流程）：`,
    );
    for (const routine of params.routines.slice(0, 2)) {
      lines.push(formatRunwayLine(routine));
    }
  } else {
    lines.push(
      "通用高自主交付准则（仅适用于实际开发/修复/交付任务，纯问答或只读查询直接回答）：",
      "- 小问题/明确修复：从排查定位 → 修复 → 本地验证/测试一路连跑完成再汇报，禁止改完代码就停下来问「要不要跑测试」。",
      "- 明显较大的新需求：若需求范围与方案尚未经用户确认，先输出极简方案与验收清单请用户确认；用户确认方案后，一次性对照验收清单完整实现、跑通验证并自审补齐，避免交付半成品。",
      "- 对外发布/审批：外部等待优先用 `wakeup_watch_create` 自动续跑；首次涉及生产正式发布前先停下由用户一键确认，除非用户已明确授权自动发布。",
    );
  }

  if (params.executionTrack && params.executionTrack.steps.length > 0) {
    const trackSummary = params.executionTrack.steps
      .map((s) => {
        const icon = s.status === "done"
          ? "✓"
          : s.status === "active"
            ? "▶"
            : s.status === "waiting_human"
              ? "⏸"
              : s.status === "waiting_external"
                ? "⏳"
                : s.status === "skipped"
                  ? "⊘"
                  : "○";
        return `${icon}${s.label}`;
      })
      .join(" → ");
    lines.push(`当前任务已推进进度：${trackSummary}`);
    const nextCheckpoint = params.executionTrack.steps.find(
      (s) => s.status !== "done" && s.status !== "skipped" && s.autonomy === "human_checkpoint",
    );
    if (nextCheckpoint) {
      lines.push(`本波次目标检查点：直通推进至「${nextCheckpoint.label}」后再停下交还用户。`);
    }
  }

  lines.push(
    "（用户如在对话中明确说「以后…」「每次…」「别问…」「先问我…」等长期习惯要求，可正常响应；系统后台会自动沉淀更新，无需向用户解释内部规则或状态机术语。若用户主动询问你记了哪些办事习惯，可调用 `working_routine_inspect` 用大白话回答；若用户明确要求修改/删除某条习惯，可调用 `working_routine_update`。）",
  );

  return lines.join("\n");
}

export function createMatterExecutionTrack(params: {
  routine?: WorkingRoutine;
  intentKind: WorkingRoutineIntentKind;
  now?: number;
}): MatterExecutionTrack {
  const now = params.now ?? Date.now();
  const steps: MatterExecutionTrackStep[] = params.routine
    ? params.routine.steps.map((s, idx) => ({
        stepId: s.id,
        label: s.label,
        status: idx === 0 ? "active" : "pending",
        autonomy: s.autonomy,
        attempts: 0,
        updatedAt: now,
      }))
    : [];
  return {
    version: 1,
    ...(params.routine ? { routineId: params.routine.id, routineTitle: params.routine.title } : {}),
    intentKind: params.intentKind,
    ...(steps[0] ? { activeStepId: steps[0].stepId } : {}),
    steps,
    waveStartedAt: now,
    autoContinueCount: 0,
    updatedAt: now,
  };
}

export function resetExecutionTrackForNewUserWave(
  existing: MatterExecutionTrack | undefined,
  now = Date.now(),
): MatterExecutionTrack | undefined {
  if (!existing) return undefined;
  return {
    ...existing,
    version: (existing.version || 1) + 1,
    waveStartedAt: now,
    autoContinueCount: 0,
    stagnantCount: 0,
    lastReplyFingerprint: undefined,
    updatedAt: now,
  };
}

export function applyExecutionTrackStepUpdate(
  existing: MatterExecutionTrack | undefined,
  update: {
    routine?: WorkingRoutine;
    intentKind?: WorkingRoutineIntentKind;
    completedStepId?: string;
    activeStepId?: string;
    activeStepLabel?: string;
    activeStepStatus?: MatterExecutionTrackStepStatus;
    evidence?: string;
    incrementAutoContinue?: boolean;
    incrementActiveAttempts?: boolean;
    evaluatedTaskId?: string;
    replyFingerprint?: string;
    stagnant?: boolean;
    now?: number;
  },
): MatterExecutionTrack {
  const now = update.now ?? Date.now();
  const base: MatterExecutionTrack = existing
    ? {
        ...existing,
        steps: existing.steps.map((s) => ({ ...s })),
      }
    : createMatterExecutionTrack({
        routine: update.routine,
        intentKind: update.intentKind ?? "other",
        now,
      });

  if (update.routine && !base.routineId) {
    base.routineId = update.routine.id;
    base.routineTitle = update.routine.title;
    if (base.steps.length === 0) {
      base.steps = update.routine.steps.map((s) => ({
        stepId: s.id,
        label: s.label,
        status: "pending" as const,
        autonomy: s.autonomy,
        attempts: 0,
        updatedAt: now,
      }));
    }
  }
  if (update.intentKind && update.intentKind !== "other") {
    base.intentKind = update.intentKind;
  }

  if (update.completedStepId) {
    const idx = base.steps.findIndex((s) => s.stepId === update.completedStepId);
    if (idx >= 0) {
      base.steps[idx] = {
        ...base.steps[idx]!,
        status: "done",
        ...(update.evidence ? { evidence: clip(update.evidence, 180) } : {}),
        updatedAt: now,
      };
    }
  }

  if (update.activeStepId) {
    const idx = base.steps.findIndex((s) => s.stepId === update.activeStepId);
    if (idx >= 0) {
      const prev = base.steps[idx]!;
      base.steps[idx] = {
        ...prev,
        status: update.activeStepStatus ?? "active",
        attempts: update.incrementActiveAttempts ? prev.attempts + 1 : prev.attempts,
        ...(update.evidence && !update.completedStepId ? { evidence: clip(update.evidence, 180) } : {}),
        updatedAt: now,
      };
      base.activeStepId = prev.stepId;
    } else if (update.activeStepLabel) {
      base.steps.push({
        stepId: update.activeStepId,
        label: clip(update.activeStepLabel, 80),
        status: update.activeStepStatus ?? "active",
        autonomy: "auto",
        attempts: update.incrementActiveAttempts ? 1 : 0,
        ...(update.evidence ? { evidence: clip(update.evidence, 180) } : {}),
        updatedAt: now,
      });
      base.activeStepId = update.activeStepId;
    }
  } else if (update.activeStepLabel) {
    const norm = update.activeStepLabel.trim().toLowerCase();
    const existingIdx = base.steps.findIndex((s) => s.label.trim().toLowerCase() === norm);
    if (existingIdx >= 0) {
      const prev = base.steps[existingIdx]!;
      base.steps[existingIdx] = {
        ...prev,
        status: update.activeStepStatus ?? "active",
        attempts: update.incrementActiveAttempts ? prev.attempts + 1 : prev.attempts,
        updatedAt: now,
      };
      base.activeStepId = prev.stepId;
    } else {
      const stepId = sanitizeStepId(undefined, update.activeStepLabel, base.steps.length);
      base.steps.push({
        stepId,
        label: clip(update.activeStepLabel, 80),
        status: update.activeStepStatus ?? "active",
        autonomy: "auto",
        attempts: update.incrementActiveAttempts ? 1 : 0,
        updatedAt: now,
      });
      base.activeStepId = stepId;
    }
  }

  if (update.incrementAutoContinue) {
    base.autoContinueCount = (base.autoContinueCount || 0) + 1;
  }
  if (update.evaluatedTaskId) {
    base.lastEvaluatedTaskId = update.evaluatedTaskId;
  }
  if (update.replyFingerprint !== undefined) {
    base.lastReplyFingerprint = update.replyFingerprint;
  }
  if (update.stagnant === true) {
    base.stagnantCount = (base.stagnantCount || 0) + 1;
  } else if (update.stagnant === false) {
    base.stagnantCount = 0;
  }

  base.version = (base.version || 1) + 1;
  base.updatedAt = now;
  return base;
}

/**
 * Render routines in plain, jargon-free language for on-demand user inspection.
 */
export function formatWorkingRoutinesPlainLanguage(
  routines: readonly WorkingRoutine[],
  projectNameById?: ReadonlyMap<string, string>,
): string {
  if (routines.length === 0) {
    return "目前还没有记住专门的项目办事习惯，当前按通用方式直接推进并在关键节点向你汇报。你随时可以在任务里顺口交代（例如「以后改完直接测完发预发再叫我」），我就会记住并自动照做。";
  }
  return routines.map((r, idx) => {
    const scope = r.projectId
      ? `项目「${projectNameById?.get(r.projectId) ?? r.projectId}」`
      : "通用";
    const statusNote = r.status === "paused" ? "（已暂停）" : r.status === "learning" ? "（观察学习中）" : "";
    const stepText = r.steps.map((s) => {
      const how = s.autonomy === "auto"
        ? "自动继续"
        : s.autonomy === "async_wait"
          ? "自动等结果"
          : "停下等你确认";
      return `${s.label}（${how}${s.condition ? `，${s.condition}` : ""}）`;
    }).join(" → ");
    const facts = r.projectFacts && Object.keys(r.projectFacts).length > 0
      ? `\n   - 已记住的项目细节：${Object.entries(r.projectFacts).map(([k, v]) => `${k}：${v}`).join("；")}`
      : "";
    return `${idx + 1}. **${r.title}** [${scope}]${statusNote}\n   - 适用：${r.triggerSummary}\n   - 习惯节奏：${stepText}${facts}`;
  }).join("\n\n");
}
