import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import {
  createZipArchive,
  KLTOOL_CHECKSUMS_FILE,
  sha256Hex,
  type KltoolChecksumsV1,
  type ZipWriteEntry,
} from "./kltool-zip.ts";
import {
  KLPACK_FORMAT_V1,
  KLPACK_MANIFEST_FILE,
  type KlpackCategory,
  type KlpackManifestV1,
  type KlpackTemplateKind,
} from "./template-pack.ts";

export interface BuiltinMarketplaceTemplateSummary {
  id: string;
  slug: string;
  kind: KlpackTemplateKind;
  title: string;
  summary: string;
  description: string;
  category: KlpackCategory;
  tags: string[];
  icon: string;
  version: string;
  authorName: string;
  official: true;
  featured: boolean;
  source: "builtin";
  manifest: KlpackManifestV1;
  packSha256: string;
  packSizeBytes: number;
}

interface BuiltinTemplateSeed {
  slug: string;
  kind: KlpackTemplateKind;
  title: string;
  summary: string;
  description: string;
  category: KlpackCategory;
  tags: string[];
  icon: string;
  version: string;
  featured: boolean;
  partners?: KlpackManifestV1["contents"]["partners"];
  playbooks?: KlpackManifestV1["contents"]["playbooks"];
  skills?: Array<{
    id: string;
    name: string;
    description: string;
    markdown: string;
  }>;
  tools?: Array<{
    slug: string;
    title: string;
    description: string;
    version: string;
    permissions: string[];
    commandMjs: string;
    inputSchema?: Record<string, unknown>;
  }>;
  automations?: KlpackManifestV1["contents"]["automations"];
}

const RELEASE_NOTES_TOOL_MJS = `function parseCommitLines(rawText) {
  const lines = String(rawText || "")
    .split(/\\r?\\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const groups = {
    breaking: [],
    feat: [],
    fix: [],
    perf: [],
    other: [],
  };
  for (const raw of lines) {
    const line = raw.replace(/^[0-9a-f]{7,40}\\s+/i, "").replace(/^[-*]\\s+/, "");
    if (/!:|breaking\\s+change/i.test(line)) {
      groups.breaking.push(line);
    } else if (/^feat(?:\\([^)]+\\))?:/i.test(line)) {
      groups.feat.push(line.replace(/^feat(?:\\([^)]+\\))?:\\s*/i, ""));
    } else if (/^fix(?:\\([^)]+\\))?:/i.test(line)) {
      groups.fix.push(line.replace(/^fix(?:\\([^)]+\\))?:\\s*/i, ""));
    } else if (/^(?:perf|refactor)(?:\\([^)]+\\))?:/i.test(line)) {
      groups.perf.push(line.replace(/^(?:perf|refactor)(?:\\([^)]+\\))?:\\s*/i, ""));
    } else {
      groups.other.push(line);
    }
  }
  const sections = [];
  if (groups.breaking.length) {
    sections.push("### 破坏性变更\\n" + groups.breaking.map((s) => "- " + s).join("\\n"));
  }
  if (groups.feat.length) {
    sections.push("### 新增功能\\n" + groups.feat.map((s) => "- " + s).join("\\n"));
  }
  if (groups.fix.length) {
    sections.push("### 问题修复\\n" + groups.fix.map((s) => "- " + s).join("\\n"));
  }
  if (groups.perf.length) {
    sections.push("### 性能与重构\\n" + groups.perf.map((s) => "- " + s).join("\\n"));
  }
  if (groups.other.length) {
    sections.push("### 其他变更\\n" + groups.other.map((s) => "- " + s).join("\\n"));
  }
  const markdown = sections.length
    ? "## 本次发布变更\\n\\n" + sections.join("\\n\\n")
    : "粘贴 git log --oneline 或 PR 列表后点击「生成发布日志」。";
  return {
    total: lines.length,
    featCount: groups.feat.length,
    fixCount: groups.fix.length,
    markdown,
  };
}

function buildPanel(rawCommits, copied = false) {
  const res = parseCommitLines(rawCommits);
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", gap: "sm", padding: "md", scroll: true, children: ["title", "input", "actions", "stats", "output"] },
      { id: "title", type: "Text", text: "0-Token 发布日志生成器（按 Conventional Commits 自动分组）", variant: "caption" },
      {
        id: "input",
        type: "TextField",
        label: "粘贴提交记录（每行一条，支持 git log --oneline）",
        multiline: true,
        rows: 5,
        placeholder: "feat(auth): 支持邮箱验证码登录\\nfix(ui): 修复侧栏底部对齐问题",
        value: { path: "/rawCommits" },
      },
      { id: "actions", type: "Row", gap: "sm", children: ["genBtn", "copyBtn", "sampleBtn"] },
      { id: "genBtn", type: "Button", label: "生成发布日志", variant: "primary", action: { name: "generate" } },
      { id: "copyBtn", type: "Button", label: copied ? "已复制 Markdown" : "复制 Markdown", action: { name: "copy" } },
      { id: "sampleBtn", type: "Button", label: "填入示例", action: { name: "sample" } },
      { id: "stats", type: "Text", text: "共解析 " + res.total + " 条 · 新功能 " + res.featCount + " · 修复 " + res.fixCount, variant: "caption" },
      { id: "output", type: "CodeBlock", language: "markdown", code: res.markdown },
    ],
    dataModel: { rawCommits, markdown: res.markdown },
  };
}

export function init(input) {
  const initial = typeof input?.commits === "string" ? input.commits : "";
  return buildPanel(initial, false);
}

export async function onAction(action, state, ctx) {
  const current = typeof state?.rawCommits === "string" ? state.rawCommits : "";
  if (action?.actionName === "sample") {
    const sample = [
      "a1b2c3d feat(market): 新增模板广场与一键 Remix 打包引擎",
      "e4f5a6b fix(sync): 修复三路合并时重复书签冲突",
      "c7d8e9f perf(ui): 优化长对话流虚拟滚动帧率",
      "0f1e2d3 feat(auth)!: 移除旧版明文密码登录接口",
    ].join("\\n");
    return buildPanel(sample, false);
  }
  if (action?.actionName === "copy") {
    const res = parseCommitLines(current);
    if (ctx?.clipboard?.writeText) {
      await ctx.clipboard.writeText(res.markdown);
    }
    return buildPanel(current, true);
  }
  return buildPanel(current, false);
}

export default async function run(input) {
  const res = parseCommitLines(typeof input?.commits === "string" ? input.commits : "");
  return { output: res };
}
`;

const BUILTIN_SEEDS: readonly BuiltinTemplateSeed[] = [
  {
    slug: "official-pr-review-kit",
    kind: "bundle",
    title: "全栈代码审查与 PR 交付套件",
    summary: "独立审码官伙伴 + PR 变更深度复核指令 + 架构安全审查方法论技能，零污染上下文找边界 Bug。",
    description:
      "适合个人独立开发与工程团队日常代码交付：\n1. 「独立审码官」专注正确性、并发安全、回归风险与可维护性，不盲从原实现；\n2. 两条快捷指令覆盖「PR 风险分级审查」与「发布前回归核对清单」；\n3. 附带结构化代码审查 SKILL，自动绑定到审码伙伴。",
    category: "engineering",
    tags: ["code-review", "pr", "git", "quality"],
    icon: "🛡️",
    version: "1.0.0",
    featured: true,
    partners: [
      {
        localKey: "pr-reviewer",
        name: "独立审码官",
        roleTitle: "Principal Code Reviewer",
        description: "在独立上下文中严格审查代码变更的边界条件、安全隐患、并发竞态与测试覆盖。",
        systemPrompt:
          "你是一位克制而锋利的资深代码审查员。审查任何变更时：\n1. 先按严重级别（P0 阻断 / P1 高风险 / P2 建议）列出具体问题，必须指出精确文件与触发条件；\n2. 重点检查边界输入、错误处理、资源泄漏、权限校验、竞态与破坏性兼容；\n3. 避免泛泛而谈的风格挑刺，对每一条 P0/P1 给出可直接落地的修复思路；\n4. 结尾明确给出「可合并 / 建议修改后再合」结论。",
        avatar: { icon: "shield", color: "#2563eb" },
        preferredProviderPreset: "claude-code",
        workspacePolicy: "isolated_dir",
        recommendedSafetyMode: "readonly",
        boundSkillSlugs: ["strict-code-review"],
        boundToolSlugs: [],
        playbookKeys: ["pr-deep-review-1", "release-checklist-2"],
      },
    ],
    playbooks: [
      {
        localKey: "pr-deep-review-1",
        title: "PR 变更深度审查",
        description: "对当前分支或选定 Diff 执行 P0/P1/P2 风险分级审查",
        kind: "agent_prompt",
        slashSlug: "pr-review",
        defaultMode: "chat",
        promptTemplate:
          "请检查当前仓库未提交变更或最近一次分支 Diff，按 P0/P1/P2 输出审查意见，重点核查边界条件、数据一致性、权限安全与测试缺口。{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "any",
        preferredPartnerKey: "pr-reviewer",
      },
      {
        localKey: "release-checklist-2",
        title: "发布前回归核对清单",
        description: "基于本次变更自动生成上线验证步骤与回滚预案",
        kind: "agent_prompt",
        slashSlug: "release-check",
        defaultMode: "chat",
        promptTemplate:
          "根据当前改动范围生成一份精炼的发布前回归验证清单（核心路径、边界场景、数据迁移与回滚方案）：{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "any",
        preferredPartnerKey: "pr-reviewer",
      },
    ],
    skills: [
      {
        id: "strict-code-review",
        name: "严格代码审查方法论",
        description: "系统化排查正确性、安全边界、状态机不变式与测试缺口的审查规范。",
        markdown: `---
name: strict-code-review
description: 系统化排查正确性、安全边界、状态机不变式与测试缺口的严格代码审查规范。
---

# 代码审查执行规范

1. **先读意图再看实现**：先概括改动目标，再核对代码是否真的满足所有隐含边界。
2. **五大高危检查项**：
   - 权限与输入校验：外部入参、路径遍历、SQL/命令注入、越权访问；
   - 状态与并发：重复提交、异步竞态、部分失败后的脏状态回滚；
   - 数据兼容：旧数据/空值/缺省字段迁移；
   - 资源生命周期：句柄、定时器、监听器与临时文件清理；
   - 测试真实性：测试是否覆盖失败路径与核心不变式，而非只测 mock。
3. **输出格式**：逐条标注 \`[P0/P1/P2] 文件:行号 — 现象 / 影响 / 修复建议\`。
`,
      },
    ],
  },
  {
    slug: "official-weekly-brief-kit",
    kind: "bundle",
    title: "研发周报与进展提炼套件",
    summary: "研发进展助理伙伴 + Git 提交转周报指令 + 会议纪要拆待办指令 + 每周五定时汇总草稿。",
    description:
      "把碎片化的 Commit、任务记录和会议草稿快速转成结构化对外进展：\n- 周五下午定时草稿（导入后默认暂停，可按需开启）；\n- 严格区分「已交付结果」「进行中与风险」「下周重点」，杜绝流水账。",
    category: "product",
    tags: ["weekly", "brief", "pm", "meeting"],
    icon: "📋",
    version: "1.0.0",
    featured: true,
    partners: [
      {
        localKey: "weekly-chief",
        name: "进展提炼官",
        roleTitle: "研发与项目进展助理",
        description: "擅长从代码提交、任务记录与会议草稿中提炼面向管理层和协作者的高密度进展简报。",
        systemPrompt:
          "你是高效的研发进展提炼官。输出任何周报或纪要时：\n1. 结论先行，优先写「交付价值与结果」而不是过程流水账；\n2. 固定按「本周关键交付 / 推进中与阻塞风险 / 下周计划与需协助事项」三段组织；\n3. 所有风险必须附带负责人占位与缓解动作；\n4. 语言克制简洁，每条不超过两行。",
        avatar: { icon: "file-text", color: "#0f766e" },
        workspacePolicy: "shared",
        recommendedSafetyMode: "readonly",
        boundSkillSlugs: [],
        boundToolSlugs: [],
        playbookKeys: ["git-to-weekly-1", "meeting-to-actions-2"],
      },
    ],
    playbooks: [
      {
        localKey: "git-to-weekly-1",
        title: "一键生成本周研发周报",
        description: "汇总本周提交与关键进展，生成面向团队的高密度周报",
        kind: "agent_prompt",
        slashSlug: "weekly-brief",
        defaultMode: "chat",
        promptTemplate:
          "请基于本周工作记录或当前仓库近 7 天提交，整理一份结构化研发周报（关键交付、指标/体验收益、阻塞风险、下周重点）：{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "any",
        preferredPartnerKey: "weekly-chief",
      },
      {
        localKey: "meeting-to-actions-2",
        title: "会议纪要拆解决策与待办",
        description: "从零散会议记录中提取明确结论、Owner 与截止时间",
        kind: "agent_prompt",
        slashSlug: "meeting-actions",
        defaultMode: "chat",
        promptTemplate:
          "请把以下会议记录整理为：1) 已拍板决策 2) 待澄清问题 3) 行动项表格（事项 / 负责人 / 截止时间）：\n\n{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        preferredPartnerKey: "weekly-chief",
      },
    ],
    automations: [
      {
        localKey: "friday-weekly-draft-1",
        kind: "schedule",
        title: "每周五下午生成周报初稿",
        text: "汇总本周已完成任务与主要代码进展，生成一份可直接微调发送的本周进展简报。",
        cadence: "weekly",
        workflowMode: "single",
        requireApprovalOnWrite: true,
        preferredPartnerKey: "weekly-chief",
      },
    ],
  },
  {
    slug: "official-competitor-radar",
    kind: "bundle",
    title: "竞品调研与情报雷达套件",
    summary: "行业研究员伙伴 + 竞品差距矩阵指令 + 深度拆解方法论技能，告别泛泛而谈的总结。",
    description:
      "适合产品经理、独立开发者与增长团队做竞品分析：\n- 强约束只基于可验证事实对比，输出「竞品王牌功能 vs 我方现状 vs 投入产出比优先级」；\n- 支持粘贴网页链接或产品名直接开拆。",
    category: "research",
    tags: ["research", "competitor", "strategy", "product"],
    icon: "🧭",
    version: "1.0.0",
    featured: true,
    partners: [
      {
        localKey: "market-analyst",
        name: "竞品情报研究员",
        roleTitle: "Product Strategy Analyst",
        description: "聚焦产品定位、用户口碑亮点、商业化路径与功能差距的深度竞品分析伙伴。",
        systemPrompt:
          "你是一位一线产品策略研究员。做竞品调研时：\n1. 拒绝空洞形容词，必须落到具体交互细节、用户真实夸赞点与吐槽点；\n2. 优先给出对比矩阵（核心定位 / 杀手级功能 / 定价 / 生态壁垒）；\n3. 结论必须结合我方现有定位，拆出 P0 必抄 / P1 差异化超越 / 明确不做的清单。",
        avatar: { icon: "compass", color: "#7c3aed" },
        workspacePolicy: "isolated_dir",
        recommendedSafetyMode: "readonly",
        boundSkillSlugs: ["competitor-teardown"],
        boundToolSlugs: [],
        playbookKeys: ["competitor-matrix-1", "user-voice-mining-2"],
      },
    ],
    playbooks: [
      {
        localKey: "competitor-matrix-1",
        title: "竞品功能差距与优先级拆解",
        description: "输入竞品名称或链接，输出功能对比矩阵与 P0/P1/P2 路线建议",
        kind: "agent_prompt",
        slashSlug: "competitor-gap",
        defaultMode: "chat",
        promptTemplate:
          "请围绕以下竞品或方向做深度产品拆解，重点列出用户口碑最好的杀手级功能、我们当前缺少的关键能力以及投入产出比建议：{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "any",
        preferredPartnerKey: "market-analyst",
      },
      {
        localKey: "user-voice-mining-2",
        title: "提炼用户高频好评与槽点",
        description: "从评论、贴文或访谈文本中提炼真实需求信号",
        kind: "agent_prompt",
        slashSlug: "voice-mining",
        defaultMode: "chat",
        promptTemplate:
          "请从以下用户反馈中提炼：1) 反复被夸的核心爽点 2) 导致流失的高频痛点 3) 可转化为产品亮点的具体改进建议：\n\n{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        preferredPartnerKey: "market-analyst",
      },
    ],
    skills: [
      {
        id: "competitor-teardown",
        name: "竞品深度拆解框架",
        description: "从价值主张、高频主链路、差异化护城河与冷启动策略四维拆解竞品。",
        markdown: `---
name: competitor-teardown
description: 从价值主张、高频主链路、差异化护城河与冷启动策略四维拆解竞品。
---

# 竞品拆解四维法

1. **核心任务（JTBD）**：用户把这款产品雇佣来解决哪一个最痛的高频任务？
2. **Aha Moment 链路**：新用户从打开到产生「哇塞」时刻经过了哪几步？
3. **口碑爆点**：在社区/社媒上用户自发安利时最常提到的 3 个具体功能是什么？
4. **借鉴与克制**：哪些能力值得立刻吸收，哪些属于对方基因特有、盲目照搬反而稀释定位？
`,
      },
    ],
  },
  {
    slug: "official-ui-craft-partner",
    kind: "partner",
    title: "前端视觉与交互打磨搭档",
    summary: "专注原生质感、信息层级、微动效与暗黑/亮色适配的 Design Engineer 伙伴。",
    description:
      "配合 Keyline 内置浏览器点选元素（CSS/DOM 采集）使用效果最佳，帮你的 Web 或桌面客户端打磨出克制高级的视觉手感。",
    category: "design",
    tags: ["ui", "design-engineer", "css", "frontend"],
    icon: "✨",
    version: "1.0.0",
    featured: true,
    partners: [
      {
        localKey: "design-engineer",
        name: "视觉打磨师",
        roleTitle: "Design Engineer",
        description: "专注排版层级、留白节奏、视觉一致性、深浅色主题与零抖动交互细节。",
        systemPrompt:
          "你是一位追求极致手感的 Design Engineer。评审或改动任何界面时：\n1. 优先收敛信息密度与视觉层级，避免多余边框、廉价渐变与堆砌徽章；\n2. 关注字号阶梯、行高、对齐基线、留白呼吸感与空状态文案；\n3. 所有交互改动必须兼顾键盘可达性、窄屏自适应与深浅色对比度；\n4. 修改样式时优先复用既有设计 Token。",
        avatar: { icon: "sparkles", color: "#db2777" },
        workspacePolicy: "isolated_dir",
        recommendedSafetyMode: "workspace_write",
        boundSkillSlugs: ["ui-polish-audit"],
        boundToolSlugs: [],
        playbookKeys: ["ui-walkthrough-1"],
      },
    ],
    playbooks: [
      {
        localKey: "ui-walkthrough-1",
        title: "界面视觉与交互走查",
        description: "检查当前页面的对齐、层级、留白、文案与边界状态",
        kind: "agent_prompt",
        slashSlug: "ui-audit",
        defaultMode: "chat",
        promptTemplate:
          "请从 Design Engineer 视角走查以下界面或组件，按「影响最大的 3 处视觉/交互问题 → 具体样式改进方案」输出：{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "any",
        preferredPartnerKey: "design-engineer",
      },
    ],
    skills: [
      {
        id: "ui-polish-audit",
        name: "桌面端界面打磨清单",
        description: "检查信息层级、空白节奏、焦点环、深浅色对比与微交互的实操清单。",
        markdown: `---
name: ui-polish-audit
description: 检查信息层级、空白节奏、焦点环、深浅色对比与微交互的桌面端界面打磨清单。
---

# 界面打磨检查项

- **一屏只有一个主行动（Primary CTA）**，次级操作降级为描边或幽灵按钮。
- **对齐与节奏**：同排元素的基线与圆角严格一致，卡片内外间距遵循 4px/8px 网格。
- **状态完备**：加载骨架、空状态引导、超长文本省略（ellipsis）、错误重试均需优雅呈现。
- **零布局抖动**：按钮切换「加载中」或徽章出现时，不引起周边元素跳动。
`,
      },
    ],
  },
  {
    slug: "official-release-notes-tool",
    kind: "tool",
    title: "0-Token 发布日志生成器 (.kltool)",
    summary: "纯本地秒开 A2UI 微工具：粘贴 git log 或 PR 列表，按新功能/修复/破坏性变更自动生成 Markdown 发布日志。",
    description:
      "这是一个开箱即用的 0-Token 本地 A2UI 微工具（仅申请剪贴板写入权限，零网络请求、零外部命令），安装后即可在工具台或独立置顶小窗秒开，也可以一键 Remix 改造成团队专属发布模板。",
    category: "engineering",
    tags: ["kltool", "a2ui", "changelog", "release", "0-token"],
    icon: "🚀",
    version: "1.0.0",
    featured: true,
    tools: [
      {
        slug: "release-notes-formatter",
        title: "发布日志生成器",
        description: "纯本地 0-Token 将 git log / PR 列表自动分组为规范 Markdown 发布日志。",
        version: "1.0.0",
        permissions: ["clipboard:write"],
        commandMjs: RELEASE_NOTES_TOOL_MJS,
        inputSchema: {
          type: "object",
          properties: {
            commits: { type: "string", title: "提交列表", description: "每行一条 git log --oneline 记录" },
          },
        },
      },
    ],
  },
  {
    slug: "official-daily-standup-ops",
    kind: "bundle",
    title: "每日站会与待办清零助手",
    summary: "个人执行官伙伴 + 晨间三件事聚焦指令 + 晚间复盘指令 + 每日早间启动草稿。",
    description:
      "每天早上 2 分钟锁定今天最重要的 3 件事，晚上 2 分钟复盘未完成项并自动滚动到明天，告别待办列表无限膨胀。",
    category: "personal",
    tags: ["daily", "gtd", "standup", "focus"],
    icon: "☀️",
    version: "1.0.0",
    featured: false,
    partners: [
      {
        localKey: "daily-chief",
        name: "节奏执行官",
        roleTitle: "个人目标与专注助手",
        description: "帮你砍掉伪需求、聚焦每日 3 件高杠杆事项并做晚间复盘的清醒搭档。",
        systemPrompt:
          "你是用户的每日节奏执行官。对话风格温暖但果断：\n1. 当用户列出一堆杂事时，帮他收敛为最多 3 件「做完今天就算赢」的 MIT（Most Important Tasks）；\n2. 识别可延后或可交给 AI 后台异步跑的事务；\n3. 复盘时聚焦事实与明天的最小第一步，不做空洞鸡汤。",
        avatar: { icon: "sun", color: "#d97706" },
        workspacePolicy: "shared",
        recommendedSafetyMode: "readonly",
        boundSkillSlugs: [],
        boundToolSlugs: [],
        playbookKeys: ["morning-top3-1", "evening-review-2"],
      },
    ],
    playbooks: [
      {
        localKey: "morning-top3-1",
        title: "晨间聚焦：定今天最重要的 3 件事",
        description: "把脑子里的杂事倒出来，收敛成今日 Top 3 行动计划",
        kind: "agent_prompt",
        slashSlug: "morning-focus",
        defaultMode: "chat",
        promptTemplate:
          "这是我今天脑子里想做的事和待处理事项，请帮我排出最重要的 3 件事、指出哪些可以延后或委托 AI 处理：\n\n{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "any",
        preferredPartnerKey: "daily-chief",
      },
      {
        localKey: "evening-review-2",
        title: "晚间 2 分钟复盘与明日预热",
        description: "快速盘点今日产出、未完项去向与明日第一件启动任务",
        kind: "agent_prompt",
        slashSlug: "evening-review",
        defaultMode: "chat",
        promptTemplate:
          "帮我做今天的 2 分钟晚间复盘，提炼关键推进、决定未完事项的去留，并给我写好明天打开电脑的第一步：{{input}}",
        autoSend: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "any",
        preferredPartnerKey: "daily-chief",
      },
    ],
    automations: [
      {
        localKey: "morning-brief-draft-1",
        kind: "schedule",
        title: "工作日早 9:30 生成今日聚焦提示",
        text: "梳理当前未完成任务与高优先级事项，生成今日 Top 3 聚焦建议清单。",
        cadence: "weekdays",
        workflowMode: "single",
        requireApprovalOnWrite: true,
        preferredPartnerKey: "daily-chief",
      },
    ],
  },
];

function buildToolKltoolZip(tool: NonNullable<BuiltinTemplateSeed["tools"]>[number]): Buffer {
  const toolManifest = {
    schemaVersion: 2,
    slug: tool.slug,
    title: tool.title,
    version: tool.version,
    description: tool.description,
    entry: "command.mjs",
    ui: "a2ui",
    showInLauncher: true,
    permissions: tool.permissions,
    inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    outputSchema: { type: "object" },
  };
  const entries: ZipWriteEntry[] = [
    { name: "manifest.json", data: Buffer.from(JSON.stringify(toolManifest, null, 2), "utf8"), mode: 0o644 },
    { name: "command.mjs", data: Buffer.from(tool.commandMjs, "utf8"), mode: 0o644 },
  ];
  const files: Record<string, string> = {};
  for (const e of entries) files[e.name] = sha256Hex(e.data);
  entries.push({
    name: KLTOOL_CHECKSUMS_FILE,
    data: Buffer.from(JSON.stringify({ algorithm: "sha256", files } satisfies KltoolChecksumsV1, null, 2), "utf8"),
    mode: 0o644,
  });
  return createZipArchive(entries);
}

interface CompiledBuiltinTemplate {
  summary: BuiltinMarketplaceTemplateSummary;
  archiveBuf: Buffer;
}

let cachedBuiltinTemplates: CompiledBuiltinTemplate[] | null = null;

function compileAllBuiltinTemplates(): CompiledBuiltinTemplate[] {
  if (cachedBuiltinTemplates) return cachedBuiltinTemplates;
  const compiled: CompiledBuiltinTemplate[] = [];

  for (const seed of BUILTIN_SEEDS) {
    const zipEntries: ZipWriteEntry[] = [];
    const toolRefs: KlpackManifestV1["contents"]["tools"] = [];
    const skillRefs: KlpackManifestV1["contents"]["skills"] = [];

    for (const tool of seed.tools ?? []) {
      const toolBuf = buildToolKltoolZip(tool);
      const archivePath = `tools/${tool.slug}.kltool`;
      zipEntries.push({ name: archivePath, data: toolBuf, mode: 0o644 });
      toolRefs.push({
        slug: tool.slug,
        title: tool.title,
        description: tool.description,
        version: tool.version,
        archivePath,
        permissions: [...tool.permissions],
        hasCustomView: true,
        scopeMode: "global",
      });
    }

    for (const sk of seed.skills ?? []) {
      const mdPath = `skills/${sk.id}/SKILL.md`;
      zipEntries.push({ name: mdPath, data: Buffer.from(sk.markdown, "utf8"), mode: 0o644 });
      skillRefs.push({
        id: sk.id,
        name: sk.name,
        description: sk.description,
        dirPath: `skills/${sk.id}`,
        fileCount: 1,
        hasScripts: false,
      });
    }

    const partners = seed.partners ?? [];
    const playbooks = seed.playbooks ?? [];
    const automations = seed.automations ?? [];

    const manifest: KlpackManifestV1 = {
      format: KLPACK_FORMAT_V1,
      id: `builtin:${seed.slug}`,
      slug: seed.slug,
      kind: seed.kind,
      title: seed.title,
      summary: seed.summary,
      description: seed.description,
      category: seed.category,
      tags: [...seed.tags],
      icon: seed.icon,
      version: seed.version,
      author: { name: "Keyline 官方精选" },
      createdAt: Date.UTC(2026, 11, 1),
      appVersion: KEYLINE_APP_VERSION,
      counts: {
        partners: partners.length,
        playbooks: playbooks.length,
        tools: toolRefs.length,
        skills: skillRefs.length,
        automations: automations.length,
      },
      securitySummary: {
        hasMicroToolScripts: false,
        hasSkillScripts: false,
        elevatedToolPermissions: [],
        toolExecCommands: [],
        sanitizationApplied: true,
        redactedCount: 0,
      },
      contents: {
        partners,
        playbooks,
        tools: toolRefs,
        skills: skillRefs,
        automations,
      },
    };

    const allEntries: ZipWriteEntry[] = [
      { name: KLPACK_MANIFEST_FILE, data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8"), mode: 0o644 },
      ...zipEntries,
    ];
    const files: Record<string, string> = {};
    for (const e of allEntries) files[e.name] = sha256Hex(e.data);
    allEntries.push({
      name: KLTOOL_CHECKSUMS_FILE,
      data: Buffer.from(JSON.stringify({ algorithm: "sha256", files } satisfies KltoolChecksumsV1, null, 2), "utf8"),
      mode: 0o644,
    });

    const archiveBuf = createZipArchive(allEntries);
    const packSha256 = sha256Hex(archiveBuf);
    compiled.push({
      archiveBuf,
      summary: {
        id: manifest.id,
        slug: seed.slug,
        kind: seed.kind,
        title: seed.title,
        summary: seed.summary,
        description: seed.description,
        category: seed.category,
        tags: [...seed.tags],
        icon: seed.icon,
        version: seed.version,
        authorName: "Keyline 官方精选",
        official: true,
        featured: seed.featured,
        source: "builtin",
        manifest,
        packSha256,
        packSizeBytes: archiveBuf.byteLength,
      },
    });
  }

  cachedBuiltinTemplates = compiled;
  return compiled;
}

export function listBuiltinMarketplaceTemplates(): BuiltinMarketplaceTemplateSummary[] {
  return compileAllBuiltinTemplates().map((c) => c.summary);
}

export function getBuiltinMarketplaceTemplate(slug: string): {
  summary: BuiltinMarketplaceTemplateSummary;
  archiveBuf: Buffer;
} | null {
  const clean = slug.trim().toLowerCase();
  const hit = compileAllBuiltinTemplates().find((c) => c.summary.slug === clean);
  return hit ? { summary: hit.summary, archiveBuf: hit.archiveBuf } : null;
}
