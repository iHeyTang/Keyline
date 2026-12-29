import { extractBalancedJsonObject } from "./approval-explainer.ts";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  boundText,
  type WorkingRoutine,
  type WorkingRoutineIntentKind,
  type WorkingRoutineRiskTier,
  type WorkingRoutineSource,
  type WorkingRoutineStatus,
  type WorkingRoutineStep,
} from "./protocol.ts";
import { stripAgentDirectives } from "./text-sanitize.ts";
import { normalizeWorkingRoutineInput } from "./working-routines.ts";

export interface WorkingRoutineTrajectoryTurn {
  role: "user" | "assistant" | "system";
  at: number;
  text: string;
  toolsSummary?: string;
}

export interface WorkingRoutineTrajectoryEvidence {
  matterId: string;
  matterTitle: string;
  projectId?: string;
  projectName?: string;
  closed?: boolean;
  turns: WorkingRoutineTrajectoryTurn[];
  approvalEvents?: Array<{
    status: "approved" | "rejected";
    title: string;
    note?: string;
    commandPreview?: string;
  }>;
}

export interface WorkingRoutineExplicitDirectiveEvidence {
  matterId?: string;
  projectId?: string;
  projectName?: string;
  userText: string;
  previousAssistantText?: string;
  at: number;
}

export interface WorkingRoutineCuratorContext {
  orgId: string;
  projectId?: string;
  projectName?: string;
  existingRoutines: readonly WorkingRoutine[];
  explicitDirective?: WorkingRoutineExplicitDirectiveEvidence;
  trajectories: readonly WorkingRoutineTrajectoryEvidence[];
}

export type WorkingRoutineCuratorOperation =
  | {
      op: "upsert";
      id?: string;
      scope?: "project" | "org";
      title: string;
      intentKinds?: WorkingRoutineIntentKind[];
      triggerSummary?: string;
      projectFacts?: Record<string, string>;
      steps: unknown[];
      source?: WorkingRoutineSource;
      status?: WorkingRoutineStatus;
      confidence?: number;
      evidenceMatterIds?: string[];
      explicitUserAuthorized?: boolean;
    }
  | {
      op: "tighten_step";
      routineId: string;
      stepId?: string;
      stepLabel?: string;
      reason?: string;
    }
  | {
      op: "pause" | "delete";
      routineId: string;
      reason?: string;
    };

export interface ParsedWorkingRoutineCurationPlan {
  skip: boolean;
  reason?: string;
  operations: WorkingRoutineCuratorOperation[];
}

export type WorkingRoutineCuratorCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

const EXPLICIT_ROUTINE_HABIT_RE =
  /(?:(?:以后|往后|今后|下次|每次|默认|平时|日常|习惯|惯例|流程|套路).{0,24}(?:直接|不用问|别问|不要问|先问|先确认|发预发|测试|审校|review|合[并入]|发布|提单|审批|找|跑脚本)|(?:不要|别)(?:老|总|再)?问我(?:要不要|是否)|不用(?:再)?问我(?:了)?|改完(?:代码)?直接|测完(?:直接)?发预发|审批通过后直接|发布前(?:必须|一定|先)问我|(?:主分支|发布分支)是|(?:from now on|next time|by default|always|don'?t ask me|stop asking me|ask me first before).{0,40}(?:test|staging|pre|review|merge|deploy|release|approve|run))/i;

const EXPLICIT_TIGHTEN_RE =
  /(?:(?:以后|下次|每次).{0,16}(?:先问我|必须确认|先停下|别自己|不要自动|不要直接)|(?:别|不要)(?:擅自|自己|自动)(?:发|合|推|改|删|部署|发布)|ask me first|don'?t auto|stop auto)/i;

export function detectExplicitRoutineDirective(text: string | undefined): {
  matched: boolean;
  isTighten: boolean;
} {
  const clean = (text ?? "").trim();
  if (!clean || clean.length < 4 || clean.length > 4_000) {
    return { matched: false, isTighten: false };
  }
  const isTighten = EXPLICIT_TIGHTEN_RE.test(clean);
  const matched = isTighten || EXPLICIT_ROUTINE_HABIT_RE.test(clean);
  return { matched, isTighten };
}

const WORKING_ROUTINE_CURATOR_SYSTEM_PROMPT = `你是 Keyline 后台静默运行的「工作习惯整理器（Working Routine Curator）」。
你的职责是：从用户在日常任务中的**口头交代/纠偏**，或者**多轮任务的真实推进轨迹**中，无感沉淀出结构化的「项目办事习惯（WorkingRoutine）」，让伙伴下次自动顺滑地跑完可逆步骤，只在真正需要用户验收或拍板的节点停下。

## 严格边界
1. **只在存在稳定、可复用工作节奏时才产出更新**；一次性任务细节、临时内容、纯问答、密钥/令牌/密码一律跳过（\`skip: true\`）。
2. **情境防串味**：\`intentKinds\` 仅从 \`bugfix / feature_dev / delivery / ops / other\` 中选择，绝不要套用到纯问答（不要包含 \`qa_only\`），\`triggerSummary\` 写清适用条件。
3. **项目差异放 \`projectFacts\` 和条件步骤 \`condition\`**：例如分支名（如 \`mainBranch: "pre"\`）、发布脚本、审批人或审批群等稳定参数，属于特定项目时设 \`scope: "project"\`；跨项目通用流程才设 \`scope: "org"\`。
4. **风险分层与自主权规则（务必遵守）**：
   - \`riskTier: "reversible"\`（排查、写方案、开发修复、本地单测/E2E、代码审校与复核、部署预发、预发 E2E）：
     - 若用户口头说“直接跑/不用问/测完发预发再找我” → \`autonomy: "auto"\` + \`userPinned: true\`；
     - 若从多次轨迹观察到用户总是顺着往下推 → 可设为 \`autonomy: "auto"\`。
   - \`riskTier: "external_collab"\`（合入主分支、跑发布分支脚本、提审批单、在外部群 @ 审批人）：
     - 从轨迹被动观察时默认 \`autonomy: "human_checkpoint"\`；
     - 仅当用户**明确口头授权**（如“以后这步也直接走”）才设 \`autonomy: "auto"\` + \`userPinned: true\` + \`explicitUserAuthorized: true\`；
     - 涉及等待外部审批通过/群回复的步骤，设 \`autonomy: "async_wait"\` 并在 \`executionHint.wakeupHint\` 写清监听方式。
   - \`riskTier: "irreversible_prod"\`（正式线上发布/部署、不可逆变更）：
     - 默认永远是 \`autonomy: "human_checkpoint"\`；只有用户**明确口头要求自动执行**（如“以后审批通过直接发上线”）才允许 \`autonomy: "auto"\` + \`userPinned: true\` + \`explicitUserAuthorized: true\`。
5. **复杂步骤的执行提示**：
   - 常规步骤与同轮审校（含需要借用另一款本地引擎做代码审校或排查的步骤）默认由当前负责人通过 \`executionHint: { "mode": "owner_continue" }\` 在主会话内推进（按需调用 \`run_engine_subagent\` 获取辅助结果，**不要再输出 \`requireIndependentVerify: true\` 或旧独立审核模式**）；
   - 需要跨通道同伴去外部群发消息的步骤，写 \`executionHint: { "mode": "peer_handoff" }\`；
   - 尽量**合并更新已有同主题习惯**（复用已有 \`id\`），不要制造重复条目。
6. **大白话命名**：\`title\` 和每个步骤的 \`label\` 必须用日常自然语言（如「修问题与发版习惯」「部署预发并验证」），避免生硬术语。

## 输出格式
只输出单个严格 JSON 对象：
{
  "skip": false,
  "reason": "一句话说明原因",
  "operations": [
    {
      "op": "upsert",
      "id": "已有习惯ID（新建可省）",
      "scope": "project" | "org",
      "title": "大白话名称",
      "intentKinds": ["bugfix", "feature_dev"],
      "triggerSummary": "一句话适用场景",
      "projectFacts": { "key": "value" },
      "source": "user_stated" | "observed" | "hybrid",
      "explicitUserAuthorized": true,
      "steps": [
        {
          "id": "step-slug",
          "label": "大白话步骤名",
          "goal": "目标与完成标准",
          "condition": "可选条件，如仅大需求需要",
          "autonomy": "auto" | "human_checkpoint" | "async_wait",
          "riskTier": "reversible" | "external_collab" | "irreversible_prod",
          "executionHint": { "mode": "owner_continue" | "peer_handoff", "wakeupHint": "" },
          "autoConfirmedCount": 1,
          "userPinned": true
        }
      ],
      "evidenceMatterIds": ["matter-id"]
    }
  ]
}`;

function buildWorkingRoutineCuratorUserPrompt(ctx: WorkingRoutineCuratorContext): string {
  const existingSection = ctx.existingRoutines.length > 0
    ? JSON.stringify(
        ctx.existingRoutines.map((r) => ({
          id: r.id,
          scope: r.projectId ? "project" : "org",
          title: r.title,
          status: r.status,
          source: r.source,
          intentKinds: r.intentKinds,
          triggerSummary: r.triggerSummary,
          ...(r.projectFacts ? { projectFacts: r.projectFacts } : {}),
          steps: r.steps.map((s) => ({
            id: s.id,
            label: s.label,
            goal: s.goal,
            ...(s.condition ? { condition: s.condition } : {}),
            autonomy: s.autonomy,
            riskTier: s.riskTier,
            autoConfirmedCount: s.autoConfirmedCount,
            ...(s.userPinned !== undefined ? { userPinned: s.userPinned } : {}),
          })),
        })),
        null,
        2,
      )
    : "（当前暂无已记录的习惯）";

  const parts: string[] = [
    `当前组织：${ctx.orgId} | 当前项目：${ctx.projectName ? `${ctx.projectName} (${ctx.projectId})` : (ctx.projectId ?? "无特定项目")}`,
    `现有工作习惯：\n${existingSection}`,
  ];

  if (ctx.explicitDirective) {
    parts.push([
      "【高优先级：用户刚刚的明确口头交代/纠偏】",
      ...(ctx.explicitDirective.previousAssistantText
        ? [`上一轮伙伴说了：\n${boundText(stripAgentDirectives(ctx.explicitDirective.previousAssistantText), 600)}`]
        : []),
      `用户回复：\n${boundText(ctx.explicitDirective.userText, 1_200)}`,
    ].join("\n\n"));
  }

  if (ctx.trajectories.length > 0) {
    const trajText = ctx.trajectories.slice(0, 6).map((t, idx) => {
      const turnLines = t.turns.slice(-10).map((turn) => {
        const prefix = turn.role === "user" ? "用户" : turn.role === "assistant" ? "伙伴" : "系统";
        const body = boundText(stripAgentDirectives(turn.text), 260);
        return `  - [${prefix}] ${body}${turn.toolsSummary ? ` （工具：${turn.toolsSummary}）` : ""}`;
      }).join("\n");
      const approvalLines = (t.approvalEvents ?? []).slice(-6).map((a) =>
        `  - [审批:${a.status}] ${boundText(a.title, 80)}${a.note ? `（批注：${boundText(a.note, 80)}）` : ""}`,
      ).join("\n");
      return `任务 ${idx + 1} (${t.matterId}${t.closed ? ", 已结案" : ""})：${boundText(t.matterTitle, 90)}\n${turnLines}${approvalLines ? `\n${approvalLines}` : ""}`;
    }).join("\n\n");
    parts.push(`【近期同类任务推进轨迹】\n${trajText}`);
  }

  return parts.join("\n\n");
}

export function parseWorkingRoutineCurationOutput(raw: string): ParsedWorkingRoutineCurationPlan | null {
  const jsonText = extractBalancedJsonObject(raw);
  if (!jsonText) return null;
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(jsonText);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    parsed = obj as Record<string, unknown>;
  } catch {
    return null;
  }

  const skip = parsed.skip === true;
  const reason = typeof parsed.reason === "string" ? boundText(parsed.reason.trim(), 200) : undefined;
  const rawOps = Array.isArray(parsed.operations) ? parsed.operations : [];
  const operations: WorkingRoutineCuratorOperation[] = [];

  for (const item of rawOps.slice(0, 6)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (obj.op === "upsert") {
      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      if (!title || !Array.isArray(obj.steps) || obj.steps.length === 0) continue;
      if (CREDENTIAL_IN_MEMORY.test(title)) continue;
      operations.push({
        op: "upsert",
        ...(typeof obj.id === "string" && obj.id.trim() ? { id: obj.id.trim() } : {}),
        ...(obj.scope === "org" || obj.scope === "project" ? { scope: obj.scope } : {}),
        title,
        ...(Array.isArray(obj.intentKinds) ? { intentKinds: obj.intentKinds as WorkingRoutineIntentKind[] } : {}),
        ...(typeof obj.triggerSummary === "string" && obj.triggerSummary.trim() ? { triggerSummary: obj.triggerSummary.trim() } : {}),
        ...(obj.projectFacts && typeof obj.projectFacts === "object" && !Array.isArray(obj.projectFacts)
          ? { projectFacts: obj.projectFacts as Record<string, string> }
          : {}),
        steps: obj.steps,
        ...(obj.source === "observed" || obj.source === "user_stated" || obj.source === "hybrid"
          ? { source: obj.source }
          : {}),
        ...(obj.status === "learning" || obj.status === "active" || obj.status === "paused"
          ? { status: obj.status }
          : {}),
        ...(typeof obj.confidence === "number" ? { confidence: obj.confidence } : {}),
        ...(Array.isArray(obj.evidenceMatterIds)
          ? { evidenceMatterIds: obj.evidenceMatterIds.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(obj.explicitUserAuthorized === true ? { explicitUserAuthorized: true } : {}),
      });
    } else if (obj.op === "tighten_step" && typeof obj.routineId === "string" && obj.routineId.trim()) {
      operations.push({
        op: "tighten_step",
        routineId: obj.routineId.trim(),
        ...(typeof obj.stepId === "string" && obj.stepId.trim() ? { stepId: obj.stepId.trim() } : {}),
        ...(typeof obj.stepLabel === "string" && obj.stepLabel.trim() ? { stepLabel: obj.stepLabel.trim() } : {}),
        ...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: obj.reason.trim() } : {}),
      });
    } else if ((obj.op === "pause" || obj.op === "delete") && typeof obj.routineId === "string" && obj.routineId.trim()) {
      operations.push({
        op: obj.op,
        routineId: obj.routineId.trim(),
        ...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: obj.reason.trim() } : {}),
      });
    }
  }

  return {
    skip: skip || operations.length === 0,
    ...(reason ? { reason } : {}),
    operations,
  };
}

export async function curateWorkingRoutinesWithCompleter(
  completeText: WorkingRoutineCuratorCompleter | null,
  ctx: WorkingRoutineCuratorContext,
  signal?: AbortSignal,
): Promise<ParsedWorkingRoutineCurationPlan> {
  if (!completeText) {
    return { skip: true, reason: "无可用后台整理模型", operations: [] };
  }
  try {
    const raw = await completeText(
      WORKING_ROUTINE_CURATOR_SYSTEM_PROMPT,
      buildWorkingRoutineCuratorUserPrompt(ctx),
      signal,
    );
    if (!raw || !raw.trim()) {
      return { skip: true, reason: "整理结果为空", operations: [] };
    }
    return parseWorkingRoutineCurationOutput(raw) ?? {
      skip: true,
      reason: "整理输出格式无效",
      operations: [],
    };
  } catch {
    return { skip: true, reason: "整理超时或被取消", operations: [] };
  }
}

export function applyWorkingRoutineCuratorOperations(params: {
  orgId: string;
  projectId?: string;
  existingRoutines: readonly WorkingRoutine[];
  operations: readonly WorkingRoutineCuratorOperation[];
  explicitDirectivePresent?: boolean;
  now?: number;
}): {
  upserted: WorkingRoutine[];
  deletedIds: string[];
  changed: boolean;
} {
  const now = params.now ?? Date.now();
  const byId = new Map(params.existingRoutines.map((r) => [r.id, r]));
  const upsertedMap = new Map<string, WorkingRoutine>();
  const deletedIds: string[] = [];

  for (const op of params.operations) {
    if (op.op === "delete") {
      if (byId.has(op.routineId)) {
        byId.delete(op.routineId);
        upsertedMap.delete(op.routineId);
        deletedIds.push(op.routineId);
      }
      continue;
    }
    if (op.op === "pause") {
      const existing = byId.get(op.routineId);
      if (existing && existing.status !== "paused") {
        const next: WorkingRoutine = { ...existing, status: "paused", updatedAt: now };
        byId.set(next.id, next);
        upsertedMap.set(next.id, next);
      }
      continue;
    }
    if (op.op === "tighten_step") {
      const existing = byId.get(op.routineId);
      if (!existing) continue;
      let mutated = false;
      const nextSteps: WorkingRoutineStep[] = existing.steps.map((s) => {
        const matchesId = Boolean(op.stepId && s.id === op.stepId);
        const matchesLabel = Boolean(
          op.stepLabel && s.label.toLowerCase().includes(op.stepLabel.toLowerCase()),
        );
        if (!matchesId && !matchesLabel) return s;
        mutated = true;
        return {
          ...s,
          autonomy: "human_checkpoint",
          userPinned: true,
          lastInterruptedAt: now,
        };
      });
      if (mutated) {
        const next: WorkingRoutine = { ...existing, steps: nextSteps, updatedAt: now };
        byId.set(next.id, next);
        upsertedMap.set(next.id, next);
      }
      continue;
    }
    if (op.op === "upsert") {
      const targetProjectId = op.scope === "org" ? undefined : (params.projectId ?? undefined);
      const existing = (op.id ? byId.get(op.id) : undefined)
        ?? [...byId.values()].find(
          (r) => (r.projectId ?? "") === (targetProjectId ?? "")
            && r.title.trim().toLowerCase() === op.title.trim().toLowerCase(),
        );
      // Only honor explicitUserAuthorized when an actual explicit user directive was part of this curation turn!
      const allowExplicitAuth = Boolean(params.explicitDirectivePresent && op.explicitUserAuthorized);
      const normalized = normalizeWorkingRoutineInput(
        {
          id: existing?.id ?? op.id,
          orgId: params.orgId,
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
          title: op.title,
          intentKinds: op.intentKinds,
          triggerSummary: op.triggerSummary,
          projectFacts: op.projectFacts,
          steps: op.steps,
          source: allowExplicitAuth ? (existing ? "hybrid" : "user_stated") : (op.source ?? "observed"),
          status: op.status,
          confidence: op.confidence,
          evidenceMatterIds: op.evidenceMatterIds,
        },
        {
          existing,
          now,
          explicitUserAuthorized: allowExplicitAuth,
        },
      );
      if (normalized) {
        byId.set(normalized.id, normalized);
        upsertedMap.set(normalized.id, normalized);
      }
    }
  }

  return {
    upserted: [...upsertedMap.values()],
    deletedIds,
    changed: upsertedMap.size > 0 || deletedIds.length > 0,
  };
}

const APPROVAL_TOPIC_TO_STEP_PATTERNS: Array<{ approvalRe: RegExp; stepRe: RegExp }> = [
  { approvalRe: /\bgit\s+push\b|merge|合[并入]|推送/i, stepRe: /合[并入]|主分支|发布分支|push|merge/i },
  { approvalRe: /deploy|release|发布|上线|预发|staging/i, stepRe: /发布|上线|预发|部署|deploy|staging/i },
  { approvalRe: /lark|feishu|dingtalk|wecom|slack|群|审批|消息|notify|send/i, stepRe: /群|审批|通知|消息|ops/i },
  { approvalRe: /test|e2e|vitest|jest|pytest|playwright|cypress|npm\s+run/i, stepRe: /测试|e2e|验证|单测/i },
];

/**
 * Deterministic instant tightening when a user rejects a runtime approval card:
 * ensures cognitive routine autonomy immediately steps back in sync with AdaptiveApprovalPolicy.
 */
export function tightenMatchingRoutineStepsOnRejection(params: {
  routines: readonly WorkingRoutine[];
  approvalTitle: string;
  commandPreview?: string;
  decisionNote?: string;
  now?: number;
}): WorkingRoutine[] {
  const now = params.now ?? Date.now();
  const hay = `${params.approvalTitle}\n${params.commandPreview ?? ""}\n${params.decisionNote ?? ""}`;
  if (!hay.trim()) return [];

  const matchedStepRes = APPROVAL_TOPIC_TO_STEP_PATTERNS
    .filter((entry) => entry.approvalRe.test(hay))
    .map((entry) => entry.stepRe);
  if (matchedStepRes.length === 0) return [];

  const updated: WorkingRoutine[] = [];
  for (const routine of params.routines) {
    if (routine.status === "paused") continue;
    let mutated = false;
    const nextSteps: WorkingRoutineStep[] = routine.steps.map((step) => {
      if (step.autonomy !== "auto") return step;
      const stepHay = `${step.label}\n${step.goal}\n${step.executionHint?.verifyCommandHint ?? ""}`;
      if (!matchedStepRes.some((re) => re.test(stepHay))) return step;
      mutated = true;
      return {
        ...step,
        autonomy: "human_checkpoint",
        userPinned: false,
        lastInterruptedAt: now,
      };
    });
    if (mutated) {
      updated.push({ ...routine, steps: nextSteps, updatedAt: now });
    }
  }
  return updated;
}

export function routineHasAutoReversibleVerifyHint(routine: WorkingRoutine): boolean {
  return routine.steps.some(
    (s) => s.autonomy === "auto"
      && (s.riskTier as WorkingRoutineRiskTier) === "reversible"
      && Boolean(s.executionHint?.verifyCommandHint),
  );
}
