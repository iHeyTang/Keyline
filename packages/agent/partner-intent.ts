import type { RuntimeModelCatalog, RuntimeProviderRecord } from "./protocol.ts";
import { KEYLINE_RUNTIME_ID, RUNTIME_ENGINE_CATALOG, runtimeEngineKey } from "./runtime-catalog.ts";

// The chat shortcut must not turn a discussion about the feature into a real task.
export function isExplicitPartnerCreationRequest(text: string): boolean {
  const command = text.trim();
  if (!command || /^(?:怎么|如何|为什么|如果|假如|讨论|解释|演示|不要|别|先不|暂不|how\b|why\b|if\b)/i.test(command)) return false;
  const request = command.split(/[，。,;；！!\n]/u)[0].trim();
  if (/(?:不要|别|暂不|不需要|无需|不必|先不|请勿|禁止|取消)\s*(?:帮我|给我)?\s*(?:建|创|新建|加|做)/u.test(command)) return false;
  if (/(?:existing|current|documentation|page|workflow|example|template|button|feature|tutorial|settings|guide)\b/i.test(request)) return false;
  if (/^(?:please\s+)?(?:create|make|add)\s+(?:me\s+)?(?:an?\s+|one\s+|new\s+).{0,80}\b(?:agent|partner|assistant)\b/i.test(request)) return true;
  if (/(?:现有|已有|当前|现在的|原来的|发给|发送给|分享给|交给|分配给|给到|关于|怎么|如何)/u.test(request)) return false;
  if (/(?:页面|界面|按钮|流程|功能|交互|入口|方案|教程|文档|示例|需求|代码|脚本|报错|怎么|如何|什么原因|是否|可行|设计图|提示词模板)[？?]?$/u.test(request)) return false;
  // A brief may describe the new partner after its engine, without the verb “创建”.
  if (/^(?:用|使用|选用).{1,40}(?:作为|当作|做|当)(?:执行)?引擎(?:吧|呀|啊)?$/iu.test(request)
    && /[，,]\s*一[个位名只][^，。！？!?\n]{1,80}的(?:伙伴|助手|智能体|助理)(?:$|[，,。])/u.test(command)) return true;
  return /^(?:(?:请|麻烦|现在|你|先|帮我|给我|替我|为我|我要|我想|我需要|再|可以|能否|能不能|在\s*Keyline\s*(?:里|中)?|用\s*[a-z][\w .-]{0,25})\s*){0,6}(?:创建|新建|新增|添加|建|做|招募|招)(?:一?[个名位只]|一下|新)?[^。！？!?\n]{0,100}?(?:伙伴|助手|智能体|助理|agent)(?:$|[吧呀啊呢吗？?，,。：: \t、]|来|负责|用|帮|叫|处理|专门|为我)/iu.test(request);
}

const clauses = (brief: string) => brief.split(/[，,。;；!！?？\n]/u).map(s => s.trim()).filter(Boolean);
const NEGATED = /(?:不用|不要|避免|拒绝|不能|别|禁用|不选|排除|不要用|不使用|不考虑|不想|不要再|不允许|无需|禁止|不需要|不采用|换掉|不是|而非|不要选|不要使用|不希望|不想要|without|not|never|avoid|don't|do not)\s*(?:再|继续|使用|选用|采用|选择|用|选|配|use|using)?\s*$/i;
const GENERATION = /(?:生成|设计|起草)(?:伙伴|这份|这个)?(?:的)?(?:草稿|设定|配置|名片|形象|伙伴)|(?:这次|本次|这回)(?:生成|设计)|(?:草稿(?:也|请|由|就|要|同样|只能|必须)*(?:用|让|交给)|生成阶段|生成时|起名时)|(?:draft|generate)\s+(?:the\s+)?(?:new\s+)?(?:agent|partner|configuration)/i;

export function requestsKeylineGeneration(brief: string): boolean {
  return clauses(brief).some(part => {
    if (!GENERATION.test(part)) return false;
    const keyline = /keyline|(?:内置|自带)(?:的)?\s*(?:模型|引擎|AI)/i.exec(part);
    if (!keyline || NEGATED.test(part.slice(0, keyline.index))) return false;
    return /用|选|通过|让|负责|使用|来|生成时|生成阶段|use|via|with/i.test(part);
  });
}

/** The short activity line is a responsibility, not a dump of the configuration request. */
export function partnerGoal(brief: string): string {
  const parts = clauses(brief).filter(part => !GENERATION.test(part)).map(part => part
    .replace(/^(?:请|麻烦)?(?:帮我|给我|替我|为我|我想)?(?:创建|新建|新增|做|建|添加|写(?=一?个))?(?:一[个名位只]|个)?(?:专门)?(?:的)?/u, "")
    .replace(/^(?:用|使用|选用|基于)\s*(?:keyline|codex|claude|gemini)\s*(?:自带|内置)?\s*的?\s*(?:AI|模型)?\s*(?:作为|做|当作)?(?:执行)?(?:引擎)?(?:吧)?\s*(?:来|帮我|给我)?\s*/i, "")
    .replace(/^(?:叫|名为|名叫|命名为)[「“『"']?[^，, ]{1,20}?[」”』"']?的(?=.+(?:伙伴|助手|助理|智能体))/u, "")
    .replace(/^(?:独立|单独)(?:用来|用于|负责|的)?/u, "独立")
    .replace(/^(?:用来|用于|负责)/u, "")
    .replace(/(?:的)?(?:新)?(?:智能体|伙伴|助手|助理)(?:吧)?$/u, "")
    .trim())
    .filter(part => part && !/^(?:起(?:个|一个)?名|取(?:个|一个)?名|命名|名叫|叫|名字|名称|名为|工作目录|目录|工作区|引擎|模型|改用|不要用|别用|不用|keyline(?:\s+ai)?(?:\s*的?\s*(?:模型|引擎))?$|(?:使用|用)\s*(?:keyline|内置|自带|codex|claude|gemini))|(?:作为|当作|做|设为)(?:执行)?引擎|(?:有趣|好听|可爱)的名字/i.test(part));
  return parts.join("，").slice(0, 100) || "按要求配置新伙伴";
}

export interface PartnerRuntimeSelection {
  providerId: string;
  model?: string;
  explicit: boolean;
  error?: string;
  needsCatalog?: boolean;
}

interface RuntimeChoice {
  /** Supply the selected pair together. An empty model means the selected engine's default. */
  providerId?: string;
  /** Preserve the engine when a follow-up changes only the model. */
  preferredProviderId?: string;
  model?: string;
  catalog?: RuntimeModelCatalog;
}

const KEYLINE_KEY = "preset:keyline";
const ENGINE_ALIASES = new Map<string, string>();
for (const entry of RUNTIME_ENGINE_CATALOG) {
  for (const label of [entry.shortName, entry.name, entry.preset, entry.id, ...(entry.searchAliases ?? [])]) {
    ENGINE_ALIASES.set(label.toLowerCase(), runtimeEngineKey(entry));
  }
}
ENGINE_ALIASES.set("豆包", "preset:doubao");
ENGINE_ALIASES.set("workbuddy", "preset:codebuddy");

const escapeRegex = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
const INVOKE = /(?:执行引擎|引擎|模型|要求|调用|指定|选择|切换|改|换|用|选|绑定|接入|基于|采用|通过|配置|使用|运行|只要|必须是|设为|engine|use|via|using|with|run on)\s*(?:为|是|用|选|成|到|指定|设为|选择|[:：=])?\s*[「“"'【]?\s*$/i;
const AS_ENGINE = /^\s*的\s*AI\s*$|^\s*[」”"'】]?\s*(?:自带|内置)?\s*(?:的)?\s*(?:(?:AI|模型)\s*)?(?:作为|当作|做|为|当)?(?:执行)?(?:引擎|模型|运行时|engine|runtime)|^\s*(?:自带|内置)(?:的)?\s*AI/iu;

function engineIntent(brief: string, providers: readonly RuntimeProviderRecord[]) {
  const aliases = new Map(ENGINE_ALIASES);
  for (const p of providers) {
    if (p.name && !aliases.has(p.name.toLowerCase())) aliases.set(p.name.toLowerCase(), runtimeEngineKey(p));
    aliases.set(p.id.toLowerCase(), runtimeEngineKey(p));
  }
  const pattern = [...aliases.keys()].filter(Boolean).sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
  const mention = new RegExp("(?<![a-z0-9_.-])(" + pattern + ")(?![a-z0-9_-])", "gi");
  const chosen = new Set<string>();
  const excluded = new Set<string>();
  for (const part of clauses(brief)) {
    if (GENERATION.test(part) && !/(?:执行|作为|当作|使用的)引擎/.test(part)) continue;
    const text = part.replace(/(?:keyline\s*(?:自带|内置)|内置|自带)\s*(?:的)?\s*(?:AI|模型|引擎)/ig, "Keyline AI 引擎");
    let lastEnd = 0;
    let lastNegated = false;
    for (const m of text.matchAll(mention)) {
      const before = text.slice(lastEnd, m.index);
      const after = text.slice(m.index + m[0].length);
      const alternative = lastEnd && /^\s*(?:或|还是|或者|和|、|\/|or|and)\s*$/i.test(before);
      const negated: boolean = NEGATED.test(before) || (Boolean(alternative) && lastNegated) || /^(?:不要用|不用|不行|除外|禁用)/.test(after.trim());
      // “在 Keyline 里创建” and “追踪 Codex 新闻” describe context, not a runtime preference.
      if (!negated && !alternative && !INVOKE.test(before) && !AS_ENGINE.test(after) &&
        !(before.trim() === "" && (after.trim() === "" || /^keyline ai$/i.test(m[0]) && /^(?:的|作为|做|处理|负责|帮我|用于|用来)/.test(after.trim())))) continue;
      if (/改用|换成|改成|切换到|instead use/i.test(before)) chosen.clear();
      const key = aliases.get(m[0].toLowerCase())!;
      (negated ? excluded : chosen).add(key);
      lastEnd = m.index + m[0].length;
      lastNegated = negated;
    }
  }
  return { chosen, excluded };
}

function requestedModel(brief: string): string | undefined {
  for (const part of clauses(brief)) {
    if (GENERATION.test(part) || /不(?:用|使用|要用)|默认模型|模型默认|default model/i.test(part)) continue;
    const marked = part.match(/(?:模型(?:名称|名|型号|版本|ID)?|型号|\bmodel(?:\s*id)?)\s*(?:用|选|指定|设置|切换|选择|采用|使用|设|改|换)?\s*(?:为|是|成|[:：=])?\s*[「“"']?\s*([a-z][a-z0-9_/.-]+(?:\s+v?\d[\w.-]*)?(?:\s+(?:pro|flash|lite|mini|max))?)/i);
    const version = part.match(/(?:用|使用|选|指定|keyline\s*(?:AI)?(?:\s*(?:自带|内置)?\s*的)?|[+＋]|\busing|\bwith)\s*([a-z][a-z0-9]*[-_][a-z0-9][\w./-]*|(?:deepseek|claude|gemini|gpt)\s+(?:v?\d[\w.-]*(?:\s+(?:pro|flash|lite|mini|max))?|flash|pro))(?=$|\s|[^a-z0-9_.-])/i);
    const name = (version?.[1] ?? marked?.[1])?.replace(/\.$/, "").trim();
    if (name && !ENGINE_ALIASES.has(name.toLowerCase()) && !/^(?:default|auto|ai|cli)$/i.test(name)) return name;
  }
  return undefined;
}

export function resolvePartnerRuntime(
  brief: string,
  providers: readonly RuntimeProviderRecord[],
  options: RuntimeChoice = {},
): PartnerRuntimeSelection {
  const supported = providers.filter(p => p.kind === "acp_local" || p.kind === "cli_process");
  const { chosen, excluded } = engineIntent(brief, supported);
  const manual = options.providerId?.trim();
  const [requested] = chosen;
  const model = options.model?.trim() ?? (manual ? undefined : requestedModel(brief));
  const explicit = Boolean(manual || requested || excluded.size || model);
  if (!manual && (chosen.size > 1 || (requested && excluded.has(requested)))) {
    return { providerId: "", explicit, error: "描述中有多个或相互冲突的执行引擎，请选定一个。" };
  }
  const candidates = supported.filter(p => {
    if (manual) return p.id === manual;
    if (p.config?.poolRole === "disabled") return false;
    const key = runtimeEngineKey(p);
    return requested ? key === requested : !excluded.has(key);
  });
  const preferred = !requested && !manual ? candidates.find(p => p.id === options.preferredProviderId) : undefined;
  const provider = preferred ?? candidates.find(p => p.available && p.config?.poolRole !== "fallback_only")
    ?? candidates.find(p => p.available) ?? candidates[0];
  const providerId = manual || provider?.id || (requested === KEYLINE_KEY ? KEYLINE_RUNTIME_ID : "");
  const result: PartnerRuntimeSelection = { providerId, explicit, ...(model ? { model } : {}) };
  if (!manual && !requested && model && options.preferredProviderId && !preferred && !excluded.size) {
    return { ...result, providerId: options.preferredProviderId, error: "原执行引擎已不可用，请重新选择引擎与模型。" };
  }
  if (!provider?.available || provider.config?.poolRole === "disabled") {
    const error = providerId === KEYLINE_RUNTIME_ID
      ? "Keyline AI 暂不可用，请登录并检查账号额度后重试，或手动选择其他引擎。"
      : "所需执行引擎暂不可用，请检查引擎设置或重新选择。";
    return { ...result, error };
  }
  const { catalog } = options;
  if (!catalog) return model ? { ...result, needsCatalog: true } : result;
  if (catalog.providerId !== providerId) return { ...result, error: "模型目录与执行引擎不一致，请刷新重试。" };
  if (!model) {
    if (providerId === KEYLINE_RUNTIME_ID && (!catalog.models.length ||
      (catalog.configuredDefault && !catalog.models.some(m => m.id === catalog.configuredDefault)))) {
      return { ...result, error: catalog.note || "Keyline AI 默认模型不可用，请重新选择。" };
    }
    return result;
  }
  const normalized = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");
  const exact = catalog.models.find(m => m.id === model);
  const matches = catalog.models.filter(m => [m.id, m.displayName].some(value => normalized(value) === normalized(model)));
  if (exact || matches.length === 1) return { ...result, model: (exact ?? matches[0]).id };
  // Custom local CLI model IDs may not be in a preset list. Built-in IDs must belong to the account.
  if (providerId !== KEYLINE_RUNTIME_ID && !matches.length) return result;
  return { ...result, error: "指定的模型不可用或不唯一，请从当前引擎的模型列表中选择。" };
}
