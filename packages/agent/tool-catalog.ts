import type { AgentTool } from "@earendil-works/pi-agent-core";
import { isReviewFraming } from "./follow-up.ts";
import { boundText, type Artifact } from "./protocol.ts";
import { EXTENSION_LIST, EXTENSION_USE, TOOL_CATALOG } from "./tool-names.ts";

const GROUPS = [
  { id: "reference", title: "附件、产物与历史", description: "Read a reference or find archived conversation when available." },
  { id: "memory", title: "记忆", description: "Search, inspect, or change Keyline memories and task history." },
  { id: "web", title: "联网", description: "Search public information or read a public web page when enabled." },
  { id: "background", title: "后台任务", description: "Choose how to handle lengthy independent work, check its result, or set up work the user explicitly asks to schedule." },
] as const;

type BuiltInGroup = typeof GROUPS[number]["id"];
type ToolSummary = { name: string; label?: string; description: string };
export type ExtensionEntry = {
  id: string;
  title: string;
  matchesInput: boolean;
  commands: ToolSummary[];
};

type ExtensionOverview = {
  total: number;
  nextPage?: number;
  items: { id: string; title: string; commandCount: number; matchesInput: boolean }[];
};

type CapabilityEvidenceScope = "overview" | "inventory";

export function capabilityEvidenceScope(text: string): CapabilityEvidenceScope | undefined {
  const normalized = text.normalize("NFKC").trim().replace(/[?!。！]+$/u, "");
  const clauses = normalized.split(/[\n。！？!?，,]/u).map((clause) => clause.trim());
  // A standalone status question may follow review wording, but must not consume a separate task.
  const question = clauses.slice(0, -1).every(isReviewFraming) ? clauses.at(-1)! : normalized;
  const asksForInventory = [
    /^(?:(?:请)?(?:列出|列一下|看看|查一下)|给我看)\s*(?:当前|本机|Keyline\s*)?(?:所有|全部)?(?:启用的|已启用的|可用的|已安装的)?(?:插件|扩展)(?:列表|清单)?$/iu,
    /^(?:你(?:现在|目前)?(?:能|可以)(?:调用|使用|用|调)|(?:当前|现在|本机)?有)(?:哪些|什么)(?:可用的)?(?:插件|扩展)[吗呢]?$/u,
    /^(?:当前|本机|Keyline\s*)?(?:启用的|已启用的|可用的)?(?:插件|扩展)(?:列表|清单|有(?:哪些|什么))$/iu,
    /^(?:what|which) (?:keyline )?(?:extensions|plugins) (?:can you use|can you call|are (?:available|enabled))$/iu,
    /^(?:please )?list (?:all |the |enabled |available )*(?:keyline )?(?:extensions|plugins)$/iu,
  ].some((pattern) => pattern.test(question));
  if (asksForInventory) return "inventory";

  return [
    /^(?:请问\s*)?你(?:现在|目前|到底|实际|都|还)*(?:能|可以)(?:帮我)?(?:做|干)(?:些|点)?(?:什么|啥|哪些|哪几类)(?:事|事情|工作|任务)?[呢吗]?$/u,
    /^(?:(?:平时|平常|日常|工作中|办公时)[^，,。!?\n]{0,10}[，,]\s*)?(?:有)?(?:什么|哪些|哪几?类)[^，,。!?\n]{0,16}(?:能|可以)(?:让)?(?:我)?(?:直接)?(?:交给|托付给)你(?:来?(?:做|处理|办))?[呢吗]?$/u,
    /^(?:那[，,]?\s*)?(?:你(?:现在|目前|实际|到底)*)?(?:能(?:不能)?|可不可以|可以)(?:调用|使用|用|调)(?:我(?:电脑|桌面端|本机)上?(?:的)?|Keyline\s*(?:的)?)?(?:其他|已安装的|已启用的|哪些|哪几个|什么)*(?:扩展|插件)[吗呢]?$/iu,
    /^(?:what can you (?:actually |currently |still )?(?:do|help me (?:do|with))|what are you capable of)(?: (?:right now|on my (?:computer|mac)))?$/iu,
    /^(?:what|which) (?:kind(?:s)? of )?(?:work|tasks|things) (?:can|could|should) i (?:delegate|hand over|leave) to you$/iu,
    /^can you (?:use|call|run) (?:the |other |installed |enabled )*(?:keyline )?(?:extensions|plugins)(?: on my (?:computer|mac))?$/iu,
  ].some((pattern) => pattern.test(question)) ? "overview" : undefined;
}

function readExtensionOverview(value: unknown): ExtensionOverview {
  const overview = value as ExtensionOverview | null;
  if (!overview || !Array.isArray(overview.items) || !Number.isSafeInteger(overview.total)) {
    throw new Error("扩展列表返回的数据无效。");
  }
  return overview;
}

export function hasDeclaredDesktopActions(value: unknown): boolean {
  return readExtensionOverview(value).items.some(({ commandCount }) => commandCount > 0);
}

export function extensionInventoryEvidence(value: unknown): string {
  const overview = readExtensionOverview(value);
  const items = overview.items.map(({ id, title, commandCount, matchesInput }) => ({
    id, title: boundText(title, 144), commandCount, matchesInput,
  }));
  return JSON.stringify({ items, total: overview.total, ...(overview.nextPage ? { nextPage: overview.nextPage } : {}) });
}

export interface SkillCatalogActionInput {
  skillId?: unknown;
  offset?: unknown;
  filePath?: unknown;
  action?: unknown;
  query?: unknown;
  target?: unknown;
  source?: unknown;
  subpath?: unknown;
  ref?: unknown;
  enabled?: unknown;
  syncAll?: unknown;
  forceOverwriteLocal?: unknown;
}

interface CatalogOptions {
  skills: (callId: string, input: SkillCatalogActionInput) => unknown | Promise<unknown>;
  builtIns: Record<BuiltInGroup, AgentTool[]>;
  exportExtensions(): Promise<ExtensionEntry[]>;
  loadExtension(extensionId: string): Promise<AgentTool[]>;
  activate(group: BuiltInGroup | "extension", tools: AgentTool[]): void;
  save(text: string): Artifact;
}

function reply(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: undefined };
}

function summarize(tools: ToolSummary[]) {
  return tools.map(({ name, label }) => ({ name, label }));
}

function listItems(tools: ToolSummary[]) {
  return tools.map(({ name, label, description }) =>
    `- **${label ?? name}** (${name})${description ? ` — ${description.replace(/\s+/g, " ")}` : ""}`);
}

function exportCatalog(builtIns: CatalogOptions["builtIns"], extensions: ExtensionEntry[]) {
  const extensionCount = extensions.reduce((total, { commands }) => total + commands.length, 0);
  const builtInCount = 2 + Number(extensions.length > 0) +
    GROUPS.reduce((total, { id }) => total + builtIns[id].length, 0);
  const sections = [
    "# 可用工具目录",
    `共 ${builtInCount + extensionCount} 个工具，包含 ${builtInCount} 个本体工具和 ${extensionCount} 个扩展命令。`,
    "## 本体",
    `- **工具目录** (${TOOL_CATALOG}) — 查询并加载工具。`,
    `- **查找扩展** (${EXTENSION_LIST}) — 列出或搜索已启用的扩展。`,
    ...(extensions.length ? [`- **使用扩展** (${EXTENSION_USE}) — 打开所选扩展的页面，或读取它的匹配结果。`] : []),
    ...GROUPS.flatMap(({ id, title }) => builtIns[id].length ? [`### ${title}`, ...listItems(builtIns[id])] : []),
    "## 已启用扩展",
    ...extensions.flatMap(({ title, id, matchesInput, commands }) => [
      `### ${title} (${id})`,
      matchesInput ? "可打开页面，也可查询匹配结果。" : "可打开页面。",
      ...listItems(commands),
    ]),
  ];
  return { text: sections.join("\n\n") + "\n", builtInCount, extensionCount };
}

export function extensionList(list: (query: string, page: number) => Promise<unknown>): AgentTool {
  return {
    name: EXTENSION_LIST,
    label: "查找扩展",
    description: "Find an enabled Keyline extension for the user's task, or look up the current inventory when asked. Results give extension IDs and command counts. Load one extension's commands with tool_catalog when its exact operations are needed.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 160, description: "Optional search of extension names and capabilities." },
        page: { type: "integer", minimum: 1, description: "Page number. Starts at 1." },
      },
      additionalProperties: false,
    },
    replay: "never",
    async execute(_id, raw, signal) {
      signal?.throwIfAborted();
      const { query = "", page = 1 } = raw as Record<string, unknown>;
      if (typeof query !== "string" || Buffer.byteLength(query) > 640 || typeof page !== "number" ||
          !Number.isSafeInteger(page) || page < 1) throw new Error("扩展目录查询参数无效。");
      const result = await list(query, page);
      signal?.throwIfAborted();
      return reply(result);
    },
  };
}

export function toolCatalog(options: CatalogOptions): AgentTool {
  const { builtIns } = options;
  return {
    name: TOOL_CATALOG,
    label: "查询工具目录",
    description: "Discover tools and manage/read skills. Use scope='skills' to list/read skills by skillId (+ optional filePath), OR pass action='search_remote'|'install'|'check_updates'|'sync'|'set_enabled' to search SkillHub/GitHub, install skills from SkillHub/GitHub URLs or slugs, check updates, or sync skills. Use groups for tool categories, memory or background for their tools, extension with one extensionId for its commands, or all for the full tool directory.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["groups", "reference", "memory", "web", "background", "extension", "skills", "all"] },
        skillId: { type: "string", maxLength: 64, description: "Skill ID for reading, syncing, or toggling enabled state." },
        filePath: { type: "string", maxLength: 512, description: "Optional relative path inside a skill folder (e.g. 'references/guide.md', 'scripts/build.py')." },
        offset: { type: "integer", minimum: 0, description: "For a long skill or file, pass its nextOffset to continue reading." },
        action: { type: "string", enum: ["search_remote", "install", "check_updates", "sync", "set_enabled"], description: "Optional management action for scope='skills' when user asks to search, install (SkillHub/GitHub), check updates, sync, or toggle a skill." },
        query: { type: "string", maxLength: 512, description: "Keyword or repo/SkillHub URL for action='search_remote'." },
        target: { type: "string", maxLength: 1024, description: "SkillHub slug, @namespace/slug, skillhub.cn URL, GitHub/Git URL, or local directory for action='install'." },
        source: { type: "string", enum: ["auto", "skillhub", "git", "local"], description: "Optional source hint for action='install'." },
        subpath: { type: "string", maxLength: 512, description: "Optional subdirectory inside a Git repo for action='install'." },
        ref: { type: "string", maxLength: 128, description: "Optional Git branch/tag for action='install'." },
        enabled: { type: "boolean", description: "Target enabled state for action='set_enabled'." },
        syncAll: { type: "boolean", description: "Update all outdated skills for action='sync'." },
        forceOverwriteLocal: { type: "boolean", description: "Overwrite local modifications for action='sync'." },
        extensionId: { type: "string", maxLength: 100, description: "One exact extension ID, for extension." },
      },
      required: ["scope"], additionalProperties: false,
    },
    replay: "never",
    async execute(_id, raw, signal) {
      signal?.throwIfAborted();
      const { scope, extensionId } = raw as Record<string, unknown>;
      if (scope === "skills") {
        const input = raw as SkillCatalogActionInput;
        const result = await options.skills(_id, input);
        signal?.throwIfAborted();
        return reply(result);
      }
      if (scope === "groups") {
        return reply({ groups: [
          ...GROUPS.map((group) => ({ ...group, available: builtIns[group.id].length > 0 })),
          { id: "extension", title: "扩展", description: "List or search enabled extensions with extension_list, then load one by ID.", available: true },
        ] });
      }
      if (scope === "extension") {
        if (typeof extensionId !== "string" || extensionId.length > 100 || !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(extensionId)) {
          throw new Error("请选择一个有效的扩展 ID。");
        }
        const tools = await options.loadExtension(extensionId);
        signal?.throwIfAborted();
        options.activate("extension", tools);
        return reply({ scope, extensionId, tools: summarize(tools) });
      }
      if (scope === "all") {
        const extensions = await options.exportExtensions();
        signal?.throwIfAborted();
        const { text, builtInCount, extensionCount } = exportCatalog(builtIns, extensions);
        return reply({
          total: builtInCount + extensionCount, builtInCount, extensionCount,
          enabledExtensions: extensions.length, artifact: options.save(text),
        });
      }
      if (scope === "reference" || scope === "memory" || scope === "web" || scope === "background") {
        const tools = builtIns[scope];
        if (!tools.length) return reply({ scope, tools: [], available: false });
        options.activate(scope, tools);
        return reply({ scope, tools: summarize(tools) });
      }
      throw new Error("未知的工具目录范围。");
    },
  };
}
