import { stripAgentDirectives } from "./text-sanitize.ts";

export interface MatterTitleGeneratorContext {
  /** Raw user task prompt / brief. */
  text: string;
  /** Current placeholder title (e.g. first-line truncation). */
  placeholderTitle?: string;
  /** Optional attachment filenames (metadata only, no file contents). */
  attachmentNames?: readonly string[];
  /** Optional project name for disambiguation context. */
  projectName?: string;
  /** Optional first-turn assistant reply (used on post-turn fallback/refinement). */
  assistantReply?: string;
}

export type MatterTitleCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

export interface GenerateMatterTitleResult {
  ok: boolean;
  title?: string;
  skipped?: boolean;
  rawOutput?: string;
}

const MAX_CJK_TITLE_CHARS = 42;
const MAX_ASCII_TITLE_CHARS = 60;
const MAX_PROMPT_BODY_CHARS = 1_200;
const MAX_ASSISTANT_REPLY_CHARS = 1_000;

const GENERIC_PLACEHOLDER_PROMPTS = new Set([
  "请处理这张截图并交付完整结论。",
  "请处理这张截图并交付完整结论",
  "请基于这张截图与初步结果继续推进并交付完整结论。",
  "请基于这张截图与初步结果继续推进并交付完整结论",
  "请处理附带的文件或图片内容并交付结论。",
  "请处理附带的文件或图片内容并交付结论",
  "请提炼以下内容的核心要点、关键信息与可行动结论：",
  "请提炼以下内容的核心要点、关键信息与可行动结论",
  "请自动识别以下内容的语种，默认将其翻译为自然、准确、流畅的简体中文（除非明确指定其他目标语言）：",
  "请自动识别以下内容的语种，默认将其翻译为自然、准确、流畅的简体中文（除非明确指定其他目标语言）",
  "请分析处理以下内容并交付清晰结论：",
  "请分析处理以下内容并交付清晰结论",
]);

const GENERIC_TITLES = new Set([
  "skip",
  "无",
  "未知",
  "暂无",
  "无法生成",
  "新任务",
  "后台任务",
  "处理截图",
  "处理附件",
  "快捷任务",
  "桌宠投喂任务",
  "来自手机的新任务",
  "外部派发任务",
  "外部触发任务",
  "untitled",
  "new task",
  "task",
]);

const REFUSAL_PREFIX_RE = /^(?:抱歉|对不起|很抱歉|无法|不能|我无法|我不能|请提供|信息不足|sorry\b|i cannot\b|i can't\b|i am unable\b|unable to\b|error:|failed\b)/i;

const OPAQUE_ATTACHMENT_BASE_RE = /^(?:screenshot|screen[\s_-]?shot|img|image|photo|pic|picture|pasted(?:[\s_-]?image)?|clipboard|capture|snip|clip|file|attachment|document|untitled|scan|recording|video|audio|voice|wx_camera|mmexport|wechatimg|feishu|lark)?[\s_.-]*[0-9a-f-]{0,40}$/i;

const MICRO_TOOL_WRAPPER_RE = /^请严格遵循内置技能\s*`?keyline-micro-tools`?[\s\S]*?【工具需求】\s*/;

const COMPOSER_SKILL_DIRECTIVE_RE = /^请结合已启用技能[^\n]*\n+/;

function clipText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(text);
}

/**
 * Returns true when an attachment filename is generic/auto-generated (e.g. `screenshot-1765.png`,
 * `IMG_4821.PNG`, `image.png`, UUIDs) and does not carry meaningful topic information on its own.
 */
export function isOpaqueAttachmentName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  const dot = trimmed.lastIndexOf(".");
  const base = (dot > 0 ? trimmed.slice(0, dot) : trimmed).trim();
  if (!base) return true;
  if (hasCjk(base)) {
    const strippedCjk = base.replace(/^(?:截屏|截图|图片|照片|文件|附件|录音|录屏|未命名)[\s_.-]*[0-9年月日时分秒.:\s_-]*$/u, "");
    return strippedCjk.length === 0;
  }
  return OPAQUE_ATTACHMENT_BASE_RE.test(base);
}

/**
 * Condenses Keyline's internal wrapper boilerplate (e.g. micro-tool builder instructions)
 * while preserving the user's real goal so lightweight title models focus on the task itself.
 */
export function prepareMatterTitlePromptBody(raw: string): string {
  const stripped = stripAgentDirectives(raw).replace(/\r\n/g, "\n").trim();
  if (!stripped) return "";
  if (MICRO_TOOL_WRAPPER_RE.test(stripped)) {
    const req = stripped.replace(MICRO_TOOL_WRAPPER_RE, "").trim();
    return req ? `目标：制作 Keyline 本地小工具\n需求：${req}` : "目标：制作 Keyline 本地小工具";
  }
  return stripped.replace(COMPOSER_SKILL_DIRECTIVE_RE, "").trim();
}

function stripGenericWrappersForSubstantiveCheck(raw: string): string {
  let text = prepareMatterTitlePromptBody(raw);
  if (!text) return "";
  for (const phrase of GENERIC_PLACEHOLDER_PROMPTS) {
    if (text === phrase) return "";
    if (text.startsWith(phrase)) {
      text = text.slice(phrase.length).trim();
    }
  }
  // Remove trivial filler-only short phrases when checking whether creation context has a topic
  const compact = text
    .replace(/^(?:请|麻烦|帮我|帮忙|能不能|可以)?\s*(?:看一下|看看|处理一下|处理下|分析一下|分析下|总结一下|总结下|翻译一下|翻译下|整理一下|整理下)(?:这个|这张|这份|这些|一下|下)?(?:截图|图片|图|照片|文件|附件|内容)?[。！？!?.,\s]*$/u, "")
    .trim();
  return compact;
}

/**
 * Determines whether the task has enough textual context at creation time for a text-only
 * auxiliary model to generate a meaningful title immediately.
 *
 * Screenshot-only or opaque-attachment-only tasks return false so they don't burn a blind
 * creation call and instead auto-title right after the first turn completes with `assistantReply`.
 */
export function hasSufficientContextForCreationTitle(ctx: MatterTitleGeneratorContext): boolean {
  const substantive = stripGenericWrappersForSubstantiveCheck(ctx.text);
  const meaningfulChars = substantive.replace(/[\s\p{P}\p{S}]/gu, "");
  if (meaningfulChars.length >= 4) {
    return true;
  }
  const attachmentNames = (ctx.attachmentNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (attachmentNames.some((name) => !isOpaqueAttachmentName(name))) {
    return true;
  }
  return false;
}

export const MATTER_TITLE_SYSTEM_PROMPT = [
  "你是 Keyline 的任务标题提炼助手。请根据用户提交的任务说明，生成一个简洁、具体、一眼能看懂的任务标题。",
  "",
  "严格要求：",
  "1. 只输出一行最终标题纯文本，不要输出 JSON、Markdown、编号、引号、书名号或任何前缀/解释（禁止“标题：”等字样）。",
  "2. 紧扣用户的核心目标与动作，保留关键专有名词（仓库/产品/模块/文档名、报错关键词、具体数字等），去掉“帮我/请/麻烦/能不能/看一下”等口语填充词。",
  "3. 禁止编造原文未提及的项目名、产品名或细节；如果是制作小工具需求，标题应体现要做的具体工具主题。",
  "4. 语言与用户输入保持一致：中文或中英混排控制在 6–20 个字；纯英文控制在 3–8 个词（不超过 48 字符）。",
  "5. 标题末尾不要加句号、感叹号、问号、冒号或省略号。",
  "6. 如果输入信息确实完全空白或无法判断具体主题，只输出：SKIP",
].join("\n");

export function buildMatterTitleMessages(ctx: MatterTitleGeneratorContext): {
  systemPrompt: string;
  userPrompt: string;
} {
  const sections: string[] = [];
  if (ctx.projectName?.trim()) {
    sections.push(`所属项目（仅作背景参考，非必要不必重复项目名）：${clipText(ctx.projectName.trim(), 60)}`);
  }
  const body = prepareMatterTitlePromptBody(ctx.text);
  if (body) {
    sections.push(`任务说明：\n${clipText(body, MAX_PROMPT_BODY_CHARS)}`);
  }
  const attachments = (ctx.attachmentNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (attachments.length > 0) {
    sections.push(`附件文件：${attachments.slice(0, 6).join("、")}`);
  }
  if (ctx.assistantReply?.trim()) {
    const cleanReply = stripAgentDirectives(ctx.assistantReply).trim();
    if (cleanReply) {
      sections.push(`首轮处理摘要：\n${clipText(cleanReply, MAX_ASSISTANT_REPLY_CHARS)}`);
    }
  }
  if (sections.length === 0 && ctx.placeholderTitle?.trim()) {
    sections.push(`任务说明：\n${clipText(ctx.placeholderTitle.trim(), 200)}`);
  }
  sections.push("请直接输出一行简洁任务标题：");
  return {
    systemPrompt: MATTER_TITLE_SYSTEM_PROMPT,
    userPrompt: sections.join("\n\n"),
  };
}

function tryExtractTitleFromJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.title === "string" && parsed.title.trim()) {
      return parsed.title.trim();
    }
  } catch {
    // Not valid JSON; continue plain-text cleanup
  }
  return null;
}

function stripPairedWrappers(text: string): string {
  let curr = text.trim();
  const pairs: ReadonlyArray<[string, string]> = [
    ["**", "**"],
    ["__", "__"],
    ["\"", "\""],
    ["'", "'"],
    ["`", "`"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ["《", "》"],
    ["【", "】"],
  ];
  let changed = true;
  while (changed && curr.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (curr.startsWith(open) && curr.endsWith(close) && curr.length > open.length + close.length) {
        curr = curr.slice(open.length, curr.length - close.length).trim();
        changed = true;
      }
    }
  }
  return curr;
}

function boundGeneratedTitle(text: string): string {
  const maxLen = hasCjk(text) ? MAX_CJK_TITLE_CHARS : MAX_ASCII_TITLE_CHARS;
  if (text.length <= maxLen) return text;
  if (!hasCjk(text)) {
    const slice = text.slice(0, maxLen).trimEnd();
    const lastSpace = slice.lastIndexOf(" ");
    if (lastSpace >= Math.floor(maxLen * 0.6)) {
      return slice.slice(0, lastSpace).trimEnd();
    }
    return slice;
  }
  return text.slice(0, maxLen).trimEnd();
}

/**
 * Cleans and validates raw model output into a single crisp task title,
 * returning `null` if the output is empty, generic, skipped, or a refusal.
 */
export function sanitizeGeneratedMatterTitle(raw: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  // Strip any leaked reasoning tags (<think>...</think>) and internal directives
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, " ");
  const stripped = stripAgentDirectives(withoutThink).replace(/\r\n/g, "\n").trim();
  if (!stripped) return null;

  const unfenced = stripped
    .replace(/^```(?:json|text|txt|markdown|md)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();

  const jsonTitle = tryExtractTitleFromJson(unfenced);
  let candidate = jsonTitle ?? unfenced
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^```/.test(line)) ?? "";

  if (!candidate) return null;

  // Strip markdown heading/bullet prefixes and label prefixes like "标题：" / "Title:"
  candidate = candidate
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*•]\s+/, "")
    .replace(/^(?:任务标题|事项标题|标题|推荐标题|生成标题|task\s*title|title)\s*[:：]\s*/i, "")
    .trim();

  candidate = stripPairedWrappers(candidate);
  candidate = candidate.replace(/\s+/g, " ").trim();
  candidate = candidate.replace(/[。！？!?；;：:…]+$/u, "").trim();
  // Strip a single trailing ASCII period unless it looks like a filename/version
  if (candidate.endsWith(".") && !/\.[a-z0-9]{1,5}$/i.test(candidate)) {
    candidate = candidate.slice(0, -1).trim();
  }
  candidate = stripPairedWrappers(candidate);

  if (candidate.length < 2) return null;
  if (GENERIC_TITLES.has(candidate.toLowerCase())) return null;
  if (REFUSAL_PREFIX_RE.test(candidate)) return null;

  const bounded = boundGeneratedTitle(candidate).replace(/[。！？!?；;：:…]+$/u, "").trim();
  if (bounded.length < 2 || GENERIC_TITLES.has(bounded.toLowerCase())) return null;
  return bounded;
}

export async function generateMatterTitleWithCompleter(
  completeText: MatterTitleCompleter,
  ctx: MatterTitleGeneratorContext,
  opts?: { signal?: AbortSignal },
): Promise<GenerateMatterTitleResult> {
  const { systemPrompt, userPrompt } = buildMatterTitleMessages(ctx);
  let rawOutput: string | null = null;
  try {
    rawOutput = await completeText(systemPrompt, userPrompt, opts?.signal);
  } catch {
    return { ok: false };
  }
  if (!rawOutput || !rawOutput.trim()) {
    return { ok: false };
  }
  if (/^\s*skip\s*$/i.test(rawOutput.trim())) {
    return { ok: true, skipped: true, rawOutput };
  }
  const title = sanitizeGeneratedMatterTitle(rawOutput);
  if (!title) {
    return { ok: false, rawOutput };
  }
  return { ok: true, title, rawOutput };
}
