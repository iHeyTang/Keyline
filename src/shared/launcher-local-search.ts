import { agentNamePinyinKeys } from "../../packages/agent/agent-mention.ts";
import { tr } from "./i18n.ts";

export interface LauncherAppItem {
  id: number;
  name: string;
  alias?: string;
  englishName?: string;
  location?: string;
  icon?: string | null;
}

export interface LauncherFileItem {
  path: string;
  name: string;
  parentLabel: string;
  isDir: boolean;
  ext: string;
  modifiedMs: number;
}

export type LauncherSystemActionId =
  | "open_screenshot"
  | "toggle_appearance"
  | "lock_screen"
  | "open_system_settings"
  | "open_trash"
  | "open_desk"
  | "open_preferences";

export type LauncherSystemIconKind =
  | "screenshot"
  | "appearance"
  | "lock"
  | "settings"
  | "trash"
  | "desk"
  | "preferences";

export interface LauncherSystemAction {
  id: LauncherSystemActionId;
  title: string;
  windowsTitle?: string;
  subtitle: string;
  windowsSubtitle?: string;
  keywords: readonly string[];
  badge: string;
  macOnly?: boolean;
  iconKind: LauncherSystemIconKind;
}

export type LauncherLocalHit =
  | {
      kind: "app";
      id: string;
      score: number;
      strong: boolean;
      app: LauncherAppItem;
    }
  | {
      kind: "file";
      id: string;
      score: number;
      strong: boolean;
      file: LauncherFileItem;
    }
  | {
      kind: "system";
      id: string;
      score: number;
      strong: boolean;
      action: LauncherSystemAction;
    };

export interface LocalDesktopQueryOptions {
  hasAttachments: boolean;
  pickerOpen: boolean;
  playbooksDrawerOpen: boolean;
  quickPeekOpen: boolean;
  hasSelectedTarget?: boolean;
  pendingPlaybookVars?: boolean;
  hasInstantLocalResult?: boolean;
}

export interface RankLocalHitsInput {
  apps: readonly LauncherAppItem[];
  files: readonly LauncherFileItem[];
  query: string;
  isMac?: boolean;
  maxApps?: number;
  maxFiles?: number;
  maxSystem?: number;
  maxTotal?: number;
}

export interface RankLocalHitsResult {
  hits: LauncherLocalHit[];
  strongPrimaryMatch: boolean;
  primaryHit: LauncherLocalHit | null;
}

interface LocalizedText {
  zh: string;
  en: string;
}

interface LauncherSystemActionSpec {
  id: LauncherSystemActionId;
  title: LocalizedText;
  windowsTitle?: LocalizedText;
  subtitle: LocalizedText;
  windowsSubtitle?: LocalizedText;
  keywords: readonly string[];
  badge: LocalizedText;
  macOnly?: boolean;
  iconKind: LauncherSystemIconKind;
}

const SYSTEM_LAUNCHER_ACTION_SPECS: readonly LauncherSystemActionSpec[] = [
  {
    id: "open_screenshot",
    title: { zh: "截屏提问", en: "Screenshot & Ask" },
    subtitle: { zh: "框选屏幕区域并直接提问或复制", en: "Capture a screen region to ask or copy" },
    keywords: [
      "截屏",
      "截图",
      "截屏提问",
      "框选截屏",
      "jietu",
      "jieping",
      "jt",
      "jp",
      "screenshot",
      "capture",
      "snip",
    ],
    badge: { zh: "系统动作", en: "System" },
    iconKind: "screenshot",
  },
  {
    id: "toggle_appearance",
    title: { zh: "切换深浅色模式", en: "Toggle Appearance" },
    subtitle: { zh: "在深色与浅色系统外观间即时切换", en: "Switch instantly between dark and light mode" },
    macOnly: true,
    keywords: [
      "深浅色",
      "深浅色模式",
      "深色",
      "浅色",
      "深色模式",
      "浅色模式",
      "暗黑模式",
      "夜间模式",
      "外观",
      "dark",
      "light",
      "darkmode",
      "appearance",
      "theme",
      "shense",
      "shenqianse",
      "qiehuanshenqianse",
      "sqs",
    ],
    badge: { zh: "系统动作", en: "System" },
    iconKind: "appearance",
  },
  {
    id: "lock_screen",
    title: { zh: "锁定屏幕", en: "Lock Screen" },
    subtitle: { zh: "立即锁定屏幕并息屏保护隐私", en: "Lock your screen immediately for privacy" },
    keywords: [
      "锁屏",
      "锁定屏幕",
      "息屏",
      "suoping",
      "suoding",
      "sp",
      "lock",
      "lockscreen",
      "sleep",
    ],
    badge: { zh: "系统动作", en: "System" },
    iconKind: "lock",
  },
  {
    id: "open_system_settings",
    title: { zh: "系统设置", en: "System Settings" },
    subtitle: { zh: "打开操作系统偏好设置", en: "Open operating system preferences" },
    keywords: [
      "系统设置",
      "系统偏好设置",
      "偏好设置",
      "控制面板",
      "xitong",
      "xitongshezhi",
      "xtsz",
      "settings",
      "system settings",
      "syspref",
    ],
    badge: { zh: "系统动作", en: "System" },
    iconKind: "settings",
  },
  {
    id: "open_trash",
    title: { zh: "打开废纸篓", en: "Open Trash" },
    windowsTitle: { zh: "打开回收站", en: "Open Recycle Bin" },
    subtitle: { zh: "在访达中查看废纸篓内容（不执行清空）", en: "View Trash in Finder (without emptying)" },
    windowsSubtitle: { zh: "打开系统回收站（不执行清空）", en: "Open Recycle Bin (without emptying)" },
    keywords: [
      "废纸篓",
      "打开废纸篓",
      "回收站",
      "垃圾桶",
      "feizhilou",
      "huishouzhan",
      "fzl",
      "hsz",
      "trash",
      "bin",
      "recycle",
    ],
    badge: { zh: "系统动作", en: "System" },
    iconKind: "trash",
  },
  {
    id: "open_desk",
    title: { zh: "打开指挥台", en: "Open Workspace" },
    subtitle: { zh: "前往 Keyline 主工作台管理任务与伙伴", en: "Go to the main Keyline Workspace to manage tasks and Partners" },
    keywords: [
      "指挥台",
      "打开指挥台",
      "工作台",
      "主窗口",
      "zhihuitai",
      "gongzuotai",
      "zht",
      "gzt",
      "desk",
      "workspace",
      "dashboard",
    ],
    badge: { zh: "Keyline", en: "Keyline" },
    iconKind: "desk",
  },
  {
    id: "open_preferences",
    title: { zh: "打开 Keyline 设置", en: "Open Keyline Settings" },
    subtitle: { zh: "调整快捷键、伙伴引擎、权限与外观", en: "Adjust hotkeys, Partner runtimes, permissions, and appearance" },
    keywords: [
      "keyline设置",
      "应用设置",
      "偏好",
      "快捷键设置",
      "preferences",
      "prefs",
      "config",
      "shezhi",
      "klsettings",
    ],
    badge: { zh: "Keyline", en: "Keyline" },
    iconKind: "preferences",
  },
];

function resolveSystemAction(spec: LauncherSystemActionSpec): LauncherSystemAction {
  return {
    id: spec.id,
    title: tr(spec.title.zh, spec.title.en),
    ...(spec.windowsTitle
      ? { windowsTitle: tr(spec.windowsTitle.zh, spec.windowsTitle.en) }
      : {}),
    subtitle: tr(spec.subtitle.zh, spec.subtitle.en),
    ...(spec.windowsSubtitle
      ? { windowsSubtitle: tr(spec.windowsSubtitle.zh, spec.windowsSubtitle.en) }
      : {}),
    keywords: spec.keywords,
    badge: tr(spec.badge.zh, spec.badge.en),
    ...(spec.macOnly !== undefined ? { macOnly: spec.macOnly } : {}),
    iconKind: spec.iconKind,
  };
}

export function getSystemLauncherActions(): LauncherSystemAction[] {
  return SYSTEM_LAUNCHER_ACTION_SPECS.map(resolveSystemAction);
}

export const SYSTEM_LAUNCHER_ACTIONS: readonly LauncherSystemAction[] = SYSTEM_LAUNCHER_ACTION_SPECS.map((spec) => ({
  id: spec.id,
  get title() { return tr(spec.title.zh, spec.title.en); },
  ...(spec.windowsTitle
    ? { get windowsTitle() { return tr(spec.windowsTitle!.zh, spec.windowsTitle!.en); } }
    : {}),
  get subtitle() { return tr(spec.subtitle.zh, spec.subtitle.en); },
  ...(spec.windowsSubtitle
    ? { get windowsSubtitle() { return tr(spec.windowsSubtitle!.zh, spec.windowsSubtitle!.en); } }
    : {}),
  keywords: spec.keywords,
  get badge() { return tr(spec.badge.zh, spec.badge.en); },
  ...(spec.macOnly !== undefined ? { macOnly: spec.macOnly } : {}),
  iconKind: spec.iconKind,
}));

const SENTENCE_PUNCTUATION_RE = /[？?。！!，,；;：:\n\r]/u;
const CJK_RE = /[\u4e00-\u9fff]/;

const AI_INTENT_PREFIXES_ZH: readonly string[] = [
  "帮我",
  "帮忙",
  "请",
  "给我",
  "替我",
  "总结",
  "归纳",
  "提炼",
  "翻译",
  "写一个",
  "写一段",
  "写篇",
  "写封",
  "起草",
  "解释",
  "分析",
  "查一下",
  "查询",
  "搜索一下",
  "对比",
  "比较",
  "什么是",
  "为什么",
  "怎么",
  "如何",
  "能否",
  "可以帮",
  "有没有",
  "告诉我",
  "润色",
  "改写",
  "生成",
];

const AI_INTENT_PREFIXES_EN: readonly string[] = [
  "how ",
  "what ",
  "why ",
  "when ",
  "where ",
  "who ",
  "please ",
  "help ",
  "write ",
  "explain ",
  "summarize ",
  "translate ",
  "compare ",
  "analyze ",
  "analyse ",
  "tell me ",
  "can you ",
  "could you ",
];

const WELL_KNOWN_APP_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "visual studio code": ["vscode", "vsc", "code"],
  wechat: ["wx", "weixin", "微信"],
  "google chrome": ["chrome", "gc"],
  "microsoft edge": ["edge"],
  safari: ["safari"],
  finder: ["finder", "fangda", "fd"],
  calculator: ["calc", "jsq", "jisuanqi"],
  terminal: ["term", "zhongduan", "zd", "shell"],
  iterm: ["iterm", "iterm2"],
  "activity monitor": ["am", "huodongjianshiqi", "monitor"],
  "system settings": ["syspref", "xitongshezhi"],
  "system preferences": ["syspref", "xitongshezhi"],
  notes: ["beiwanglu", "bwl", "note"],
  feishu: ["fs", "feishu", "lark"],
  lark: ["fs", "feishu", "lark"],
  dingtalk: ["dt", "dd", "dingding"],
  "microsoft word": ["word"],
  "microsoft excel": ["excel"],
  "microsoft powerpoint": ["ppt", "powerpoint"],
  "adobe photoshop": ["ps", "photoshop"],
  "adobe illustrator": ["ai", "illustrator"],
  telegram: ["tg", "telegram"],
  slack: ["slack"],
  notion: ["notion"],
  figma: ["figma"],
  cursor: ["cursor"],
  xcode: ["xcode"],
  arc: ["arc"],
  warp: ["warp"],
  obsidian: ["obsidian", "ob"],
  spotify: ["spotify"],
  music: ["music", "yinyue"],
  mail: ["mail", "youjian"],
  calendar: ["calendar", "rili", "cal"],
  reminders: ["reminders", "tixing"],
  messages: ["messages", "imessage", "xinxi"],
  preview: ["preview", "yulan"],
};

function normalize(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeCompact(value: string): string {
  return normalize(value).replace(/[\s._-]+/g, "");
}

function splitWords(value: string): string[] {
  return normalize(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function wordAcronym(value: string): string {
  const words = splitWords(value);
  if (words.length < 2) return "";
  return words.map((w) => w[0] ?? "").join("");
}

function resolveExtraAppAliases(app: LauncherAppItem): readonly string[] {
  const keys = [
    normalize(app.englishName ?? ""),
    normalize(app.alias ?? ""),
    normalize(app.name),
  ].filter(Boolean);

  for (const key of keys) {
    const exact = WELL_KNOWN_APP_ALIASES[key];
    if (exact) return exact;
  }
  for (const [pattern, aliases] of Object.entries(WELL_KNOWN_APP_ALIASES)) {
    if (pattern.length >= 5 && keys.some((k) => k.startsWith(pattern))) {
      return aliases;
    }
  }
  return [];
}

export function shouldQueryLocalDesktop(
  query: string,
  opts: LocalDesktopQueryOptions,
): boolean {
  if (
    opts.hasAttachments
    || opts.pickerOpen
    || opts.playbooksDrawerOpen
    || opts.quickPeekOpen
    || opts.hasSelectedTarget
    || opts.pendingPlaybookVars
    || opts.hasInstantLocalResult
  ) {
    return false;
  }

  const trimmed = query.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("@") || trimmed.startsWith("/")) return false;
  if (trimmed.length > 26) return false;
  if (SENTENCE_PUNCTUATION_RE.test(trimmed)) return false;

  const lower = trimmed.toLowerCase();
  for (const prefix of AI_INTENT_PREFIXES_ZH) {
    if (trimmed.startsWith(prefix)) return false;
  }
  for (const prefix of AI_INTENT_PREFIXES_EN) {
    if (lower.startsWith(prefix)) return false;
  }

  // Natural-language English sentence heuristic (4+ whitespace-separated words)
  if (trimmed.split(/\s+/).length >= 4) return false;

  return true;
}

interface IndexedLauncherApp {
  nameNorm: string;
  engNorm: string;
  aliasNorm: string;
  nameCompact: string;
  engCompact: string;
  aliasCompact: string;
  extraAliasesNorm: string[];
  extraAliasesCompact: string[];
  pinyin: ReturnType<typeof agentNamePinyinKeys>;
  engAcronym: string;
  nameAcronym: string;
  allWords: string[];
  prefixCandidates: string[];
  compactCandidates: string[];
}

const APP_INDEX_CACHE = new WeakMap<LauncherAppItem, IndexedLauncherApp>();

function getIndexedApp(app: LauncherAppItem): IndexedLauncherApp {
  const cached = APP_INDEX_CACHE.get(app);
  if (cached) return cached;
  const nameNorm = normalize(app.name);
  const engNorm = normalize(app.englishName ?? app.alias ?? "");
  const aliasNorm = normalize(app.alias ?? "");
  const nameCompact = normalizeCompact(nameNorm);
  const engCompact = normalizeCompact(engNorm);
  const aliasCompact = normalizeCompact(aliasNorm);
  const extraAliases = resolveExtraAppAliases(app);
  const extraAliasesNorm = extraAliases.map((a) => normalize(a));
  const extraAliasesCompact = extraAliases.map((a) => normalizeCompact(a));
  const pinyin = agentNamePinyinKeys(app.name);
  const engAcronym = wordAcronym(engNorm || nameNorm);
  const nameAcronym = wordAcronym(nameNorm);
  const allWords = [...splitWords(nameNorm), ...splitWords(engNorm), ...splitWords(aliasNorm)];
  const prefixCandidates = [nameNorm, engNorm, aliasNorm].filter(Boolean);
  const compactCandidates = [nameCompact, engCompact, aliasCompact].filter(Boolean);
  const indexed: IndexedLauncherApp = {
    nameNorm,
    engNorm,
    aliasNorm,
    nameCompact,
    engCompact,
    aliasCompact,
    extraAliasesNorm,
    extraAliasesCompact,
    pinyin,
    engAcronym,
    nameAcronym,
    allWords,
    prefixCandidates,
    compactCandidates,
  };
  APP_INDEX_CACHE.set(app, indexed);
  return indexed;
}

function scoreApp(
  app: LauncherAppItem,
  q: string,
  qCompact: string,
  isCjk: boolean,
): { score: number; strong: boolean } | null {
  const {
    nameNorm,
    engNorm,
    aliasNorm,
    nameCompact,
    engCompact,
    aliasCompact,
    extraAliasesNorm,
    extraAliasesCompact,
    pinyin,
    engAcronym,
    nameAcronym,
    allWords,
    prefixCandidates,
    compactCandidates,
  } = getIndexedApp(app);

  // Tier 0: Exact name / englishName / alias match
  if (
    nameNorm === q
    || (engNorm && engNorm === q)
    || (aliasNorm && aliasNorm === q)
    || (qCompact.length >= 2
      && (nameCompact === qCompact
        || (engCompact && engCompact === qCompact)
        || (aliasCompact && aliasCompact === qCompact)))
  ) {
    return { score: 0, strong: true };
  }

  // Tier 1: Exact well-known alias (e.g. vscode, wx, calc), exact full pinyin, or exact acronym/initials (>= 2)
  if (
    qCompact.length >= 2
    && (extraAliasesCompact.includes(qCompact)
      || extraAliasesNorm.includes(q)
      || pinyin.full.includes(qCompact)
      || pinyin.initials.includes(qCompact)
      || (engAcronym.length >= 2 && engAcronym === qCompact)
      || (nameAcronym.length >= 2 && nameAcronym === qCompact))
  ) {
    return { score: 4, strong: true };
  }

  // Tier 2: Exact whole-word match inside multi-word app name (e.g. "chrome" -> "Google Chrome", "safari" -> "Safari 浏览器")
  if ((isCjk ? q.length >= 2 : q.length >= 3) && allWords.includes(q)) {
    return { score: 8, strong: true };
  }

  // Tier 3: Prefix match on primary name / englishName / alias
  let bestPrefixLen = Infinity;
  for (const candidate of prefixCandidates) {
    if (candidate.startsWith(q)) {
      bestPrefixLen = Math.min(bestPrefixLen, candidate.length);
    }
  }
  if (bestPrefixLen === Infinity && qCompact.length >= 2) {
    for (const compactCand of compactCandidates) {
      if (compactCand.startsWith(qCompact)) {
        bestPrefixLen = Math.min(bestPrefixLen, compactCand.length);
      }
    }
  }
  if (bestPrefixLen < Infinity) {
    const closeness = Math.min(5, Math.max(0, (bestPrefixLen - q.length) * 0.15));
    const strong = isCjk ? q.length >= 2 : q.length >= 3;
    return { score: 12 + closeness, strong };
  }

  // Tier 4: Prefix match on well-known alias, full pinyin, or acronym
  if (
    qCompact.length >= 2
    && (extraAliasesCompact.some((a) => a.startsWith(qCompact))
      || pinyin.full.some((f) => f.startsWith(qCompact))
      || pinyin.initials.some((i) => i.startsWith(qCompact))
      || (engAcronym && engAcronym.startsWith(qCompact)))
  ) {
    const strong = qCompact.length >= 3
      && (pinyin.full.some((f) => f.startsWith(qCompact))
        || extraAliasesCompact.some((a) => a.startsWith(qCompact)));
    return { score: 22, strong };
  }

  // Tier 5: Prefix match on a secondary word inside multi-word name (non-strong so partial words don't hijack AI)
  if (q.length >= 2 && allWords.some((w) => w.startsWith(q))) {
    return { score: 32, strong: false };
  }

  // Tier 6: Substring match (weak, never strong)
  if (
    q.length >= 2
    && (nameNorm.includes(q)
      || (engNorm && engNorm.includes(q))
      || (aliasNorm && aliasNorm.includes(q))
      || (qCompact.length >= 2 && pinyin.full.some((f) => f.includes(qCompact))))
  ) {
    return { score: 42, strong: false };
  }

  return null;
}

function scoreSystemAction(
  action: LauncherSystemAction,
  q: string,
  qCompact: string,
  isCjk: boolean,
): { score: number; strong: boolean } | null {
  const titleNorm = normalize(action.title);
  const titleCompact = normalizeCompact(titleNorm);
  const pinyin = agentNamePinyinKeys(action.title);

  // Tier 0: Exact title match
  if (titleNorm === q || (qCompact.length >= 2 && titleCompact === qCompact)) {
    return { score: 1, strong: true };
  }

  // Tier 1: Exact keyword match (e.g. "深浅色", "锁屏", "截屏", "dark", "screenshot", "trash")
  for (const kw of action.keywords) {
    const kwNorm = normalize(kw);
    const kwCompact = normalizeCompact(kwNorm);
    if (kwNorm === q || (qCompact.length >= 2 && kwCompact === qCompact)) {
      return { score: 5, strong: qCompact.length >= 2 };
    }
  }

  // Tier 2: Exact title pinyin / initials
  if (qCompact.length >= 2 && (pinyin.full.includes(qCompact) || pinyin.initials.includes(qCompact))) {
    return { score: 6, strong: true };
  }

  // Tier 3: Prefix match on title or keyword
  if (
    titleNorm.startsWith(q)
    || (qCompact.length >= 2 && titleCompact.startsWith(qCompact))
    || action.keywords.some((kw) => {
      const kwNorm = normalize(kw);
      return kwNorm.startsWith(q) || (qCompact.length >= 2 && normalizeCompact(kwNorm).startsWith(qCompact));
    })
  ) {
    const strong = isCjk ? q.length >= 2 : q.length >= 4;
    return { score: 14, strong };
  }

  // Tier 4: Prefix match on title pinyin
  if (
    qCompact.length >= 2
    && (pinyin.full.some((f) => f.startsWith(qCompact)) || pinyin.initials.some((i) => i.startsWith(qCompact)))
  ) {
    return { score: 24, strong: false };
  }

  // Tier 5: Substring match on title or keyword (weak, never strong)
  if (
    q.length >= 2
    && (titleNorm.includes(q)
      || action.keywords.some((kw) => normalize(kw).includes(q)))
  ) {
    return { score: 44, strong: false };
  }

  return null;
}

function fileStem(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

function scoreFile(
  file: LauncherFileItem,
  q: string,
  index: number,
): { score: number; strong: boolean } {
  const nameNorm = normalize(file.name);
  const stemNorm = normalize(fileStem(file.name));
  const orderBias = Math.min(3, index * 0.15);
  if (nameNorm === q || stemNorm === q) {
    return { score: 26 + orderBias, strong: false };
  }
  if (nameNorm.startsWith(q)) {
    return { score: 34 + orderBias, strong: false };
  }
  return { score: 48 + orderBias, strong: false };
}

function kindPriority(kind: LauncherLocalHit["kind"]): number {
  if (kind === "app") return 0;
  if (kind === "system") return 1;
  return 2;
}

export function rankLocalHits(input: RankLocalHitsInput): RankLocalHitsResult {
  const q = normalize(input.query);
  if (!q) {
    return { hits: [], strongPrimaryMatch: false, primaryHit: null };
  }

  const qCompact = normalizeCompact(q);
  const isCjk = CJK_RE.test(q);
  const isMac = input.isMac ?? true;
  const maxApps = input.maxApps ?? 4;
  const maxFiles = input.maxFiles ?? 4;
  const maxSystem = input.maxSystem ?? 3;
  const maxTotal = input.maxTotal ?? 6;

  // 1. Score apps
  const appHits: Extract<LauncherLocalHit, { kind: "app" }>[] = [];
  for (const app of input.apps) {
    const scored = scoreApp(app, q, qCompact, isCjk);
    if (scored) {
      appHits.push({
        kind: "app",
        id: `app:${app.id}`,
        score: scored.score,
        strong: scored.strong,
        app,
      });
    }
  }
  appHits.sort(
    (a, b) => a.score - b.score || a.app.name.length - b.app.name.length || a.app.name.localeCompare(b.app.name),
  );
  const topApps = appHits.slice(0, maxApps);

  const hasSystemSettingsApp = topApps.some((hit) => {
    const n = normalize(hit.app.name);
    const e = normalize(hit.app.englishName ?? hit.app.alias ?? "");
    return n === "系统设置" || e === "system settings" || e === "system preferences";
  });

  // 2. Score system actions
  const systemHits: Extract<LauncherLocalHit, { kind: "system" }>[] = [];
  for (const action of getSystemLauncherActions()) {
    if (!isMac && action.macOnly) continue;
    if (action.id === "open_system_settings" && hasSystemSettingsApp) continue;
    const scored = scoreSystemAction(action, q, qCompact, isCjk);
    if (scored) {
      systemHits.push({
        kind: "system",
        id: `sys:${action.id}`,
        score: scored.score,
        strong: scored.strong,
        action: !isMac && (action.windowsTitle || action.windowsSubtitle)
          ? {
              ...action,
              ...(action.windowsTitle ? { title: action.windowsTitle } : {}),
              ...(action.windowsSubtitle ? { subtitle: action.windowsSubtitle } : {}),
            }
          : action,
      });
    }
  }
  systemHits.sort((a, b) => a.score - b.score || a.action.title.localeCompare(b.action.title));
  const topSystem = systemHits.slice(0, maxSystem);

  // 3. Score files (already pre-ranked by Rust, preserve relative priority with deterministic JS scoring)
  const fileHits: Extract<LauncherLocalHit, { kind: "file" }>[] = input.files
    .slice(0, maxFiles)
    .map((file, idx) => {
      const scored = scoreFile(file, q, idx);
      return {
        kind: "file",
        id: `file:${file.path}`,
        score: scored.score,
        strong: false,
        file,
      };
    });

  const combined: LauncherLocalHit[] = [...topApps, ...topSystem, ...fileHits];
  combined.sort((a, b) => a.score - b.score || kindPriority(a.kind) - kindPriority(b.kind));
  const hits = combined.slice(0, maxTotal);
  const primaryHit = hits[0] ?? null;
  const strongPrimaryMatch = Boolean(
    primaryHit && primaryHit.strong && (primaryHit.kind === "app" || primaryHit.kind === "system"),
  );

  return { hits, strongPrimaryMatch, primaryHit };
}
