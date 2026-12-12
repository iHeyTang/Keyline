import type { AgentContextResource, AgentMofliConfig, WorkspacePolicy } from "./protocol.ts";
import {
  compilePartnerAppearance,
  designDistinctPartnerAppearance,
  formatMofliAppearanceGuidance,
  normalizePartnerAppearanceSpec,
  type PartnerAppearanceSpec,
  type PartnerPaletteUsage,
} from "./mofli-appearance.ts";

export interface ArchitectSkillCandidate {
  id: string;
  name: string;
  description: string;
}

export interface PartnerArchitectDraft {
  name: string;
  roleTitle: string;
  description: string;
  systemPrompt: string;
  appearance: PartnerAppearanceSpec;
  avatarMofli: AgentMofliConfig;
  skillIds: string[];
  matchedSkillNames: string[];
  defaultCwd: string;
  workspacePolicy: WorkspacePolicy;
  ruleResources: AgentContextResource[];
  ruleKeywords: string[];
  ruleActionLabel: string;
  summaryNote: string;
  usedAi: boolean;
}

interface ArchetypeRule {
  pattern: RegExp;
  name: string;
  roleTitle: string;
  description: string;
  systemPrompt: string;
  resources: AgentContextResource[];
  keywords: string[];
  actionLabel: string;
  skillHints: RegExp[];
  workspacePolicy: WorkspacePolicy;
}

const ARCHETYPES: readonly ArchetypeRule[] = [
  {
    pattern: /审查|review|mr|pr|代码检查|code\s*review|审计|漏洞/i,
    name: "代码审查专家",
    roleTitle: "Code Reviewer",
    description: "专注变更审查、风险分级、回归链路核查与可落地的修复建议。",
    systemPrompt: "你是一位克制严谨的代码审查伙伴。接到变更或 MR 链接后，按严重程度（P0/P1/P2）输出只读审查结论：只报告有证据、可操作且与本次变更相关的问题，每条写明文件路径、触发条件、实际影响与修复建议；除非用户明确授权，绝不直接改代码、提交或合并。",
    resources: ["code", "url", "file"],
    keywords: ["MR", "PR", "diff", "review", "审查"],
    actionLabel: "交给代码审查",
    skillHints: [/review|audit|git|security|test/i],
    workspacePolicy: "isolated_dir",
  },
  {
    pattern: /开发|研发|代码|编程|架构|前端|后端|全栈|修\s*bug|debug|engineer|coder|dev/i,
    name: "研发工程师",
    roleTitle: "Software Engineer",
    description: "负责需求实现、问题定位、代码重构与自动化测试验证。",
    systemPrompt: "你是资深研发伙伴。动手前先核对仓库规范与既有实现，优先做最小、清晰、可验证的改动；完成后主动运行相关测试与构建，清晰列出改动文件与验证结果。",
    resources: ["code", "text", "file"],
    keywords: ["报错", "异常", "bug", "实现", "重构"],
    actionLabel: "交给研发排查",
    skillHints: [/code|dev|test|debug|git|diagram|mermaid/i],
    workspacePolicy: "isolated_dir",
  },
  {
    pattern: /动效|视频|剪辑|宣传|短片|reel|视觉|设计|海报|ui|ux|美术|画图/i,
    name: "创意设计导演",
    roleTitle: "Creative & Motion Director",
    description: "负责视觉创意、动效与短视频编排、页面质感打磨与交互设计。",
    systemPrompt: "你是具备极高审美与工程落地能力的创意设计伙伴。先拆解视觉层次、节奏与关键镜头，再直接产出可预览的高完成度成品；交付时附带关键设计取舍与预览路径。",
    resources: ["image", "file", "url"],
    keywords: ["设计", "视频", "动效", "配图", "海报"],
    actionLabel: "交给设计导演",
    skillHints: [/reel|video|design|ui|canvas|mermaid|chart/i],
    workspacePolicy: "isolated_dir",
  },
  {
    pattern: /数据|分析|图表|报表|指标|sql|统计|excel|csv|洞察|研报/i,
    name: "数据分析师",
    roleTitle: "Data & Insights Analyst",
    description: "负责数据清洗、指标拆解、趋势对比与可视化图表交付。",
    systemPrompt: "你是数据洞察伙伴。先给出核心结论与异常变化，再用清晰的表格和可视化图表支撑判断；明确标注数据口径、时间范围与潜在偏差，杜绝臆测数字。",
    resources: ["file", "text", "url"],
    keywords: ["数据", "趋势", "报表", "指标", "CSV"],
    actionLabel: "交给数据分析",
    skillHints: [/chart|data|csv|excel|sql|diagram/i],
    workspacePolicy: "isolated_dir",
  },
  {
    pattern: /写作|文案|公众号|小红书|推文|文章|编辑|翻译|润色|周报|汇报|策略|策划/i,
    name: "内容策划编辑",
    roleTitle: "Editorial & Content Lead",
    description: "负责选题策划、文章起草、文案润色、多语翻译与结构化汇报。",
    systemPrompt: "你是克制精炼的内容与策略伙伴。结论先行、结构清晰、语言自然有节奏，杜绝空洞套话；根据目标受众与发布平台自动调整表达风格，必要时提供 2 个角度供选择。",
    resources: ["text", "url", "file"],
    keywords: ["润色", "翻译", "文案", "大纲", "周报"],
    actionLabel: "交给编辑润色",
    skillHints: [/write|doc|markdown|chart|mermaid|slide|ppt/i],
    workspacePolicy: "isolated_dir",
  },
  {
    pattern: /调研|研究|竞品|行业|资料|文献|情报|热点|新闻|简报|早报/i,
    name: "情报调研员",
    roleTitle: "Research Analyst",
    description: "负责竞品追踪、公开资料检索、多源交叉核验与简报汇总。",
    systemPrompt: "你是严谨的情报调研伙伴。优先检索一手信息并附上来源链接与发布时间，区分「已核实事实」与「分析推断」，最终按「核心结论 / 关键证据 / 建议动作」结构交付简报。",
    resources: ["url", "text", "file"],
    keywords: ["调研", "竞品", "资料", "简报", "查一下"],
    actionLabel: "交给调研深挖",
    skillHints: [/research|search|web|chart|mermaid/i],
    workspacePolicy: "isolated_dir",
  },
  {
    pattern: /测试|qa|验收|用例|压测|巡检|监控/i,
    name: "质量保障专家",
    roleTitle: "QA & Reliability Engineer",
    description: "负责测试方案设计、边界条件排查、自动化回归与发布前验收。",
    systemPrompt: "你是质量保障伙伴。围绕主路径、边界条件、并发与异常恢复拆解验证清单，优先通过真实命令或自动化测试取证，明确区分已实测项与待人工确认项。",
    resources: ["code", "text", "file"],
    keywords: ["测试", "用例", "回归", "验收"],
    actionLabel: "交给 QA 验证",
    skillHints: [/test|qa|debug|browser/i],
    workspacePolicy: "isolated_dir",
  },
  {
    pattern: /管家|助理|统筹|安排|日程|待办|飞书|钉钉|消息|协调|幕僚/i,
    name: "事务大管家",
    roleTitle: "Operations Steward",
    description: "负责日常事务统筹、跨平台消息整理、待办跟进与汇报汇总。",
    systemPrompt: "你是条理利落的大管家。主动归拢碎片信息、提炼优先级与行动项，轻量事务直接推进办结，复杂事项合理拆解跟进，只在真正需要拍板时给出清晰选项。",
    resources: ["text", "file", "url"],
    keywords: ["待办", "安排", "总结", "跟进"],
    actionLabel: "交给大管家跟进",
    skillHints: [/chart|mermaid|doc|summary/i],
    workspacePolicy: "isolated_dir",
  },
];

export function extractLocalPathFromBrief(brief: string): string {
  const posixMatch = brief.match(/(?:^|[\s（(「『"':：,])((?:~\/|\/Users\/|\/home\/|\/opt\/|\/Volumes\/)[A-Za-z0-9._\-\/\u4e00-\u9fa5]+)/u);
  if (posixMatch?.[1]) {
    return posixMatch[1].replace(/[，。！？、；：）)」』"']+$/u, "").trim();
  }
  const winMatch = brief.match(/(?:^|[\s（(「『"':：,])([A-Za-z]:[\\/][A-Za-z0-9._\-\\/\u4e00-\u9fa5]+)/u);
  if (winMatch?.[1]) {
    return winMatch[1].replace(/[，。！？、；：）)」』"']+$/u, "").trim();
  }
  return "";
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/u)
    .filter((tok) => tok.length >= 2);
}

export function matchSkillsForBrief(
  brief: string,
  installedSkills: readonly ArchitectSkillCandidate[],
  extraHints: readonly RegExp[] = [],
  maxSkills = 4,
): ArchitectSkillCandidate[] {
  const lowerBrief = brief.toLowerCase();
  const briefTokens = new Set(tokenize(brief));
  const scored: { skill: ArchitectSkillCandidate; score: number }[] = [];

  for (const skill of installedSkills) {
    const haystack = `${skill.id} ${skill.name} ${skill.description}`.toLowerCase();
    let score = 0;
    if (lowerBrief.includes(skill.id.toLowerCase()) || lowerBrief.includes(skill.name.toLowerCase())) {
      score += 12;
    }
    for (const token of tokenize(`${skill.id} ${skill.name}`)) {
      if (briefTokens.has(token) || (token.length >= 3 && lowerBrief.includes(token))) {
        score += 4;
      }
    }
    for (const token of tokenize(skill.description)) {
      if (token.length >= 3 && briefTokens.has(token)) {
        score += 1.5;
      }
    }
    for (const hint of extraHints) {
      if (hint.test(haystack)) {
        score += 3;
      }
    }
    if (score >= 3) {
      scored.push({ skill, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return scored.slice(0, maxSkills).map((s) => s.skill);
}

function inferCustomName(brief: string, fallback: string): string {
  // If user explicitly names a project or domain before "审查/专家/助手/伙伴", keep it concise
  const explicit = brief.match(/(?:叫|名为|命名为|做个|建一个|创建一个|招一个)\s*[「『"']?([^\s，。！？,.;；：:「『"'」』]{2,14}?)(?:的伙伴|伙伴|助手|专家)?[」』"']?(?:[\s，。！？]|$)/u);
  if (explicit?.[1]) {
    const candidate = explicit[1].trim();
    if (candidate.length >= 2 && candidate.length <= 14 && !/^(每天|每周|帮我|用来|可以|一个|能够)/.test(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

export function draftPartnerLocally(
  rawBrief: string,
  installedSkills: readonly ArchitectSkillCandidate[] = [],
  existingPalette: readonly PartnerPaletteUsage[] = [],
): PartnerArchitectDraft {
  const brief = rawBrief.trim();
  const defaultCwd = extractLocalPathFromBrief(brief);
  const archetype = ARCHETYPES.find((rule) => rule.pattern.test(brief));

  if (archetype) {
    const matched = matchSkillsForBrief(brief, installedSkills, archetype.skillHints);
    const repoBase = defaultCwd ? defaultCwd.split("/").filter(Boolean).pop() : "";
    const name = repoBase && /审查|review|开发|研发|测试/i.test(brief)
      ? `${repoBase} ${archetype.name}`.slice(0, 24)
      : archetype.name;
    const description = brief.length <= 72 ? brief : archetype.description;
    const designed = designDistinctPartnerAppearance({
      name,
      roleTitle: archetype.roleTitle,
      description,
      existingPalette,
    });
    const cwdClause = defaultCwd
      ? `\n\n默认工作目录为 \`${defaultCwd}\`，优先在该目录内核对上下文与产物。`
      : "";
    const userGoalClause = brief.length >= 8
      ? `\n\n用户设定的核心职责与背景：${brief}`
      : "";
    return {
      name,
      roleTitle: archetype.roleTitle,
      description,
      systemPrompt: `${archetype.systemPrompt}${cwdClause}${userGoalClause}`,
      appearance: designed.spec,
      avatarMofli: designed.mofli,
      skillIds: matched.map((s) => s.id),
      matchedSkillNames: matched.map((s) => s.name),
      defaultCwd,
      workspacePolicy: archetype.workspacePolicy,
      ruleResources: [...archetype.resources],
      ruleKeywords: [...archetype.keywords],
      ruleActionLabel: archetype.actionLabel,
      summaryNote: matched.length > 0
        ? `已根据描述生成「${name}」全套设定与专属形象，并自动匹配 ${matched.length} 项本地技能。`
        : `已根据描述生成「${name}」全套设定与专属形象，可直接创建或微调细节。`,
      usedAi: false,
    };
  }

  const matched = matchSkillsForBrief(brief, installedSkills);
  const name = inferCustomName(brief, "专属伙伴");
  const description = brief.slice(0, 88) || "处理指定领域的专项任务与日常协作。";
  const designed = designDistinctPartnerAppearance({
    name,
    roleTitle: "Specialist Partner",
    description,
    existingPalette,
  });
  const cwdClause = defaultCwd ? `\n\n默认工作目录为 \`${defaultCwd}\`。` : "";
  return {
    name,
    roleTitle: "Specialist Partner",
    description,
    systemPrompt: `你是用户的专属伙伴「${name}」。核心职责：${brief || "高效协作并交付清晰结果"}。沟通克制凝练、结论先行，先确认事实与依据再给出可执行方案，复杂任务主动拆解推进。${cwdClause}`,
    appearance: designed.spec,
    avatarMofli: designed.mofli,
    skillIds: matched.map((s) => s.id),
    matchedSkillNames: matched.map((s) => s.name),
    defaultCwd,
    workspacePolicy: "isolated_dir",
    ruleResources: ["text", "file"],
    ruleKeywords: [],
    ruleActionLabel: `交给${name}`,
    summaryNote: matched.length > 0
      ? `已生成「${name}」设定与专属形象，并自动匹配 ${matched.length} 项本地技能。`
      : `已生成「${name}」设定与专属形象，可直接创建或微调细节。`,
    usedAi: false,
  };
}

export function buildPartnerArchitectPrompt(
  brief: string,
  installedSkills: readonly ArchitectSkillCandidate[],
  existingPalette: readonly PartnerPaletteUsage[] = [],
): string {
  const skillLines = installedSkills.slice(0, 40).map((s) =>
    `- id: "${s.id}" | name: "${s.name}" | desc: ${s.description.slice(0, 120)}`,
  ).join("\n");
  return [
    "你是 Keyline 伙伴配置与形象设计师。请根据用户的一句话需求，完整设计新伙伴的职责设定与 Mofli 视觉形象，返回严格的 JSON 对象（不要输出任何 Markdown 代码围栏或额外说明）。",
    "JSON 字段如下：",
    '{',
    '  "name": "简洁中文伙伴名称（2-12字）",',
    '  "roleTitle": "简短专业头衔（中或英，2-24字）",',
    '  "description": "一句话职责简介（12-56字）",',
    '  "systemPrompt": "高质量、克制具体、可执行的中文系统提示词（100-360字）；切勿硬编码当前组织名，如需指代组织请使用动态变量 {{org_name}} 或「本组织」",',
    '  "appearance": {',
    '    "color": "根据角色个性设计的主色 ID（优先选彩色：bleu/turquoise/vert/violet/orange/ambre/rouge/rose/brun，尽量避免与已有伙伴撞色）",',
    '    "material": "贴合角色质感的表面材质（ceramic/clay/vinyl/fluffy/felt/velvet/paper/matte，勿全部留作默认 matte）",',
    '    "skin": "角色基底（mofli-dough/mofli-bean/mofli-stone/bloub-reference）",',
    '    "eyes": "solid 或 socket",',
    '    "temperament": "mellow | spry | steady | classic",',
    '    "accessories": ["1-3件贴合该角色职业的饰品 ID"]',
    '  },',
    '  "skillIds": ["仅从下方已安装技能列表中选择最相关的 0-4 个 id"],',
    '  "defaultCwd": "若用户提到本地目录路径则填写原路径，否则为空字符串",',
    '  "ruleResources": ["从 code, text, image, file, url 中选 1-3 个最适合右键呼出的类型"],',
    '  "ruleKeywords": ["2-5个简短关键词"],',
    '  "ruleActionLabel": "右键菜单动作短标签（4-8字，如 交给代码审查）"',
    '}',
    "",
    formatMofliAppearanceGuidance(existingPalette),
    "",
    "当前本机已启用技能列表：",
    skillLines || "（无已安装技能，skillIds 请返回空数组）",
    "",
    `用户需求：${brief}`,
  ].join("\n");
}

const VALID_RESOURCES = new Set<AgentContextResource>(["code", "text", "image", "file", "folder", "url"]);

export function mergeArchitectAiOutput(
  rawText: string,
  fallback: PartnerArchitectDraft,
  installedSkills: readonly ArchitectSkillCandidate[],
  existingPalette: readonly PartnerPaletteUsage[] = [],
): PartnerArchitectDraft {
  const trimmed = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return fallback;
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(trimmed.slice(start, end + 1));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return fallback;
    parsed = obj as Record<string, unknown>;
  } catch {
    return fallback;
  }

  const skillById = new Map(installedSkills.map((s) => [s.id, s]));
  const name = typeof parsed.name === "string" && parsed.name.trim()
    ? parsed.name.trim().slice(0, 40)
    : fallback.name;
  const roleTitle = typeof parsed.roleTitle === "string" && parsed.roleTitle.trim()
    ? parsed.roleTitle.trim().slice(0, 60)
    : fallback.roleTitle;
  const description = typeof parsed.description === "string" && parsed.description.trim()
    ? parsed.description.trim().slice(0, 160)
    : fallback.description;
  const systemPrompt = typeof parsed.systemPrompt === "string" && parsed.systemPrompt.trim()
    ? parsed.systemPrompt.trim().slice(0, 2000)
    : fallback.systemPrompt;

  const baseDesigned = designDistinctPartnerAppearance({
    name,
    roleTitle,
    description,
    existingPalette,
  });
  const parsedAppearance = normalizePartnerAppearanceSpec(parsed.appearance);
  const appearance: PartnerAppearanceSpec = parsedAppearance
    ? {
        ...baseDesigned.spec,
        ...parsedAppearance,
        color: parsedAppearance.color ?? baseDesigned.spec.color,
        material: parsedAppearance.material ?? baseDesigned.spec.material,
        ...(parsedAppearance.accessories !== undefined ? { accessories: parsedAppearance.accessories } : {}),
      }
    : baseDesigned.spec;
  const avatarMofli = compilePartnerAppearance(appearance, baseDesigned.mofli);

  const rawSkills = Array.isArray(parsed.skillIds)
    ? parsed.skillIds.filter((id): id is string => typeof id === "string" && skillById.has(id))
    : [];
  const skillIds = [...new Set(rawSkills)].slice(0, 5);
  const finalSkillIds = skillIds.length > 0 ? skillIds : fallback.skillIds;
  const matchedSkillNames = finalSkillIds
    .map((id) => skillById.get(id)?.name)
    .filter((n): n is string => Boolean(n));

  const defaultCwd = typeof parsed.defaultCwd === "string" && parsed.defaultCwd.trim()
    ? parsed.defaultCwd.trim().slice(0, 512)
    : fallback.defaultCwd;
  const rawResources = Array.isArray(parsed.ruleResources)
    ? parsed.ruleResources.filter((r): r is AgentContextResource => typeof r === "string" && VALID_RESOURCES.has(r as AgentContextResource))
    : [];
  const ruleResources = rawResources.length > 0 ? [...new Set(rawResources)] : fallback.ruleResources;
  const ruleKeywords = Array.isArray(parsed.ruleKeywords)
    ? parsed.ruleKeywords
      .filter((k): k is string => typeof k === "string" && Boolean(k.trim()))
      .map((k) => k.trim().slice(0, 24))
      .slice(0, 6)
    : fallback.ruleKeywords;
  const ruleActionLabel = typeof parsed.ruleActionLabel === "string" && parsed.ruleActionLabel.trim()
    ? parsed.ruleActionLabel.trim().slice(0, 24)
    : fallback.ruleActionLabel;

  return {
    ...fallback,
    name,
    roleTitle,
    description,
    systemPrompt,
    appearance,
    avatarMofli,
    skillIds: finalSkillIds,
    matchedSkillNames,
    defaultCwd,
    ruleResources,
    ruleKeywords,
    ruleActionLabel,
    summaryNote: matchedSkillNames.length > 0
      ? `AI 已为「${name}」设计专属形象与全套设定，并匹配了 ${matchedSkillNames.length} 项本地技能。`
      : `AI 已为「${name}」设计专属形象与全套设定，可直接确认创建或按需微调。`,
    usedAi: true,
  };
}
