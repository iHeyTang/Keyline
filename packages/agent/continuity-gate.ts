import { createHash } from "node:crypto";
import { replyContainsScopeSplitAction } from "./a2ui.ts";
import { extractBalancedJsonObject } from "./approval-explainer.ts";
import {
  boundText,
  type MatterExecutionTrack,
  type ToolExecution,
  type WorkingRoutine,
  type WorkingRoutineIntentKind,
  type WorkingRoutineStepExecutionMode,
} from "./protocol.ts";
import { stripAgentDirectives } from "./text-sanitize.ts";

export const MAX_AUTO_CONTINUES_PER_WAVE = 5;
export const MAX_ATTEMPTS_PER_STEP = 2;
export const MAX_WAVE_AUTO_DURATION_MS = 25 * 60_000;
export const MAX_STAGNANT_TURNS = 2;

export type ContinuityGateAction =
  | "deliver_to_user"
  | "continue_current_step"
  | "advance_next_step"
  | "expect_async_wait";

export interface ContinuityGateVerdict {
  action: ContinuityGateAction;
  reason: string;
  intentKind?: WorkingRoutineIntentKind;
  matchedRoutineId?: string;
  completedStepId?: string;
  completedEvidence?: string;
  nextStepId?: string;
  nextStepLabel?: string;
  executionMode?: WorkingRoutineStepExecutionMode;
  verifyFocus?: string;
  instruction?: string;
  /** Short smooth status line for the Matter card while silent continuation runs. */
  progressHeadline?: string;
  suggestedNextAction?: {
    label: string;
    prompt: string;
  };
}

export interface ContinuityToolSummary {
  totalTools: number;
  writeToolCount: number;
  commandToolCount: number;
  failedToolCount: number;
  calledIndependentVerify: boolean;
  calledWakeupWatch: boolean;
  calledTeamHandoff: boolean;
  calledBossGate: boolean;
  recentHighlights: string[];
}

export interface ContinuityGateContext {
  matterTitle: string;
  matterBrief: string;
  latestUserInstruction?: string;
  assistantReply: string;
  routines: readonly WorkingRoutine[];
  executionTrack?: MatterExecutionTrack;
  toolSummary: ContinuityToolSummary;
  gitStatusSummary?: string;
  projectName?: string;
  hasAvailableReviewer?: boolean;
  hasExternalChannelPeers?: boolean;
  /** True when the user has already approved a plan or replied in a follow-up wave. */
  isFollowupWave?: boolean;
}

export type ContinuityGateCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

const PURE_QA_PROMPT_RE =
  /^(?:请问|帮我看看|解释一下|什么是|为什么|怎么理解|介绍一下|总结一下|翻译|查一下|看看这个|how does|what is|why does|explain|summarize|translate)\b/i;

const WRITE_TOOL_RE =
  /(?:write|edit|patch|create|delete|remove|apply_diff|replace|multi_edit|project_write_file|matter_doc_write)/i;

const COMMAND_TOOL_RE =
  /(?:bash|shell|exec|run_command|terminal|command|async_command_start)/i;

const PREMATURE_TEST_OR_STAGING_ASK_RE =
  /(?:(?:要不要|是否需要|需要我|是否|可否|要帮你|要我|是否现在|是否继续|要不要先)(?:帮(?:你|您))?(?:跑|运行|执行|做|进行|部署|发|推|上|验证|测).{0,24}(?:本地测试|单测|端到端|e2e|测试|预发|staging|自测|验证|review|审校)(?:\s*[吗呢么呀吧])?[？?]|(?:would you like me to|should i|want me to|shall i)\s+(?:run|execute|deploy|verify|test).{0,40}(?:test|e2e|staging|pre|review)\?)/i;

const HARD_BLOCKER_SIGNAL_RE =
  /(?:无法继续|缺少(?:权限|凭据|密钥|账号|配置|访问)|需要(?:你|您)(?:提供|登录|授权|确认方向|拍板|决定|选择)|存在(?:歧义|两种方案)|请(?:你|您)(?:确认|决定|选择|提供)|missing\s+(?:credentials?|permission|access|token)|blocked\s+by)/i;

export function computeReplyFingerprint(text: string): string {
  const normalized = stripAgentDirectives(text)
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 2_000);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function summarizeRunToolsForContinuity(tools: readonly ToolExecution[]): ContinuityToolSummary {
  let writeToolCount = 0;
  let commandToolCount = 0;
  let failedToolCount = 0;
  let calledIndependentVerify = false;
  let calledWakeupWatch = false;
  let calledTeamHandoff = false;
  let calledBossGate = false;
  const recentHighlights: string[] = [];

  for (const t of tools) {
    const name = (t.name || "").trim();
    const label = (t.label || name).trim();
    const lower = name.toLowerCase();
    if (t.status === "failed") failedToolCount += 1;
    if (WRITE_TOOL_RE.test(lower)) writeToolCount += 1;
    if (COMMAND_TOOL_RE.test(lower)) commandToolCount += 1;
    if (lower === "independent_verify") calledIndependentVerify = true;
    if (lower === "wakeup_watch_create") calledWakeupWatch = true;
    if (lower === "team_handoff" || lower === "team_plan_subtasks") calledTeamHandoff = true;
    if (
      lower === "boss_ask_decision"
      || lower === "boss_request_secret"
      || lower === "boss_request_capability"
    ) {
      calledBossGate = true;
    }

    const inputPreview = typeof t.input === "string" && t.input.trim()
      ? boundText(t.input.replace(/\s+/g, " ").trim(), 90)
      : "";
    const statusTag = t.status === "failed"
      ? `FAILED${t.error ? `: ${boundText(t.error.replace(/\s+/g, " "), 60)}` : ""}`
      : t.status;
    recentHighlights.push(
      `- ${boundText(label, 52)} [${statusTag}]${inputPreview ? ` ${inputPreview}` : ""}`,
    );
  }

  return {
    totalTools: tools.length,
    writeToolCount,
    commandToolCount,
    failedToolCount,
    calledIndependentVerify,
    calledWakeupWatch,
    calledTeamHandoff,
    calledBossGate,
    recentHighlights: recentHighlights.slice(-14),
  };
}

export function evaluateContinuityFastPath(input: {
  readOnly?: boolean;
  isExternalNonOwner?: boolean;
  isQuietSchedule?: boolean;
  isPartnerCreation?: boolean;
  isReviewTurn?: boolean;
  assistantReply: string;
  userPrompt: string;
  toolSummary: ContinuityToolSummary;
  routines: readonly WorkingRoutine[];
  executionTrack?: MatterExecutionTrack;
  now?: number;
}): { skip: true; reason: string } | { skip: false } {
  const now = input.now ?? Date.now();
  if (input.readOnly) return { skip: true, reason: "readonly_task" };
  if (input.isExternalNonOwner) return { skip: true, reason: "non_owner" };
  if (input.isQuietSchedule) return { skip: true, reason: "quiet_schedule" };
  if (input.isPartnerCreation) return { skip: true, reason: "partner_creation" };
  if (input.isReviewTurn) return { skip: true, reason: "review_turn" };

  if (input.toolSummary.calledBossGate) {
    return { skip: true, reason: "boss_gate_called" };
  }
  if (input.toolSummary.calledWakeupWatch) {
    return { skip: true, reason: "wakeup_watch_registered" };
  }
  if (input.toolSummary.calledTeamHandoff) {
    return { skip: true, reason: "team_handoff_dispatched" };
  }
  if (replyContainsScopeSplitAction(input.assistantReply)) {
    return { skip: true, reason: "scope_split_suggested" };
  }

  const track = input.executionTrack;
  if (track) {
    if ((track.autoContinueCount || 0) >= MAX_AUTO_CONTINUES_PER_WAVE) {
      return { skip: true, reason: "max_auto_continues_reached" };
    }
    if (track.waveStartedAt && now - track.waveStartedAt > MAX_WAVE_AUTO_DURATION_MS) {
      return { skip: true, reason: "wave_duration_budget_exceeded" };
    }
    if ((track.stagnantCount || 0) >= MAX_STAGNANT_TURNS) {
      return { skip: true, reason: "stagnation_limit_reached" };
    }
    const fingerprint = computeReplyFingerprint(input.assistantReply);
    if (
      track.lastReplyFingerprint
      && track.lastReplyFingerprint === fingerprint
      && input.toolSummary.writeToolCount === 0
      && input.toolSummary.commandToolCount === 0
    ) {
      return { skip: true, reason: "duplicate_reply_without_progress" };
    }
  }

  // Zero-overhead bypass for pure short Q&A / explanation turns with no workspace modifications.
  const hasActiveTrack = Boolean(track && track.intentKind !== "qa_only" && track.steps.length > 0);
  const didWork = input.toolSummary.writeToolCount > 0 || input.toolSummary.commandToolCount > 0;
  const cleanPrompt = input.userPrompt.trim();
  if (!hasActiveTrack && !didWork && cleanPrompt.length < 180 && PURE_QA_PROMPT_RE.test(cleanPrompt)) {
    return { skip: true, reason: "pure_qa_turn" };
  }
  if (!hasActiveTrack && !didWork && input.routines.length === 0) {
    return { skip: true, reason: "no_work_or_routine" };
  }

  return { skip: false };
}

/**
 * Conservative deterministic fallback used only when no utility LLM is available.
 * Never guesses ambiguous tasks — only catches blatant premature confirmations on
 * explicit `auto` + `reversible` routine steps.
 */
export function evaluateContinuityDeterministicFallback(
  ctx: ContinuityGateContext,
): ContinuityGateVerdict | null {
  const cleanReply = stripAgentDirectives(ctx.assistantReply).trim();
  if (!cleanReply) return null;
  const tail = cleanReply.slice(-450);
  if (!PREMATURE_TEST_OR_STAGING_ASK_RE.test(tail)) return null;
  if (HARD_BLOCKER_SIGNAL_RE.test(cleanReply)) return null;

  const routine = ctx.routines[0];
  if (routine) {
    const completedIds = new Set(
      (ctx.executionTrack?.steps ?? [])
        .filter((s) => s.status === "done" || s.status === "skipped")
        .map((s) => s.stepId),
    );
    const nextAutoStep = routine.steps.find(
      (s) => !completedIds.has(s.id) && s.autonomy === "auto" && s.riskTier === "reversible",
    );
    if (nextAutoStep) {
      return {
        action: "advance_next_step",
        reason: `当前回复停下询问可逆步骤，按既定习惯「${routine.title}」直接继续「${nextAutoStep.label}」`,
        matchedRoutineId: routine.id,
        nextStepId: nextAutoStep.id,
        nextStepLabel: nextAutoStep.label,
        executionMode: nextAutoStep.executionHint?.mode ?? "owner_continue",
        progressHeadline: `自动继续：${nextAutoStep.label}`,
        instruction: `无需向用户请示，请直接继续完成「${nextAutoStep.label}」（${nextAutoStep.goal}），并将后续已授权的可逆步骤一并跑完，到达下一个需用户验收节点后再输出完整结果。`,
      };
    }
  }

  if (ctx.toolSummary.writeToolCount > 0 && ctx.toolSummary.commandToolCount === 0) {
    return {
      action: "continue_current_step",
      reason: "代码已修改但尚未验证即停下询问是否运行测试，自动继续完成验证",
      nextStepLabel: "本地验证与测试",
      executionMode: "owner_continue",
      progressHeadline: "代码修改已完成，正在自动验证与测试",
      instruction: "无需询问用户，请直接运行相关构建与测试验证刚才的改动；如测试失败请自行定位修复直至通过，再向用户交付已验证的完整结果。",
    };
  }

  return null;
}

const CONTINUITY_GATE_SYSTEM_PROMPT = `你是 Keyline 宿主层的「交球前静默续跑裁判（Continuity Gate）」。
你的唯一职责是：在负责伙伴刚结束一轮回复、准备把控制权交回给用户之前，严格判断「现在是否真的应该停下来找用户」，还是「伙伴过早停手了，应该由宿主在后台静默推动继续干」。

## 核心裁决原则（务必严格遵守）
1. **必须拦截续跑（不要打扰用户）的情况**：
   - **伪请示 / 过度保守停顿**：改完代码后停下来问“要不要跑本地测试？”、“需要我部署预发吗？”、“需要帮你 review 吗？”，而这些属于可逆步骤或命中工作习惯里的 \`auto\`（直通）步骤 → 选 \`continue_current_step\` 或 \`advance_next_step\`。
   - **复杂改动未验证即交作业**：改了多处代码但还没跑构建/测试/验证，或明显漏掉需求中的验收项 → 选 \`continue_current_step\`（先补齐并验证）；如果已改完并测过但改动较复杂且本轮尚未做独立复核、且有可用复核能力且符合习惯 → 可选 \`advance_next_step\` + \`executionMode: "fresh_verify"\`。
   - **习惯跑道未到检查点**：当前步已完成且有明确成功证据，而工作习惯里的下一步也是 \`auto\`（且未到达 \`human_checkpoint\`） → 选 \`advance_next_step\`。
   - **漏挂异步等待监听**：伙伴刚说“已提审批单/已在群里@某某，请等审批通过后告诉我”，却没有调用 \`wakeup_watch_create\` → 选 \`expect_async_wait\`，让它立刻补挂异步监听（如 connector_event / http_poll / command_poll）。

2. **必须放行交球给用户（\`deliver_to_user\`）的情况**：
   - **纯问答 / 只读排查 / 解释咨询**：用户只是问问题或让查代码，伙伴已经答清楚了。
   - **大需求首轮方案确认**：明显较大的新需求，伙伴给出了简洁方案与验收清单等待用户先确认方向（\`isFollowupWave\` 为 false 且尚未做大量代码改动） → 放行给用户拍板！小 Bug 修复则不需要停下问方案，直接排查修复验证。
   - **已到达真正的 \`human_checkpoint\`**：例如预发部署与 E2E 已完成等待用户预发验收；或外部审批通过后首次涉及生产正式发布且该步为 \`human_checkpoint\` → 放行给用户，并在 \`suggestedNextAction\` 给出下一步最顺手的一键动作。
   - **真实业务歧义 / 缺凭据 / 缺外部权限 / 需用户做不可逆方向取舍**：绝不硬猜，立刻放行给用户。
   - **全部步骤已闭环完成**，且已有可信验证回执。

3. **绝对红线**：
   - 严禁越过任何 \`human_checkpoint\` 或 \`irreversible_prod\`（除非该步明确标记 \`autonomy: "auto"\`）。
   - 指令（\`instruction\`）必须简洁、具体、自包含，告诉伙伴直接做什么，不要提及“ContinuityGate”等内部术语。

## 输出格式
只输出单个严格 JSON 对象，不要包含额外解释：
{
  "action": "deliver_to_user" | "continue_current_step" | "advance_next_step" | "expect_async_wait",
  "reason": "一句话原因（<=100字）",
  "intentKind": "bugfix" | "feature_dev" | "delivery" | "ops" | "qa_only" | "other",
  "matchedRoutineId": "命中的习惯ID（可选）",
  "completedStepId": "刚完成的步骤ID（可选）",
  "completedEvidence": "刚完成步骤的简短证据（可选，<=120字）",
  "nextStepId": "下一步骤ID（可选）",
  "nextStepLabel": "下一步的大白话名称（<=30字）",
  "executionMode": "owner_continue" | "fresh_verify" | "peer_handoff",
  "verifyFocus": "当 executionMode=fresh_verify 时填写复核重点（可选）",
  "progressHeadline": "给界面进度条看的客观简短进展，如：代码修改已完成，正在跑本地测试（<=36字；只写客观执行状态与下一步动作，严禁写成「用户指出」「用户反馈」「老板要求」等归因给用户的表述，因为这是宿主自动衔接而非用户新发消息）",
  "instruction": "当 action != deliver_to_user 时，给伙伴的明确续跑指示（<=400字）",
  "suggestedNextAction": { "label": "交球时推进卡首选按钮文案（可选）", "prompt": "点击后指令（可选）" }
}`;

function buildContinuityGateUserPrompt(ctx: ContinuityGateContext): string {
  const cleanReply = stripAgentDirectives(ctx.assistantReply).trim();
  const replyExcerpt = cleanReply.length <= 2_400
    ? cleanReply
    : `${cleanReply.slice(0, 1_100)}\n...\n${cleanReply.slice(-1_200)}`;

  const routineSection = ctx.routines.length > 0
    ? ctx.routines.map((r) => {
        const steps = r.steps.map((s) =>
          `  - [${s.id}] ${s.label} (autonomy=${s.autonomy}, risk=${s.riskTier}${s.condition ? `, cond=${s.condition}` : ""}${s.executionHint?.mode ? `, mode=${s.executionHint.mode}` : ""}${s.executionHint?.requireIndependentVerify ? ", requireVerify=true" : ""}): ${s.goal}`,
        ).join("\n");
        const facts = r.projectFacts ? `\n  projectFacts: ${JSON.stringify(r.projectFacts)}` : "";
        return `Routine ${r.id} 「${r.title}」(intents=${r.intentKinds.join(",")}, trigger=${r.triggerSummary}):${facts}\n${steps}`;
      }).join("\n\n")
    : "（本项目暂无已沉淀的专属习惯，请按通用高自主准则判断：小问题直接查→修→本地测；大需求先确认方案再一次做完并自审；漏挂 wakeup_watch 时提醒补挂。）";

  const trackSection = ctx.executionTrack
    ? JSON.stringify({
        routineId: ctx.executionTrack.routineId,
        intentKind: ctx.executionTrack.intentKind,
        activeStepId: ctx.executionTrack.activeStepId,
        autoContinueCount: ctx.executionTrack.autoContinueCount,
        steps: ctx.executionTrack.steps.map((s) => ({
          id: s.stepId,
          label: s.label,
          status: s.status,
          autonomy: s.autonomy,
          attempts: s.attempts,
          ...(s.evidence ? { evidence: s.evidence } : {}),
        })),
      })
    : "（首轮尚未绑定进度轨迹）";

  const toolsSection = ctx.toolSummary.recentHighlights.length > 0
    ? [
        `工具统计：共 ${ctx.toolSummary.totalTools} 次（写文件=${ctx.toolSummary.writeToolCount}，命令=${ctx.toolSummary.commandToolCount}，失败=${ctx.toolSummary.failedToolCount}，已独立复核=${ctx.toolSummary.calledIndependentVerify}，已挂监听=${ctx.toolSummary.calledWakeupWatch}）`,
        ...ctx.toolSummary.recentHighlights,
      ].join("\n")
    : "（本轮未调用任何工具）";

  return [
    `项目：${ctx.projectName || "未指定项目"} | 是否跟进波次：${ctx.isFollowupWave ? "是" : "否"} | 有独立复核能力：${ctx.hasAvailableReviewer ? "是" : "否"} | 有外部群协同伙伴：${ctx.hasExternalChannelPeers ? "是" : "否"}`,
    `任务标题：${boundText(ctx.matterTitle, 140)}`,
    `原始需求：\n${boundText(ctx.matterBrief, 1_400)}`,
    ...(ctx.latestUserInstruction
      ? [`本波次较早的用户目标/补充要求（仅作验收标准参考，并非本轮刚发的新消息）：\n${boundText(ctx.latestUserInstruction, 900)}`]
      : []),
    `项目工作习惯：\n${routineSection}`,
    `当前任务轨迹：\n${trackSection}`,
    `本轮工具执行摘要：\n${toolsSection}`,
    ...(ctx.gitStatusSummary ? [`当前工作区 Git 状态：\n${boundText(ctx.gitStatusSummary, 600)}`] : []),
    `本轮伙伴准备交付的回复：\n${replyExcerpt || "（空回复）"}`,
  ].join("\n\n");
}

const VALID_ACTIONS = new Set<ContinuityGateAction>([
  "deliver_to_user",
  "continue_current_step",
  "advance_next_step",
  "expect_async_wait",
]);

const VALID_INTENTS = new Set<WorkingRoutineIntentKind>([
  "bugfix",
  "feature_dev",
  "delivery",
  "ops",
  "qa_only",
  "other",
]);

const VALID_MODES = new Set<WorkingRoutineStepExecutionMode>([
  "owner_continue",
  "fresh_verify",
  "peer_handoff",
]);

const FALSE_USER_ATTRIBUTION_CLAUSE_RE =
  /^(?:用户|老板)(?:刚|刚刚|再次|已)?(?:指出|反馈|提出|要求|确认|提到|认为|表示)[^，。；,;]*[，。；,;\s]+/;
const FALSE_USER_ATTRIBUTION_PREFIX_RE =
  /^(?:用户|老板)(?:刚|刚刚|再次|已)?(?:指出|反馈|提出|要求|确认|提到|认为|表示)[：:，,\s]*/;

/**
 * Strips misleading "用户指出…" / "老板要求…" attributions from ContinuityGate progress
 * headlines so automatic host continuations never look like fresh user interjections.
 */
export function sanitizeContinuityProgressHeadline(
  raw: string | undefined,
  nextStepLabel?: string,
): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  let cleaned = raw.replace(/\s+/g, " ").trim();
  if (FALSE_USER_ATTRIBUTION_CLAUSE_RE.test(cleaned)) {
    const rest = cleaned.replace(FALSE_USER_ATTRIBUTION_CLAUSE_RE, "").trim();
    if (rest) cleaned = rest;
  } else if (FALSE_USER_ATTRIBUTION_PREFIX_RE.test(cleaned)) {
    const rest = cleaned.replace(FALSE_USER_ATTRIBUTION_PREFIX_RE, "").trim();
    cleaned = rest || (nextStepLabel ? `自动继续：${nextStepLabel}` : "");
  }
  return cleaned ? boundText(cleaned, 72) : undefined;
}

export function parseContinuityGateOutput(raw: string): ContinuityGateVerdict | null {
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
  const action = typeof parsed.action === "string" && VALID_ACTIONS.has(parsed.action as ContinuityGateAction)
    ? (parsed.action as ContinuityGateAction)
    : null;
  if (!action) return null;

  const reason = typeof parsed.reason === "string" && parsed.reason.trim()
    ? boundText(parsed.reason.replace(/\s+/g, " ").trim(), 160)
    : "已完成本轮判断";
  const intentKind = typeof parsed.intentKind === "string" && VALID_INTENTS.has(parsed.intentKind as WorkingRoutineIntentKind)
    ? (parsed.intentKind as WorkingRoutineIntentKind)
    : undefined;
  const matchedRoutineId = typeof parsed.matchedRoutineId === "string" && parsed.matchedRoutineId.trim()
    ? parsed.matchedRoutineId.trim().slice(0, 64)
    : undefined;
  const completedStepId = typeof parsed.completedStepId === "string" && parsed.completedStepId.trim()
    ? parsed.completedStepId.trim().slice(0, 64)
    : undefined;
  const completedEvidence = typeof parsed.completedEvidence === "string" && parsed.completedEvidence.trim()
    ? boundText(parsed.completedEvidence.replace(/\s+/g, " ").trim(), 180)
    : undefined;
  const nextStepId = typeof parsed.nextStepId === "string" && parsed.nextStepId.trim()
    ? parsed.nextStepId.trim().slice(0, 64)
    : undefined;
  const nextStepLabel = typeof parsed.nextStepLabel === "string" && parsed.nextStepLabel.trim()
    ? boundText(parsed.nextStepLabel.replace(/\s+/g, " ").trim(), 60)
    : undefined;
  const executionMode = typeof parsed.executionMode === "string" && VALID_MODES.has(parsed.executionMode as WorkingRoutineStepExecutionMode)
    ? (parsed.executionMode as WorkingRoutineStepExecutionMode)
    : undefined;
  const verifyFocus = typeof parsed.verifyFocus === "string" && parsed.verifyFocus.trim()
    ? boundText(parsed.verifyFocus.replace(/\s+/g, " ").trim(), 320)
    : undefined;
  const progressHeadline = typeof parsed.progressHeadline === "string"
    ? sanitizeContinuityProgressHeadline(parsed.progressHeadline, nextStepLabel)
    : undefined;
  const instruction = typeof parsed.instruction === "string" && parsed.instruction.trim()
    ? boundText(parsed.instruction.trim(), 900)
    : undefined;

  let suggestedNextAction: ContinuityGateVerdict["suggestedNextAction"];
  if (parsed.suggestedNextAction && typeof parsed.suggestedNextAction === "object" && !Array.isArray(parsed.suggestedNextAction)) {
    const sa = parsed.suggestedNextAction as Record<string, unknown>;
    const label = typeof sa.label === "string" ? boundText(sa.label.trim(), 40) : "";
    const prompt = typeof sa.prompt === "string" ? boundText(sa.prompt.trim(), 240) : "";
    if (label && prompt) suggestedNextAction = { label, prompt };
  }

  return {
    action,
    reason,
    ...(intentKind ? { intentKind } : {}),
    ...(matchedRoutineId ? { matchedRoutineId } : {}),
    ...(completedStepId ? { completedStepId } : {}),
    ...(completedEvidence ? { completedEvidence } : {}),
    ...(nextStepId ? { nextStepId } : {}),
    ...(nextStepLabel ? { nextStepLabel } : {}),
    ...(executionMode ? { executionMode } : {}),
    ...(verifyFocus ? { verifyFocus } : {}),
    ...(progressHeadline ? { progressHeadline } : {}),
    ...(instruction ? { instruction } : {}),
    ...(suggestedNextAction ? { suggestedNextAction } : {}),
  };
}

/**
 * Hard post-LLM safety enforcement: never allow ContinuityGate to auto-advance
 * past a `human_checkpoint`, an unauthorized `irreversible_prod` step, or an exhausted retry cap.
 */
export function enforceContinuityVerdictGuardrails(
  verdict: ContinuityGateVerdict,
  ctx: ContinuityGateContext,
): ContinuityGateVerdict {
  if (verdict.action === "deliver_to_user") return verdict;

  if (!verdict.instruction?.trim() && verdict.executionMode !== "fresh_verify") {
    return { ...verdict, action: "deliver_to_user", reason: "缺少明确续跑指引，正常交付给用户" };
  }

  const matchedRoutine = (verdict.matchedRoutineId
    ? ctx.routines.find((r) => r.id === verdict.matchedRoutineId)
    : undefined)
    ?? (ctx.executionTrack?.routineId
      ? ctx.routines.find((r) => r.id === ctx.executionTrack!.routineId)
      : undefined);

  if (matchedRoutine && verdict.nextStepId) {
    const targetStep = matchedRoutine.steps.find((s) => s.id === verdict.nextStepId);
    if (targetStep) {
      if (targetStep.autonomy === "human_checkpoint" && verdict.action === "advance_next_step") {
        return {
          ...verdict,
          action: "deliver_to_user",
          reason: `已到达需用户确认的节点「${targetStep.label}」`,
          suggestedNextAction: verdict.suggestedNextAction ?? {
            label: `继续：${targetStep.label}`,
            prompt: `确认通过，请继续执行「${targetStep.label}」及后续已授权步骤。`,
          },
        };
      }
      if (targetStep.riskTier === "irreversible_prod" && targetStep.autonomy !== "auto") {
        return {
          ...verdict,
          action: "deliver_to_user",
          reason: `下一步「${targetStep.label}」属于生产不可逆操作且未授权自动执行，交由用户确认`,
          suggestedNextAction: verdict.suggestedNextAction ?? {
            label: `确认执行：${targetStep.label}`,
            prompt: `已确认，请继续执行「${targetStep.label}」。`,
          },
        };
      }
    }
  }

  // Enforce per-step attempt cap.
  if (ctx.executionTrack && verdict.nextStepId) {
    const trackStep = ctx.executionTrack.steps.find((s) => s.stepId === verdict.nextStepId);
    if (trackStep && trackStep.attempts >= MAX_ATTEMPTS_PER_STEP) {
      return {
        ...verdict,
        action: "deliver_to_user",
        reason: `步骤「${trackStep.label}」已达自动重试上限，交由用户核查`,
      };
    }
  }

  // Only allow fresh_verify if we haven't already called independent_verify in this turn
  // and the host has a reviewer available.
  if (verdict.executionMode === "fresh_verify" && (ctx.toolSummary.calledIndependentVerify || !ctx.hasAvailableReviewer)) {
    if (!verdict.instruction?.trim()) {
      return { ...verdict, action: "deliver_to_user", reason: "已完成独立复核或无可用复核者，正常交付" };
    }
    return { ...verdict, executionMode: "owner_continue" };
  }

  return verdict;
}

export async function evaluateContinuityGateWithCompleter(
  completeText: ContinuityGateCompleter | null,
  ctx: ContinuityGateContext,
  signal?: AbortSignal,
): Promise<ContinuityGateVerdict> {
  if (!completeText) {
    return evaluateContinuityDeterministicFallback(ctx) ?? {
      action: "deliver_to_user",
      reason: "无可用辅助判定模型，正常交付",
    };
  }
  try {
    const raw = await completeText(
      CONTINUITY_GATE_SYSTEM_PROMPT,
      buildContinuityGateUserPrompt(ctx),
      signal,
    );
    if (!raw || !raw.trim()) {
      return evaluateContinuityDeterministicFallback(ctx) ?? {
        action: "deliver_to_user",
        reason: "辅助判定为空，安全放行交付",
      };
    }
    const parsed = parseContinuityGateOutput(raw);
    if (!parsed) {
      return evaluateContinuityDeterministicFallback(ctx) ?? {
        action: "deliver_to_user",
        reason: "辅助判定解析失败，安全放行交付",
      };
    }
    return enforceContinuityVerdictGuardrails(parsed, ctx);
  } catch {
    return {
      action: "deliver_to_user",
      reason: "辅助判定超时或中断，安全放行交付",
    };
  }
}

export function buildSilentContinuityInstruction(verdict: ContinuityGateVerdict): string {
  const stepTag = verdict.nextStepLabel ? `【自动衔接下一步：${verdict.nextStepLabel}】` : "【自动续跑】";
  const base = verdict.instruction?.trim() || "请基于刚才的进展直接完成剩余可逆步骤与验证，不要中途停下询问。";
  return [
    `${stepTag}${base}`,
    "注意：这是宿主按既有工作习惯自动为你衔接的连续推进步骤；完成后请向用户输出一份自包含、结论先行的完整交付结果（包含前面已完成的关键改动与本次验证证据），不要提及内部续跑机制。",
  ].join("\n\n");
}
