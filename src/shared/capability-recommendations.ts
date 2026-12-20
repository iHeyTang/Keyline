import type { MaterialInput } from "../../packages/agent/material-input.ts";
import type { AgentContextRules, AgentProfile, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type { RecommendationListing } from "../../packages/agent/recommendation-catalog.ts";
import type { ToolRecommendation } from "../../packages/agent/tool-recommendation.ts";
import { detectContextResources } from "./agent-context-routing.ts";
import { matchesAppAndUrlRules } from "./capability-scope.ts";
import { tr } from "./i18n.ts";
import { matchesMaterials, materialLimitError, type MaterialItem } from "./tool-materials.ts";

export interface CapabilityRequest {
  question: string;
  materials?: readonly MaterialItem[];
  tools?: readonly ToolRegistryRecord[];
  agents?: readonly AgentProfile[];
  catalog?: readonly RecommendationListing[];
  projectAgentId?: string | null;
  currentAgentId?: string | null;
  currentToolId?: string | null;
  appName?: string | null;
  appId?: string | null;
  url?: string | null;
}

type Destination =
  | { kind: "tool"; tool: ToolRegistryRecord }
  | { kind: "agent"; agent: AgentProfile }
  | { kind: "install"; item: RecommendationListing };

export type CapabilityRecommendation = Destination & {
  id: string;
  title: string;
  reason: string;
  score: number;
};

// A transformation outranks the topic of its input ("translate a quote" vs
// "compare quotes"). These synonyms help older packages without declarations.
// No rules depend on a particular tool ID, marketplace slug or publisher.
interface Topic {
  ask?: RegExp;
  match: RegExp;
  zh: string;
  en: string;
  action?: boolean;
}
const topics: Topic[] = [
  { match: /翻译|译成|译为|翻成|中译英|英译中|\btranslat(?:e|ion|ing)\b/i, action: true, zh: "翻译", en: "Translation" },
  { match: /去重|查重|重复(?:项|行|数据)|\b(?:deduplicat\w*|duplicates?)\b/i, action: true, zh: "查重", en: "Duplicates" },
  { match: /合并|拼接|\b(?:merge|combine)\b/i, action: true, zh: "合并", en: "Merge" },
  { match: /总结|摘要|提炼要点|\bsummari[sz]\w*\b/i, action: true, zh: "摘要", en: "Summary" },
  { match: /改写|润色|\b(?:rewrite|proofread)\b/i, action: true, zh: "润色", en: "Rewrite" },
  { ask: /写.{0,8}(?:信|邮件)|\b(?:draft|write).{0,16}email\b/i, match: /邮件|信函|\bemail\b/i, action: true, zh: "邮件", en: "Email" },
  { ask: /转成|转为|转换为|\bconvert\b/i, match: /转换|转成|\bconvert\w*\b/i, action: true, zh: "格式转换", en: "Conversion" },
  { ask: /提取|抽取|\bextract\b/i, match: /提取|抽取|\bextract\w*\b/i, action: true, zh: "内容提取", en: "Extraction" },
  {
    ask: /比价|比较报价|比(?:一比|较).{0,8}(?:价格|成本)|哪[个家份].{0,8}(?:便宜|划算|更低|性价比)|最低价|\b(?:cheapest|compare (?:prices|quotes|offers))\b/i,
    match: /比价|报价|到货成本|含税单价|采购成本|\b(?:quotes?|landed cost|price comparison|quotations?)\b/i,
    action: true, zh: "报价比较", en: "Compare quotes",
  },
  { match: /库存|缺货|补货|\b(?:inventory|restock\w*|low stock|out of stock)\b/i, zh: "库存检查", en: "Inventory" },
  { match: /销售额|销售趋势|经营分析|销售环比|\bsales\b/i, zh: "销售分析", en: "Sales" },
  { match: /合同|合约|\bcontracts?\b/i, zh: "合同", en: "Contracts" },
];

const generic = /^(?:帮我|帮忙|比较|对比|差异|整理|查找|处理|分析|管理|文件|文档|工具|数据|表格|助手|伙伴|新建|生成|查看|检查|内容|文本|产品|使用|支持|示例|应用|任务|设计|项目|导出|打开|转换|格式化|ops|official|store|tools?|data|files?|text|format|compare|review|table|pdf|xlsx?|excel|csv|tsv|txt|png|jpe?g)$/i;
const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

// Literal substring matching with word boundaries for Latin scripts. Never
// compile extension-supplied phrases as regexes, or match "stock" in "stockholm".
function contains(text: string, phrase: string) {
  if (phrase.length < 2) return false;
  let index = text.indexOf(phrase);
  while (index >= 0) {
    const left = /[a-z0-9]/.test(phrase[0]!) && /[a-z0-9]/.test(text[index - 1] ?? "");
    const right = /[a-z0-9]/.test(phrase.at(-1)!) && /[a-z0-9]/.test(text[index + phrase.length] ?? "");
    if (!left && !right) return true;
    index = text.indexOf(phrase, index + 1);
  }
  return false;
}

function firstMatch(text: string, phrases: readonly string[] = []) {
  return phrases.map(normalize).filter(p => !generic.test(p) && contains(text, p)).sort((a, b) => b.length - a.length)[0];
}

// A link or a paragraph is valid text but not a table. Don't send users to a
// workbook import error when the only selected text is a URL or page title.
function compatible(input: MaterialInput, materials: readonly MaterialItem[]) {
  if (materialLimitError(input, materials)) return false;
  return !input.extractTables || !materials.some(m => m.selectedText !== undefined &&
    (!/[\t,，;]/.test(m.selectedText) || !/\n/.test(m.selectedText.trim())));
}

/** Local display hints only. Never run an extension, inspect a file, or submit a draft here. */
export function recommendCapabilities(request: CapabilityRequest): CapabilityRecommendation[] {
  const { materials = [], tools = [], agents = [], catalog = [] } = request;
  const input = normalize(request.question.slice(0, 4096));
  if (/^[/@]|(?:^|\s)@\S/.test(input)) return [];
  // Remove declined actions before matching, including "不要翻译，只检查库存".
  const question = input.replace(/(?:不要|不用|无需|不需要|别再|\b(?:do not|don't)\s+)[^，。,.!;；]{0,64}/gi, " ").trim();
  if ((input && !question) || /(?:什么是|什么叫|怎么理解|是什么意思|\bwhat (?:is|does)\b)/i.test(question)) return [];
  // Material signals alone can sort already-installed actions for 随境. A
  // nonempty request always wins, even when filenames contain other keywords.
  const fromMaterial = !question || /^(?:请|帮我)?(?:看看|看一下|处理一下|分析一下)[。！!]?$/.test(question);
  const query = fromMaterial
    ? normalize(materials.slice(0, 32).map(m => (m.selectedText ?? m.name).slice(0, 512)).join(" "))
    : question;
  if (query.length < 2) return [];
  const topic = topics.find(t => (t.ask ?? t.match).test(query)) ?? topics.find(t => t.match.test(query));
  const needsAdvice = /为什么|原因|解释|建议|策略|\b(?:why|explain|advise|recommendations?)\b/i.test(question);
  const context = { appName: request.appName, appId: request.appId, pageUrl: request.url };
  const resources = detectContextResources({
    selectedText: materials.find(m => m.selectedText)?.selectedText?.slice(0, 2048),
    selectedFiles: materials.filter(m => m.selectedText === undefined),
  });
  const candidates: CapabilityRecommendation[] = [];

  function add(
    dest: Destination, id: string, title: string, description: string,
    keywords: string[] = [], hints?: ToolRecommendation, rules?: AgentContextRules,
  ) {
    if (rules?.enabled === false || !matchesAppAndUrlRules(rules, context)) return;
    if (materials.length && rules?.resources?.length && !rules.resources.some(r => resources.resources.includes(r))) return;
    if (materials.length && rules?.extensions?.length && !rules.extensions.some(ext =>
      resources.fileExtensions.includes("." + ext.toLowerCase().replace(/^\./, "")))) return;
    if (hints?.exclude?.some(phrase => contains(query, normalize(phrase)))) return;
    const name = normalize(title);
    // A role or title may be the only description of a personal capability.
    // "录音转写伙伴" can match "录音转写" without maintaining a domain registry.
    const names = [name, ...(dest.kind === "agent" ? [dest.agent.roleTitle ?? ""] : [])];
    const specialties = names.map(n => n.replace(/(?:专员|顾问|伙伴|工具|助手|助理|专家|套装|\s+(?:partner|assistant|tool|expert))$/i, ""));
    const terms = [...keywords, ...(rules?.keywords ?? []), ...specialties];
    const named = !fromMaterial && !generic.test(name) && contains(query, name);
    const intent = firstMatch(query, hints?.intents);
    const keyword = firstMatch(query, terms);
    const descriptor = [name, ...terms, ...(hints?.intents ?? [])].join(" ");
    const topicMatch = topic && (topic.match.test(descriptor) || topic.match.test(description));
    if (!named && !intent && !keyword && !topicMatch) return;
    if (topic?.action && !fromMaterial && !topicMatch && !intent) return;
    if (dest.kind === "install" && !named && !intent && !topicMatch && (!keyword || keyword.length < 3)) return;
    if (fromMaterial && !keyword && !intent) return;

    let score = named ? 150 : intent ? 80 : keyword && topicMatch ? 72 : topicMatch ? 62 : 55;
    if (rules?.apps?.length || rules?.urlPatterns?.length) score += 4;
    if (dest.kind === "tool") {
      if (materials.length) score += 10;
      if (id === request.currentToolId) score += 14;
      if (agents.some(a => (a.id === request.projectAgentId || a.id === request.currentAgentId)
        && !a.archived && a.extensionIds?.includes(id))) score += 6;
    } else if (dest.kind === "agent") {
      if (needsAdvice) score += 35;
      if (id === request.projectAgentId) score += 8;
    } else {
      // Catalog matches must never displace a viable installed choice.
      score = Math.round(score / 4);
    }

    const label = topicMatch && topic ? tr(topic.zh, topic.en) : intent || keyword;
    const reason = named ? tr("与指定名称匹配", "Matches the name")
      : dest.kind === "install" && materials.length && !dest.item.materialInput && dest.item.kind !== "partner"
        ? tr("安装前请确认文件格式", "Check file formats first")
      : label ? tr("匹配「{label}」", "Matches “{label}”", { label: label.slice(0, 24) })
      : tr("符合当前需求", "Matches your request");
    candidates.push({ ...dest, id, title, score, reason });
  }

  for (const tool of tools) {
    if (!tool.enabled || !tool.hasCustomView) continue;
    if (materials.length && (!matchesMaterials(tool, materials) || !compatible(tool.materialInput!, materials))) continue;
    add({ kind: "tool", tool }, tool.id, tool.title, tool.description, tool.keywords, tool.recommendation, tool.contextRules);
  }
  for (const agent of agents) {
    if (agent.archived || agent.id === request.currentAgentId || materials.length > 6) continue;
    add({ kind: "agent", agent }, agent.id, agent.name, agent.description, [agent.roleTitle ?? ""], undefined, agent.contextRules);
  }
  for (const item of fromMaterial ? [] : catalog) {
    if (!item.official || !["tool", "partner", "bundle"].includes(item.kind)) continue;
    if (!item.localKitId && (item.moderationStatus !== "approved" || item.visibility !== "public" || item.spaceId)) continue;
    if (item.kind === "bundle" && !(item.counts?.tools || item.counts?.partners)) continue;
    if (item.kind === "partner" && materials.length > 6) continue;
    if (materials.length && item.materialInput && !compatible(item.materialInput, materials)) continue;
    if (tools.some(t => t.slug === item.slug || normalize(t.title) === normalize(item.title))) continue;
    add({ kind: "install", item }, item.id, item.title, item.summary, [...(item.tags ?? []), ...(item.keywords ?? [])], item.recommendation);
  }
  return candidates.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
}
