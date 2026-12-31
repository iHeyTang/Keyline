import { createHash } from "node:crypto";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import { SUBAGENT_BIDIRECTIONAL_SCHEDULING_GUIDANCE } from "./subagent-tiers.ts";
import {
  DECLINE_PROPOSALS_OPTION_ID,
  boundText,
  isCustomDecisionOptionId,
  type AgentProfile,
  type ApprovalRequest,
  type ConnectorTrustScope,
  type DecisionOption,
  type DecisionQuestionKind,
  type DecisionReversibility,
  type MatterDisposition,
} from "./protocol.ts";

export type AutonomyPromptMode =
  | "foreground_chat"
  | "matter_owner"
  | "matter_followup"
  | "matter_recovery"
  | "subtask";

const VALID_QUESTION_KINDS = new Set<DecisionQuestionKind>(["judgment", "choice", "input"]);
const VALID_REVERSIBILITIES = new Set<DecisionReversibility>(["two_way", "one_way"]);
const DECLINE_DECISION_OPTION = {
  id: DECLINE_PROPOSALS_OPTION_ID,
  label: "不采用以上方案",
  tone: "destructive",
} satisfies DecisionOption;

export function isDecisionQuestionKind(raw: unknown): raw is DecisionQuestionKind {
  return typeof raw === "string" && VALID_QUESTION_KINDS.has(raw as DecisionQuestionKind);
}

export function isDecisionReversibility(raw: unknown): raw is DecisionReversibility {
  return typeof raw === "string" && VALID_REVERSIBILITIES.has(raw as DecisionReversibility);
}

function isDestructiveLikeOption(opt: Pick<DecisionOption, "id" | "tone">): boolean {
  return opt.id === DECLINE_PROPOSALS_OPTION_ID || opt.tone === "destructive" || opt.id === "reject" || opt.id === "cancel" || opt.id === "decline";
}

/**
 * Normalize decision card options according to the upward-management rubric:
 * - Preserves `recommended` and `preferenceRule` metadata.
 * - Guarantees at most 1 non-destructive option is marked `recommended`.
 * - Promotes the recommended option's tone to `primary` unless destructive.
 * - Synthesizes default options when a question kind is provided and options are omitted.
 * - Offers an explicit decline option for cards without one.
 */
export function normalizeStructuredDecisionOptions(
  raw: unknown,
  opts?: {
    questionKind?: DecisionQuestionKind;
    inferRecommended?: boolean;
  },
): DecisionOption[] {
  const input = Array.isArray(raw) ? raw : [];
  const normalized: DecisionOption[] = [];
  const seenIds = new Set<string>();

  for (const [index, item] of input.slice(0, 9).entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 64) : "";
    const label = typeof obj.label === "string" && obj.label.trim() ? boundText(obj.label.trim(), 120) : "";
    if (!id || !label || seenIds.has(id)) continue;
    if (index === 8 && id !== DECLINE_PROPOSALS_OPTION_ID) continue;
    seenIds.add(id);

    const description = typeof obj.description === "string" && obj.description.trim()
      ? boundText(obj.description.replace(/\s+/g, " ").trim(), 320)
      : undefined;
    const rawTone = id === DECLINE_PROPOSALS_OPTION_ID ? "destructive" : obj.tone === "primary" || obj.tone === "destructive" || obj.tone === "default"
      ? obj.tone
      : undefined;
    const recommended = obj.recommended === true;
    const preferenceRule = typeof obj.preferenceRule === "string" && obj.preferenceRule.trim()
      ? boundText(obj.preferenceRule.replace(/\s+/g, " ").trim(), 240)
      : undefined;

    normalized.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(rawTone ? { tone: rawTone } : {}),
      ...(recommended ? { recommended: true } : {}),
      ...(preferenceRule ? { preferenceRule } : {}),
    });
  }

  if (normalized.length === 0) {
    if (opts?.questionKind) {
      return [
        {
          id: "approve_recommended",
          label: "同意推荐方案",
          description: "按伙伴给出的默认建议直接推进",
          tone: "primary",
          recommended: true,
        },
        DECLINE_DECISION_OPTION,
      ];
    }
    return [];
  }

  if (normalized.length === 1 && !isDestructiveLikeOption(normalized[0]!)) {
    normalized[0] = {
      ...normalized[0]!,
      tone: "primary",
      recommended: true,
    };
  }

  if (!normalized.some(isDestructiveLikeOption)) {
    normalized.push(DECLINE_DECISION_OPTION);
  }

  // Enforce at most 1 non-destructive recommended option
  let chosenRecommendedIndex = normalized.findIndex((o) => o.recommended === true && !isDestructiveLikeOption(o));
  if (chosenRecommendedIndex === -1 && opts?.inferRecommended !== false) {
    const primaryIndices = normalized
      .map((o, idx) => ({ o, idx }))
      .filter(({ o }) => o.tone === "primary" && !isDestructiveLikeOption(o));
    if (primaryIndices.length === 1 && normalized.length >= 2) {
      chosenRecommendedIndex = primaryIndices[0]!.idx;
    }
  }

  return normalized.map((opt, idx) => {
    const isRec = idx === chosenRecommendedIndex;
    const tone = isRec && !isDestructiveLikeOption(opt)
      ? "primary"
      : (opt.tone ?? (isDestructiveLikeOption(opt) ? "destructive" : "default"));
    return {
      id: opt.id,
      label: opt.label,
      ...(opt.description ? { description: opt.description } : {}),
      tone,
      ...(isRec ? { recommended: true } : {}),
      ...(opt.preferenceRule ? { preferenceRule: opt.preferenceRule } : {}),
    };
  });
}

export function inferDecisionQuestionKind(
  options: readonly DecisionOption[] | undefined,
  explicit?: unknown,
): DecisionQuestionKind {
  if (isDecisionQuestionKind(explicit)) return explicit;
  const list = options ?? [];
  if (list.length === 0) return "judgment";
  const nonDestructive = list.filter((o) => !isDestructiveLikeOption(o));
  const destructive = list.filter((o) => isDestructiveLikeOption(o));
  if (nonDestructive.length >= 2) return "choice";
  if (nonDestructive.length === 1 && destructive.length >= 1) return "judgment";
  return list.length > 2 ? "choice" : "judgment";
}

export function sanitizePreferenceMemoryKey(rawKey: unknown, fallbackTitle: string): string {
  if (typeof rawKey === "string") {
    const cleaned = rawKey
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.:-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80);
    if (cleaned.length >= 3) {
      return cleaned.startsWith("pref_") || cleaned.startsWith("decision_") ? cleaned : `pref_${cleaned}`;
    }
  }
  const digest = createHash("sha256").update(fallbackTitle.trim() || "decision").digest("hex").slice(0, 10);
  return `pref_decision_${digest}`;
}

/**
 * Build a reusable Unified Memory entry when the user chooses "记住此偏好" on a decision card.
 * Returns null if the content looks like a secret/credential or has no meaningful rule.
 */
export function buildDecisionPreferenceMemoryEntry(params: {
  approval: Pick<ApprovalRequest, "title" | "summary" | "options" | "detail">;
  chosenOptionId?: string;
  chosenLabel?: string;
  note?: string;
  explicitPreferenceText?: string;
}): { key: string; value: string } | null {
  const detail = params.approval.detail && typeof params.approval.detail === "object"
    ? params.approval.detail
    : {};
  const isCustomDecision = isCustomDecisionOptionId(params.chosenOptionId);
  const chosenOption = !isCustomDecision && params.chosenOptionId
    ? params.approval.options?.find((o) => o.id === params.chosenOptionId)
    : undefined;
  const chosenLabel = isCustomDecision
    ? ""
    : (params.chosenLabel?.trim() || chosenOption?.label?.trim() || "");
  const cleanTitle = boundText(params.approval.title.replace(/\s+/g, " ").trim(), 90);
  const cleanNote = params.note?.trim() ? boundText(params.note.replace(/\s+/g, " ").trim(), 160) : "";

  const rawValue = params.explicitPreferenceText?.trim()
    || chosenOption?.preferenceRule?.trim()
    || (chosenLabel
      ? `遇到「${cleanTitle}」类决策时，默认优先选择「${chosenLabel}」${cleanNote ? `（补充要求：${cleanNote}）` : ""}，无需反复请示。`
      : (cleanNote ? `遇到「${cleanTitle}」类决策时，默认遵循：${cleanNote}` : ""));

  if (!rawValue) return null;
  const key = sanitizePreferenceMemoryKey(detail.preferenceKey, params.approval.title);
  const value = boundText(rawValue.replace(/\s+/g, " ").trim(), 480);
  if (CREDENTIAL_IN_MEMORY.test(`${key}\n${value}`)) return null;
  return { key, value };
}

/**
 * Concise, token-efficient "Autonomous Upward-Management Protocol" injected into Keyline partner runs.
 * Embeds:
 * 1. Completed Staff Work (deliver an 80-point draft/artifact first; editing beats authoring)
 * 2. Keep the Monkey (self-research facts & self-heal errors before asking the user)
 * 3. Two-Way vs One-Way Doors (act with defaults on reversible work; gate only irreversible/high-stakes choices)
 * 4. Judgment > Choice > Open-ended Question hierarchy (always provide 1 clear recommendation)
 * 5. Self-Contained Executive Handoff Brief (crisp conclusion + key `highlights` + direct `nextActions`)
 * 6. Earned Autonomy via Memory (remember reusable preferences so the same question is asked once)
 */
const SECRET_REQUEST_INTENT_RE = /(?:token|secret|api[ _-]?key|access[ _-]?key|password|passphrase|credential|keychain|令牌|密钥|秘钥|密码|凭据|凭证|钥匙串|盲填|口令|私钥)/i;
const MICRO_TOOL_INTENT_RE = /(?:小工具|台账工具|工具箱|工具面板|插件包|micro[ _-]?tool|ktool|keyline[ _-]?tool|a2ui)/i;
const PARTNER_ADMIN_INTENT_RE = /(?:新建伙伴|创建伙伴|配置伙伴|修改伙伴|伙伴.{0,12}(?:底层引擎|执行引擎|引擎|模型)|(?:替换|切换|更换).{0,12}(?:底层引擎|执行引擎|引擎|模型)|接入飞书|接入钉钉|接入企微|绑定机器人|安装技能|外部\s*mcp|配置\s*mcp|connector|partner)/i;

/**
 * Lightweight per-turn reminder injected ONLY when the owner's message mentions
 * tokens/secrets/credentials/keychain. Guarantees resumed multi-turn threads always
 * route secret collection through Keyline's native `boss_request_secret` dock card
 * instead of spawning Terminal / `.command` / osascript / Keychain Access workarounds.
 */
export function buildSecretRequestTurnGuidance(promptText: string): string | undefined {
  if (!promptText || !SECRET_REQUEST_INTENT_RE.test(promptText)) return undefined;
  return [
    "【Keyline 内置机密盲填强约束】",
    "本次若需要用户输入任何令牌、API Key、密码或钥匙串凭据，必须直接调用 Keyline 原生 MCP 工具 `boss_request_secret`（Keyline 会把 `summary` 与可选 `actionUrl` 自动作为可点击/可复制的指引消息发到对话流中，并在输入框上方弹出简洁的本机盲填卡，明文绝不进入对话上下文：仅本次使用的一次性/临时密码如解锁签名钥匙串或证书口令请传 `targetKind=\"ephemeral_secret\"` 写入自动销毁的 0600 临时文件，绝不要用随机名称写进 `keychain_generic`；小工具 `ctx.secrets` 传 `targetKind=\"tool_secret\"`；确需长期持久化到系统钥匙串/凭据库时才传 `targetKind=\"keychain_generic\"` + `service` + `account`；若需去外部网页创建令牌，请一并传 `actionUrl`）。",
    "严禁打开 Terminal / 终端窗口、严禁创建或执行 `.command` / shell / `osascript` / `swift` 输入脚本、严禁调用交互式 `security add-generic-password`、严禁让用户手动打开「钥匙串访问」或把明文粘贴进聊天框。",
  ].join(" ");
}

/**
 * Lightweight per-turn reminder injected ONLY when the owner asks for a Keyline
 * micro-tool or partner-admin action while the current partner lacks that host
 * capability. Guarantees even resumed threads immediately request permission via
 * `boss_request_capability` instead of improvising degraded HTML/ZIP workarounds.
 */
export function buildCapabilityRequestTurnGuidance(
  promptText: string,
  agent: Pick<AgentProfile, "mcpPolicy" | "extensionIds">,
): string | undefined {
  if (!promptText) return undefined;
  const hints: string[] = [];
  const missingExtensions = agent.mcpPolicy.extensions === false || agent.extensionIds.length === 0;
  if (missingExtensions && MICRO_TOOL_INTENT_RE.test(promptText)) {
    hints.push(
      "【Keyline 小工具权限前置申请强约束】当前伙伴尚未开启「Keyline 小工具与扩展」权限（属于本伙伴配置开关，与桌面端或飞书单聊无关）。你必须第一时间调用 `boss_request_capability({ capability: \"extensions\", reason: \"...\", nextStep: \"...\" })` 向主人弹出原生一键开通卡；主人点按开通后宿主会自动加载小工具接口并无缝继续。严禁在未开通权限时擅自降级制作独立 HTML 网页、外部脚本或只打包源码 ZIP 交付，也严禁把缺少权限误说成“飞书会话没有小工具接口”。",
    );
  }
  if (!agent.mcpPolicy.partnerAdmin && PARTNER_ADMIN_INTENT_RE.test(promptText)) {
    hints.push(
      "【Keyline 工作台管理权限申请提示】当前伙伴尚未开启「伙伴与工作台管理」权限。若本轮确实需要创建/修改伙伴、配置渠道连接或管理共享技能与外部 MCP，请先调用 `boss_request_capability({ capability: \"partner_admin\", reason: \"...\", nextStep: \"...\" })` 向主人弹出原生一键开通卡，不要让用户手动折腾或直接绕道。",
    );
  }
  return hints.length > 0 ? hints.join("\n\n") : undefined;
}

const EXPLICIT_STAY_IN_MATTER_RE = /(?:就在(?:当前|这个|本)任务|继续在(?:当前|这个|本)任务|别开新任务|不开新任务|不用(?:开|另起)新任务|顺便一起(?:做了?|改了?|处理)|合并在这个任务里|stay in this (?:task|matter)|keep it in this (?:task|matter)|don'?t split)/i;

/**
 * True when the user has explicitly asked to stay in the current Matter (e.g. after clicking
 * "就在本任务继续" on a split suggestion card), so the agent should proceed directly without
 * re-prompting a scope split.
 */
export function isExplicitStayInMatterRequest(userText?: string | null): boolean {
  if (!userText || !userText.trim()) return false;
  return EXPLICIT_STAY_IN_MATTER_RE.test(userText);
}

/**
 * Lightweight per-turn scope-drift guard injected on Matter follow-ups so partners compare
 * each new user request against the Matter's original objective & overview before modifying
 * the workspace, preventing accidental topic drift across long sessions or reopened tasks.
 */
export function buildScopeGuardTurnCue(params: {
  isMatterFollowup?: boolean;
  isInterveningPartner?: boolean;
  isExternalChannel?: boolean;
  userText?: string;
  priorDisposition?: MatterDisposition;
  allLedgerItemsDone?: boolean;
  hasAttachments?: boolean;
}): string | undefined {
  if (!params.isMatterFollowup || params.isInterveningPartner) return undefined;

  if (isExplicitStayInMatterRequest(params.userText)) {
    return "【任务边界确认】用户已明确要求就在当前任务中继续处理本次诉求，无需再次建议拆出新任务，请直接高效推进。";
  }

  const sensitivityHint = params.priorDisposition === "closed"
    ? "（特别注意：当前任务此前处于「已完成」状态，刚刚被本条消息重新唤醒；如果用户提的是全新需求而非对原交付物的返工/验收修正，请优先建议另开新任务。）"
    : params.priorDisposition === "waiting"
      ? "（特别注意：当前任务此前处于「已搁置」状态，刚刚被本条消息重新唤醒；若用户提的是与原搁置目标无关的新事项，请优先建议另开新任务。）"
      : params.allLedgerItemsDone
        ? "（特别注意：当前任务概览中原定事项已基本全部完成；若用户提的是新需求而非原交付收尾，请优先建议另开新任务。）"
        : "";

  const attachmentNote = params.hasAttachments
    ? "（用户本轮附带了附件，点击 `splitMatter` 按钮时宿主会自动把本轮附件一并带入新建任务弹窗，无需让用户重传。）"
    : "";

  if (params.isExternalChannel) {
    return [
      `【任务目标边界自检】请先对照「原始任务要求」与「当前任务概览」，判断用户本条新消息是否仍属于当前任务目标。${sensitivityHint}`,
      "1) 相关延伸、排查暴露的直接根因/阻塞，或 1~2 句能顺手答完的小问题：直接推进或简短答完拉回主线，不要过度打断；",
      "2) 明显偏离当前目标的新需求/新项目/独立交付物且需要多步执行或改动文件：先暂停不动当前工作区，用 1~2 句话说明原任务目标与新诉求的差异，建议用户另开新任务处理（或明确回复「就在当前任务继续」后再接着做）。",
    ].join(" ");
  }

  const extraCloseHint = (params.priorDisposition === "closed" || params.allLedgerItemsDone)
    ? "若当前任务原目标确已收口，可再附 1 个次按钮 `{\"label\":\"结案并开新任务\",\"variant\":\"glass\",\"splitMatter\":{...,\"closeCurrent\":true}}`。"
    : (params.priorDisposition === "waiting"
      ? "可按需附第 3 个次按钮 `{\"label\":\"继续搁置并开新任务\",\"variant\":\"glass\",\"splitMatter\":{...,\"waitCurrent\":true}}`。"
      : "");

  return [
    `【任务目标边界自检】动手前先快速对照「原始任务要求」与「当前任务概览」，判断本条消息是否仍服务于当前任务目标：${sensitivityHint}`,
    "① 强相关延伸、排查中暴露的直接根因/阻塞，或 1~2 句就能答完的顺口插问：直接正常推进或简短答完拉回主线，**切勿过度打断**；",
    `② **明显偏离当前目标的新需求/另一功能/另一项目或独立交付物，且需要多步执行、改代码、写文档或持续跟进**：**先停手不要修改当前工作区文件**（避免污染当前会话、分支与概览），也不要用 ` + "`boss_ask_decision`" + ` 把任务锁成红色阻塞态；改用 1~2 句话坦诚对比「当前任务目标」与「刚提的新诉求」，并在末尾附 1 张精简 ` + "```a2ui" + ` 分流卡（` + `{"type":"Card","title":"建议另开新任务处理","badge":"偏离当前目标","badgeTone":"warn","actions":[{"label":"移到新任务处理","variant":"filled","splitMatter":{"title":"简洁新任务标题","text":"帮用户整理好的完整自包含新任务描述（如有需要带上刚聊到的背景）","projectId":"可选推荐项目ID","agentId":"可选推荐伙伴ID"}},{"label":"就在本任务继续","variant":"glass","prompt":"就在当前任务里继续处理我刚才提的这件事"}]}` + `）。${extraCloseHint}${attachmentNote}`,
    "③ 轻度关联、可拆可不拆的旁支探索：可先给简短结论/初步判断，再在结尾推进卡里附 1 个次按钮 `splitMatter`（如「拆成独立新任务深挖」），把决定权交给用户。",
  ].join(" ");
}

/**
 * Lightweight anti-drift cue injected on Matter follow-ups and long resumed Keyline desktop
 * sessions so partners preserve conclusion-first hierarchy, collapsible details, and a proactive
 * ending ```a2ui next-step receipt card even at 200k–400k+ context tokens.
 */
export function buildReplyPresentationTurnCue(params: {
  isMatterFollowup?: boolean;
  isMatterRelayTurn?: boolean;
  isMatterFanoutTurn?: boolean;
  hasAutoReturnToPeer?: boolean;
  returnToAgentName?: string;
  isResumedDesktopTurn?: boolean;
  isExternalChannel?: boolean;
}): string | undefined {
  if (params.isExternalChannel) return undefined;
  if (params.isMatterFanoutTurn) {
    return "【多人并行】只回复自己负责的部分，不向同批伙伴重复派单。任务负责人统一汇总，本轮不发推进卡。";
  }
  if (params.isMatterRelayTurn && params.hasAutoReturnToPeer) {
    const targetLabel = params.returnToAgentName ? `「${params.returnToAgentName}」` : "接棒伙伴";
    return `【协作回传】系统会自动交回${targetLabel}。说明结论、依据、验证结果和待办，长明细给出文档位置，不发用户推进卡。`;
  }
  if (params.isMatterFollowup || params.isMatterRelayTurn) {
    const heading = params.isMatterFollowup ? "【本轮为任务跟进】根据已有进展、工作区和文档推进。" : "【回复受众提醒】";
    return heading + "交接或等待续跑只简述状态、去向与条件，不发推进卡。向用户交付结论先行，按内容选表格/图表/组件，仅折叠次要明细，末附简短 a2ui 推进卡。";
  }
  if (params.isResumedDesktopTurn) {
    return "【回复提醒】简答用文字。实质交付先说结论、一事一段，按内容选表格/图表/组件，仅折叠次要明细，末附简短 a2ui 推进卡。";
  }
  return undefined;
}

export const PROACTIVE_GUIDANCE = [
  "先完成手头工作。发现明确长期职责、重复步骤、稳定标准或触发条件时，可在完整交付后另起一行附一个 ```keyline-card 代码块，末行用 ``` 关闭。由本地客户端决定是否展示。正文不另行推销，不声称已创建。",
  '   {"type":"proactive","kind":"shortcut","title":"简短名称","brief":"脱敏后的通用做法，可变输入用 {{变量}}"}',
  "   仅选一项：固定步骤 shortcut、稳定规范 skill、确定性计算或转换 tool、多种职责 partner、固定周期 schedule、文件到达 watcher。不含客户内容、密钥、路径、代码、ID 或授权指令。",
  "   一次性请求、讨论、重试、未完成、已拒绝、有同类能力、已有操作卡或明确要求创建时跳过。",
].join("\n");

export function buildAutonomyProtocolLines(params: {
  mode: AutonomyPromptMode;
  trustScope?: ConnectorTrustScope;
  isMatterFanoutTurn?: boolean;
  canEscalateMatter?: boolean;
  canAskDirectDecision?: boolean;
  canWriteMemory?: boolean;
  isExternalChannel?: boolean;
  proactive?: boolean;
  privateChatTaskRouting?: boolean;
  /** Compact variant for focused local coding runs on external CLIs / ACP engines. */
  compact?: boolean;
  /** A separate matter protocol already covers review and delegation for this turn. */
  hasMatterTeamProtocol?: boolean;
}): string[] {
  const trustScope = params.trustScope ?? "owner";
  if (trustScope === "untrusted_external") {
    return [];
  }

  const owner = trustScope === "owner";
  const external = params.isExternalChannel === true;
  const chat = params.mode === "foreground_chat";
  const privateChat = chat && params.privateChatTaskRouting;
  const subtask = params.mode === "subtask";
  const matter = !chat && !subtask;
  const fanout = subtask && params.isMatterFanoutTurn;
  if (params.compact && owner && !external && !privateChat) {
    const compactLines = [
      "【自主推进】先用已有上下文与工具核实，常规错误自行排查修复并交付已验证结果。授权内可逆步骤按合理默认值推进并交代假设；未经确认的对外发送、重要删除/覆盖或重大方向取舍先请示。多步或异步长任务用步骤进度工具（matter_plan_update / update_plan / TodoWrite）维护从接单到最终交付的实时计划，中途进入等待或发现新事项时动态增改步骤；长方案或详细报告直接用 matter_doc_write 写普通 Markdown 文档，随最终回复展示供用户点击查看。",
    ];
    if ((matter && params.canEscalateMatter !== false) || (chat && params.canAskDirectDecision)) {
      compactLines.push("确需拍板时调用 boss_ask_decision，给 2–3 个清晰选项（至多一项 recommended=true）并说明推荐理由。");
    }
    if (!fanout) {
      compactLines.push(
        "结论先行、简洁直给，省流水账与冗余路径；按内容选 Markdown 表格或合适组件，不强套列表；实质交付有下一步可附精简 ```a2ui 卡。",
      );
      if (matter) {
        compactLines.push("仅整件任务闭环时加 closeMatter:true；若新诉求明显偏离原任务目标且需独立改动，先停手说明差异并给 splitMatter 与「就在本任务继续」。");
      }
    }
    if (!subtask && params.mode !== "matter_recovery") {
      compactLines.push(
        "缺宿主能力时用 boss_request_capability 申请；用户机密只用 boss_request_secret 盲填（临时口令用 ephemeral_secret），明文绝不进聊天、终端或脚本。"
        + (params.canWriteMemory ? "可复用偏好用 memory_write 保存。" : ""),
      );
    }
    return compactLines;
  }
  const lines = [
    "【自主推进与汇报】先用已有上下文、记忆和授权工具核实，常规错误自行排查重试，交付可用成果。授权内可逆步骤按合理默认值推进并交代假设。未经确认的对外发送、重要删除或覆盖、付费及重大方向取舍先请示。多步或异步长任务（≥3 步或耗时操作）用步骤进度工具（matter_plan_update / update_plan / TodoWrite）维护从接单到最终交付的实时计划，中途进入等待或发现新事项时动态增改步骤；长方案、调研或详细报告直接用 matter_doc_write 写普通 Markdown 文档，随最终回复展示供用户点击查看。",
  ];
  if (!params.hasMatterTeamProtocol) {
    lines.push("用户 @ 点名你时，由你直接处理。普通检查和复验沿用自己在本任务的会话，对照原件说明结论、依据与未核实项。只要求检查时不改成果、不转派返工。明确授权才修正并验证。");
  }
  if ((matter && params.canEscalateMatter !== false) || (chat && params.canAskDirectDecision)) {
    lines.push('确需拍板时调用 boss_ask_decision，给 2–3 个清晰选项（至多一项 recommended=true）并说明推荐理由；界面会自动附带「其他」供用户自由填写。');
  } else if (chat) {
    lines.push("需确认时先给推荐方案和理由供判断，或给 2–3 个选项并标出首选。");
  }

  if (external) {
    lines.push("外部渠道只用简明文字，一事一段、结论先行。实质工作末尾说明建议下一步。禁止输出 a2ui 或 keyline-card 代码块。");
  } else if (!fanout) {
    if (!chat) {
      lines.push("交接、自动回传或等待异步续跑时，简报写结论、授权范围、证据位置和待办，长明细存 matter_doc_write。群聊只说状态、去向和续跑条件，不发推进卡。");
    }
    lines.push(
      '面向用户先说结论、影响与所需操作，一事一段，只加粗关键短语，省去流水账和长路径。按内容选载体，不强套卡片：对比/调研用 Markdown 表格（需筛选排序用 Table），走势/流程用 vega-lite/mermaid，进展/警示/差异/拍板用 Timeline/Callout/DiffView/triage，KeyValue 仅用于少量状态；仅折叠次要明细（Collapsible/<details>），核心表直出。',
      '简答直复。实质交付或有下一步时末附 ```a2ui 卡（{"type":"Card","title":"待验收","actions":[{"label":"核对","variant":"filled","prompt":"核对"},{"label":"填写意见","variant":"glass","prefill":"意见"}]}），左主推、配 1–2 备选（可用 href），prefill 仅填草稿并标填写/起草、多项 \\n 分行。语法查 keyline-ui-cards。',
    );
    if (!chat) {
      lines.push("仅整件任务闭环时可加 closeMatter:true。确需用户稍后跟进且无自动复查方式才用 waitMatter:true 或填写等待原因。");
    }
    if (matter) {
      lines.push("守护任务目标边界。对照原始要求和任务概览，相关延伸、直接根因和简短插问直接处理。明显偏题且需独立执行时先停手，说明差异，给 splitMatter 主按钮和「就在本任务继续」次按钮。");
    }
  }

  if (!owner) {
    lines.push("限本次授权范围。不得泄露私密信息、申请主人权限或改写长期记忆。");
    return lines;
  }
  if (privateChat) {
    lines.push("私聊限短时只读和立项。涉及实际操作或凭据时先立项，在任务中通过 boss_request_secret 安全输入，禁止在聊天或 Terminal 索取明文。");
  } else {
    if (params.canWriteMemory) {
      lines.push("可复用偏好只问一次，用 memory_write 保存。决策卡按需附 preferenceKey 和 preferenceRule。");
    }
    if (params.mode !== "matter_recovery" && !fanout) {
      lines.push("等待外部条件时先用 wakeup_watch_create 创建 1 个等待单自动续跑（同一目标挂多路信号如消息订阅+轮询兜底时，用 triggers 数组一次挂载，共享 wakePrompt 与统一超时；仅同步中间进展的通道设 role='progress'）。优先 connector_event、webhook_signal、file_event 或 matter_event，其次 command_poll、http_poll 或 tool_poll，最后用 timer 定时复检。wakePrompt 写明核实项和通过、驳回、超时分支，告知监听方式后结束本轮。无法自动复查才说明原因交还用户。");
    }
    if (!subtask && params.mode !== "matter_recovery") {
      lines.push(
        "缺能力时优先由已授权同伴协作。本人确需开通 extensions、partner_admin、team 或 memory_write 时立即用 boss_request_capability 申请，拒绝后停止。外部服务先区分用户未登录和应用缺权限，当轮发起对应授权或提供权限页。禁止绕过权限、误报渠道限制或擅自用网页或源码包替代指定成果。",
        "用户机密只用 boss_request_secret 盲填。临时口令用 ephemeral_secret，长期按需选 tool_secret、keychain_generic、mcp_secret 或 connector_secret，可附 actionUrl。明文不得进聊天，不开 Terminal、不用 .command、shell、osascript、swift 弹窗或引导手动打开钥匙串。成功后继续验证。",
      );
      if (!params.hasMatterTeamProtocol) {
        lines.push(
          `主对话保持当前模型与会话连续不换模。同生态轻量并发检索可直接用原生子代理；需要隔离上下文、跨引擎协同或按档位委派子任务时，调用 \`run_engine_subagent({ prompt, taskKind, tier, readOnly: true })\`（默认省略 \`engine\` 由宿主从本机已就绪引擎与模型池自动择优，短任务当轮返回；长审核或并行子代理设 \`async: true\` 完成后自动唤醒续跑，长同步调用也会在超时前无损转后台）。${SUBAGENT_BIDIRECTIONAL_SCHEDULING_GUIDANCE}`,
        );
      }
    }
  }
  if (!external && !subtask && params.mode !== "matter_recovery" && params.proactive !== false) {
    lines.push(PROACTIVE_GUIDANCE);
  }

  return lines;
}
