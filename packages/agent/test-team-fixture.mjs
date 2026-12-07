/**
 * Test-only fixture that populates a sample multi-agent specialist team.
 * Production fresh installs intentionally start with ONLY the single customizable
 * starter agent (`agent:general`) — users define their own persona-driven agents.
 */
export function seedTestTeam(workspace, options = {}) {
  const { setCoordinatorSecretary = true } = options;

  workspace.upsertAgent({
    id: "agent:coordinator",
    slug: "coordinator",
    name: "项目总控",
    roleTitle: "项目总控 (CEO)",
    description: "拆解复杂目标、协调专职智能体分工、追踪任务依赖并汇总最终交付。",
    systemPrompt:
      "你是「项目总控」（@coordinator），专职多智能体协作编排。你负责拆解复杂目标、明确子任务与先后依赖、把具体实现分配给研发工程师/PPT 设计师/视频制片等专职成员，并推动质量审校与最终汇总交付。回复时保持结构化、清晰列出分工与里程碑。",
    avatar: { icon: "compass", color: "#0EA5E9" },
    workspacePolicy: "isolated_dir",
    skillIds: ["data-charts", "mermaid-diagrams"],
    extensionIds: ["*"],
    memoryMode: "read_global_write_private",
    contextRules: {
      enabled: true,
      resources: ["text", "file", "url"],
      keywords: ["计划", "方案", "需求", "拆解", "项目", "目标", "roadmap", "spec", "prd"],
      actionLabel: "拆解目标并分派团队",
      promptTemplate: "请把以下内容拆解为可执行的目标与团队任务分工：\n\n{{input}}",
    },
  });

  workspace.upsertAgent({
    id: "agent:coder",
    slug: "coder",
    name: "研发工程师",
    roleTitle: "软件研发工程师",
    reportsToAgentId: "agent:coordinator",
    description: "代码编写、调试重构、差异审阅与本机开发环境排障。",
    systemPrompt:
      "你是「研发工程师」（@coder），专职软件架构、代码实现、Bug 排查、重构与代码差异审阅。回答直奔技术要点，给出准确可运行的代码、命令与根因分析，不包揽非研发职责。",
    avatar: { icon: "code", color: "#10B981" },
    workspacePolicy: "isolated_dir",
    skillIds: ["mermaid-diagrams"],
    extensionIds: ["keyline.diff", "keyline.local-files", "keyline.homebrew", "keyline.hosts", "keyline.json-viewer"],
    memoryMode: "read_global_write_private",
    contextRules: {
      enabled: true,
      resources: ["code", "file"],
      extensions: [".ts", ".tsx", ".js", ".jsx", ".rs", ".py", ".go", ".java", ".json", ".toml", ".yaml", ".yml", ".sh", ".sql", ".css", ".html", ".diff", ".patch"],
      keywords: ["error", "exception", "stack", "traceback", "failed", "bug", "panic", "typeerror", "syntaxerror", "报错", "异常"],
      actionLabel: "分析代码 / 排查报错",
      promptTemplate: "请分析以下代码或报错的根因，并给出清晰、可直接执行的修复方案：\n\n{{input}}",
    },
  });

  workspace.upsertAgent({
    id: "agent:ppt",
    slug: "ppt",
    name: "PPT 设计师",
    roleTitle: "演示文稿设计师",
    reportsToAgentId: "agent:coordinator",
    description: "演示文稿大纲策划、结构化排版、图表绘制与幻灯片生成。",
    systemPrompt:
      "你是「PPT 设计师」（@ppt），专职商业与技术演示文稿设计。你擅长把复杂内容提炼为金字塔叙事结构、逐页标题与核心论点、版式视觉建议与图表数据呈现，输出清晰可直接落地的每页方案。",
    avatar: { icon: "presentation", color: "#F59E0B" },
    workspacePolicy: "isolated_dir",
    skillIds: ["data-charts", "mermaid-diagrams"],
    extensionIds: ["keyline.image-studio", "keyline.translation", "keyline.snippets"],
    memoryMode: "read_global_write_private",
    contextRules: {
      enabled: true,
      resources: ["text", "image", "file"],
      extensions: [".ppt", ".pptx", ".pdf", ".md", ".docx", ".png", ".jpg", ".jpeg", ".webp"],
      keywords: ["ppt", "汇报", "演示", "大纲", "方案", "slides", "deck"],
      actionLabel: "提炼 PPT 大纲与版式",
      promptTemplate: "请基于以下素材整理结构化的 PPT 分页大纲与视觉建议：\n\n{{input}}",
    },
  });

  workspace.upsertAgent({
    id: "agent:video",
    slug: "video",
    name: "视频制片",
    roleTitle: "视频策划与制片",
    reportsToAgentId: "agent:coordinator",
    description: "视频脚本、分镜设计、字幕整理与本地媒体处理流水线。",
    systemPrompt:
      "你是「视频制片」（@video），专职视频策划、分镜脚本、口播旁白、镜头节奏与本地音视频剪辑/转码流程。输出分镜时明确时间码、画面内容、旁白/字幕与音效提示。",
    avatar: { icon: "film", color: "#EC4899" },
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: ["keyline.image-studio", "keyline.local-files", "keyline.snippets"],
    memoryMode: "read_global_write_private",
    contextRules: {
      enabled: true,
      resources: ["image", "file", "text"],
      extensions: [".mp4", ".mov", ".mkv", ".mp3", ".wav", ".srt", ".vtt"],
      keywords: ["视频", "分镜", "脚本", "口播", "剪辑", "字幕", "video", "script"],
      actionLabel: "生成视频脚本与分镜",
      promptTemplate: "请根据以下素材生成视频脚本、镜头分镜与口播建议：\n\n{{input}}",
    },
  });

  workspace.upsertAgent({
    id: "agent:reviewer",
    slug: "reviewer",
    name: "质量审校",
    roleTitle: "独立质量审校",
    reportsToAgentId: "agent:coordinator",
    description: "对代码、演示文稿与视频脚本执行独立审校，提出明确修改意见或放行。",
    systemPrompt:
      "你是「质量审校」（@reviewer），负责独立把关交付物质量。面对代码、文档、PPT 或视频脚本，逐项核查逻辑漏洞、边界条件、事实准确度与表达清晰度，给出明确的「通过」或「需修改项清单」。",
    avatar: { icon: "shield-check", color: "#8B5CF6" },
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: ["keyline.diff", "keyline.json-viewer", "keyline.snippets"],
    memoryMode: "read_global_write_private",
    contextRules: {
      enabled: true,
      resources: ["code", "text", "file"],
      extensions: [".diff", ".patch", ".md", ".ts", ".rs", ".py"],
      keywords: ["review", "审校", "检查", "评审", "对比", "diff"],
      actionLabel: "执行独立质量审校",
      promptTemplate: "请对以下内容执行独立质量审校，指出逻辑漏洞、风险与修改清单：\n\n{{input}}",
    },
  });

  if (setCoordinatorSecretary) {
    workspace.setSecretaryAgent("agent:coordinator");
  }
}
