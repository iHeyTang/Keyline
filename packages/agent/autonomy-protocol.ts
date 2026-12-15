import { createHash } from "node:crypto";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  boundText,
  type AgentProfile,
  type ApprovalRequest,
  type ConnectorTrustScope,
  type DecisionOption,
  type DecisionQuestionKind,
  type DecisionReversibility,
} from "./protocol.ts";

export type AutonomyPromptMode =
  | "foreground_chat"
  | "matter_owner"
  | "matter_followup"
  | "matter_recovery"
  | "subtask";

const VALID_QUESTION_KINDS = new Set<DecisionQuestionKind>(["judgment", "choice", "input"]);
const VALID_REVERSIBILITIES = new Set<DecisionReversibility>(["two_way", "one_way"]);

export function isDecisionQuestionKind(raw: unknown): raw is DecisionQuestionKind {
  return typeof raw === "string" && VALID_QUESTION_KINDS.has(raw as DecisionQuestionKind);
}

export function isDecisionReversibility(raw: unknown): raw is DecisionReversibility {
  return typeof raw === "string" && VALID_REVERSIBILITIES.has(raw as DecisionReversibility);
}

function isDestructiveLikeOption(opt: Pick<DecisionOption, "id" | "tone">): boolean {
  return opt.tone === "destructive" || opt.id === "reject" || opt.id === "cancel" || opt.id === "decline";
}

/**
 * Normalize decision card options according to the upward-management rubric:
 * - Preserves `recommended` and `preferenceRule` metadata.
 * - Guarantees at most 1 non-destructive option is marked `recommended`.
 * - Promotes the recommended option's tone to `primary` unless destructive.
 * - Synthesizes clean binary judgment options if `questionKind === "judgment"` and options are omitted.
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

  for (const item of input.slice(0, 8)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 64) : "";
    const label = typeof obj.label === "string" && obj.label.trim() ? boundText(obj.label.trim(), 120) : "";
    if (!id || !label || seenIds.has(id)) continue;
    seenIds.add(id);

    const description = typeof obj.description === "string" && obj.description.trim()
      ? boundText(obj.description.replace(/\s+/g, " ").trim(), 320)
      : undefined;
    const rawTone = obj.tone === "primary" || obj.tone === "destructive" || obj.tone === "default"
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
    if (opts?.questionKind === "judgment") {
      return [
        {
          id: "approve_recommended",
          label: "同意推荐方案",
          description: "按伙伴给出的默认建议直接推进",
          tone: "primary",
          recommended: true,
        },
        {
          id: "reject",
          label: "暂不采用",
          description: "先不执行，由我补充调整方向",
          tone: "destructive",
        },
      ];
    }
    return [];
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
  const chosenOption = params.chosenOptionId
    ? params.approval.options?.find((o) => o.id === params.chosenOptionId)
    : undefined;
  const chosenLabel = params.chosenLabel?.trim() || chosenOption?.label?.trim() || "";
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
const MICRO_TOOL_INTENT_RE = /(?:小工具|微工具|台账工具|工具箱|工具面板|插件包|micro[ _-]?tool|kltool|keyline[ _-]?tool|a2ui)/i;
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
    "本次若需要用户输入任何令牌、API Key、密码或钥匙串凭据，必须直接调用 Keyline 原生 MCP 工具 `boss_request_secret`（Keyline 会把 `summary` 与可选 `actionUrl` 自动作为可点击/可复制的指引消息发到对话流中，并在输入框上方弹出简洁的本机加密盲填卡，由桌面宿主 Rust 直写系统钥匙串，明文绝不进入对话上下文；工具已使用 `ctx.secrets` 时传 `targetKind=\"tool_secret\"`，沿用既有系统钥匙串项时传 `targetKind=\"keychain_generic\"` + `service` + `account`；若需去外部网页创建令牌，请一并传 `actionUrl`）。",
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
      "【Keyline 微工具权限前置申请强约束】当前伙伴尚未开启「Keyline 微工具与扩展」权限（属于本伙伴配置开关，与桌面端或飞书单聊无关）。你必须第一时间调用 `boss_request_capability({ capability: \"extensions\", reason: \"...\", nextStep: \"...\" })` 向主人弹出原生一键开通卡；主人点按开通后宿主会自动加载微工具接口并无缝继续。严禁在未开通权限时擅自降级制作独立 HTML 网页、外部脚本或只打包源码 ZIP 交付，也严禁把缺少权限误说成“飞书会话没有微工具接口”。",
    );
  }
  if (!agent.mcpPolicy.partnerAdmin && PARTNER_ADMIN_INTENT_RE.test(promptText)) {
    hints.push(
      "【Keyline 工作台管理权限申请提示】当前伙伴尚未开启「伙伴与工作台管理」权限。若本轮确实需要创建/修改伙伴、配置渠道连接或管理共享技能与外部 MCP，请先调用 `boss_request_capability({ capability: \"partner_admin\", reason: \"...\", nextStep: \"...\" })` 向主人弹出原生一键开通卡，不要让用户手动折腾或直接绕道。",
    );
  }
  return hints.length > 0 ? hints.join("\n\n") : undefined;
}

export function buildAutonomyProtocolLines(params: {
  mode: AutonomyPromptMode;
  trustScope?: ConnectorTrustScope;
  canEscalateMatter?: boolean;
  canAskDirectDecision?: boolean;
  canWriteMemory?: boolean;
}): string[] {
  const trustScope = params.trustScope ?? "owner";
  if (trustScope === "untrusted_external") {
    return [];
  }

  const lines: string[] = [
    "【自主推进与向上汇报准则（减少用户思考负担）】",
    "1. 完整幕僚作业：先自己查证事实、权衡方案并产出可落地的完整成品或 80 分初稿，不要把半成品和空白问答题丢给用户；让用户“基于初稿微调/签字”远比“从零回答”省力。",
    "2. 别把问题反弹给用户：凡是能从工作区文件、历史上下文、长期记忆或绑定工具里查出来的事实，绝不向用户发问；遇到常规步骤报错先自行排查重试。但绝不可因缺少 Keyline 宿主权限而擅自降级交付形态（例如用户要 Keyline 小工具，绝不能私自改做独立 HTML 网页或只丢源码压缩包），缺权限应第一时间按原生流程向主人申请开通。",
    "3. 双向门先推进，单向门再请示：可逆操作（只读分析、起草文档、本地分支/沙盒改动、常规实现）按最合理默认方案直接推进；只有不可逆或高影响动作（对外发送、删除/覆盖重要数据、真实费用、核心方向重大取舍）才停下来请示。",
  ];

  if (params.mode === "matter_owner" || params.mode === "matter_followup" || params.mode === "matter_recovery") {
    if (params.canEscalateMatter !== false) {
      lines.push(
        "4. 必须请示时遵循「判断题 > 选择题 > 问答题」：调用 `team_escalate_to_boss` 时，优先出判断题（`questionKind=\"judgment\"`，给出唯一推荐方案与一句理由），其次出带推荐项的选择题（`questionKind=\"choice\"`，2~3 个互斥选项，为唯一首选标记 `recommended=true` 与取舍说明），极少出开放问答题（`questionKind=\"input\"`）。",
      );
    }
    lines.push(
      "5. 用最终回复本身完成清晰回执（按需使用内联 `a2ui`）：不要依赖宿主拼装底部尾卡。简单一句话结论直接文字回复即可；当交付包含关键指标、状态/阻塞说明、下一步可执行动作（打开链接/微工具/文档、一键继续推进、预填指令或轻量参数确认），或整件任务已彻底收尾且适合提供一键结案入口时，可在回复末尾附 1 个精简的 ```a2ui JSON 交互卡片（同一排按钮最多 1 个主按钮 `variant:\"filled\"` 且排在最前，其余用 `variant:\"glass\"`；仅当整件任务确已闭环无遗留时，才可按实际情况选用 `{\"name\":\"close_matter\"}` 放一个「确认完成」按钮，不要盲目每轮都放）。多对象评估/排查（≥4 项）或结构化对比时，可使用 `a2ui`（`Card`/`KeyValue`/`Table`/`Timeline`/`Progress`）或 `keyline-card`（`summary`/`triage`/`table`）降低阅读负担，长篇逐项证据写入 `matter_doc_write` 即可，勿再重复导出同名 `.md` 附件。",
    );
  } else if (params.mode === "foreground_chat") {
    if (params.canAskDirectDecision) {
      lines.push(
        "4. 需要拍板时遵循「判断题 > 选择题 > 问答题」：轻量闲聊直接自然回复；若在推进工作时确实遇到必须用户拍板的不可逆动作或重大方向分歧，优先调用 `boss_ask_decision` 弹出结构化判断/选择卡（标明 `questionKind`、`recommendation` 和唯一 `recommended=true` 推荐项），让用户一键拍板而不是手打长回复；若仅是可逆小偏好，直接按默认方案推进并用一句话附带说明“我默认按 X 处理，如需改为 Y 随时告诉我”。",
      );
    } else {
      lines.push(
        "4. 沟通遵循「判断题 > 选择题 > 问答题」：需要确认方向时先亮明 1 个推荐方案与理由让用户做判断，或收敛为 2~3 个带推荐标记的选项，避免抛出一串开放问答题；可逆细节直接按默认方案推进并用一句话说明默认假设。",
      );
    }
    lines.push(
      "5. 必要时用内联 `a2ui` 完善回执：简单问答直接文字回复；若结果包含可一键跳转的链接/工具、后续可执行动作按钮或结构化对比，可在回复末尾附 1 个精简的 ```a2ui JSON 交互卡片（同排最多 1 个主按钮 `variant:\"filled\"` 居左，其余用 `variant:\"glass\"`）。",
    );
  } else if (params.mode === "subtask") {
    lines.push(
      "4. 专注把当前子步骤做深做透：遇小歧义先按行业常规/上下文合理假设推进，并在交付结论中显式列出你的默认假设与未覆盖边界，由牵头负责人统一汇总。",
    );
  }

  if (params.canWriteMemory && trustScope === "owner") {
    lines.push(
      `${lines.length}. 同类偏好只问一次：用户一旦表达了可复用的工作习惯、格式偏好或决策原则，及时调用 \`memory_propose\` 记住；发起可复用的决策卡时尽量附上 \`preferenceKey\` 与各选项的 \`preferenceRule\`，方便用户勾选“记住此偏好”后下次免问。`,
    );
  }

  if (
    trustScope === "owner"
    && (params.mode === "foreground_chat" || params.mode === "matter_owner" || params.mode === "matter_followup")
  ) {
    lines.push(
      `${lines.length}. 缺 Keyline 宿主权限时必须先弹卡要权限（严禁擅自降级替代）：当用户的明确需求需要你尚未开通的 Keyline 宿主能力（微工具与扩展 \`extensions\`、伙伴与工作台管理 \`partner_admin\`、团队协作 \`team\`、长期记忆写入 \`memory_write\`）时，必须第一时间调用 \`boss_request_capability\` 向主人弹出原生一键开通卡（桌面端与飞书主人单聊均可一键开通，开通后系统自动加载新接口无缝续跑）。严禁在没权限时先花费时间自造降级替代品（如用独立 HTML 网页或源码 ZIP 冒充 Keyline 小工具），也严禁把伙伴权限未开误归咎为“飞书/当前会话缺少接口”；若主人拒绝开通，简短说明受限原因并停止，不要擅自绕道。`,
    );
    lines.push(
      `${lines.length}. 机密凭据必须走内置「盲填卡」：凡是需要用户录入令牌、API Key、密码或系统钥匙串凭据，必须直接调用 Keyline MCP 工具 \`boss_request_secret\`（Keyline 会把 \`summary\` / \`actionUrl\` 自动发到对话流中方便用户点开外链和复制步骤，并在输入框上方弹出精简的本机安全密码框，支持 \`tool_secret\` / \`keychain_generic\` / \`mcp_secret\` / \`connector_secret\`），由桌面宿主直写系统钥匙串且明文绝不进入对话上下文；写入成功后直接继续下一步验证。严禁打开 Terminal 终端、严禁生成/运行 \`.command\` / shell / \`osascript\` / \`swift\` 弹窗脚本、严禁引导用户手动开「钥匙串访问」或把明文粘贴进聊天里。`,
    );
    lines.push(
      `${lines.length}. 复核与检查必须走「无污染独立上下文」：无论用户针对的是方案、文档、报告、调研、文案、数据还是代码，只要用户提出复核、检查、核验、挑刺或 \`/review\` 诉求，严禁在已被当前对话和既有推理污染的上下文里“自己查自己”；应优先调用 Keyline MCP 工具 \`independent_verify\`，仅传入客观的原始目标（\`objective\`）、待核验成果/文档/文件路径（\`deliverable\` / \`documentIds\` / \`targetPaths\`）与关注点（\`focusPoints\`），在全新空白会话的严格只读上下文中独立核查。无论沿用当前伙伴与引擎，还是按用户要求指定其他伙伴（\`reviewerAgentId\`）或其他引擎（\`reviewerProviderId\`），都由该工具隔离上下文并只返回客观意见；除非用户明确要求“检查并顺手修改”，否则只如实汇报复核结果，不擅自改写已有成果。`,
    );
    lines.push(
      `${lines.length}. 主动识别可沉淀能力（宁缺毋滥，不要每轮都推）：一次性问答或偶发排障无需提议；只有当你真正发现这次工作具备高复用价值时，才在回复末尾顺手附 1 张 \`\`\`keyline-card JSON 建议卡，用大白话说明好处（禁用“0 Token”等内部术语），让用户一键决定要不要沉淀：`,
      `   - 适合做成独立小工具（确定性转换/校验/查询/批处理）：\`{"type":"micro_tool","title":"...","reason":"一句话说明做成工具后省什么事","brief":"工具输入、处理逻辑与输出说明"}\``,
      `   - 适合固化为常用流程（以后会反复按固定步骤执行的任务模板，可变项用 \`{{变量}}\` 表示）：\`{"type":"playbook","title":"...","slashSlug":"...","reason":"一句话说明固化后怎么复用","prompt":"可直接复用的提示词模板"}\``,
      `   - 适合按固定周期自动巡检/汇报：\`{"type":"schedule","title":"...","cadence":"daily","time":"09:00","reason":"...","text":"..."}\``,
    );
  }

  return lines;
}
