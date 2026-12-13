import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolRegistryRecord } from "./protocol.ts";

export type MicroToolTriggerEvent = "clipboard_change" | "app_focus" | "tool_chain";

export interface MicroToolEventTrigger {
  event: MicroToolTriggerEvent;
  /** Optional regex matched against clipboard text or active app name. */
  pattern?: string;
  /** Optional source tool slug when event === "tool_chain". */
  sourceToolSlug?: string;
  /** Optional human-readable label surfaced in suggestions. */
  label?: string;
  enabled?: boolean;
}

export interface MicroToolTriggerMatch {
  toolId: string;
  slug: string;
  title: string;
  trigger: MicroToolEventTrigger;
  matchedValue?: string;
}

export interface ToolHubCatalogEntry {
  slug: string;
  title: string;
  description: string;
  version: string;
  author: string;
  category: "developer" | "data" | "system" | "productivity";
  source: "official_template" | "remote_registry";
  tags: string[];
  permissions: string[];
  hasA2UI: boolean;
  triggers?: MicroToolEventTrigger[];
  downloadUrl?: string;
  sha256?: string;
}

export interface OfficialToolTemplateBundle {
  entry: ToolHubCatalogEntry;
  manifest: Record<string, unknown>;
  code: string;
  readme: string;
}

const OFFICIAL_TEMPLATES: readonly OfficialToolTemplateBundle[] = [
  {
    entry: {
      slug: "csv-chart-explorer",
      title: "CSV / JSON 数据看板",
      description: "粘贴 CSV 或 JSON 数组，0 Token 自动生成可排序筛选的原生表格与 Vega-Lite 柱状/折线图表。",
      version: "1.0.0",
      author: "Keyline Official",
      category: "data",
      source: "official_template",
      tags: ["CSV", "表格", "图表", "Vega-Lite", "数据分析"],
      permissions: [],
      hasA2UI: true,
      triggers: [
        { event: "clipboard_change", pattern: "^[^,\\n]+,[^,\\n]+\\n.+,", label: "检测到 CSV 表格数据" },
      ],
    },
    manifest: {
      schemaVersion: 2,
      slug: "csv-chart-explorer",
      title: "CSV / JSON 数据看板",
      description: "粘贴 CSV 或 JSON 数组，0 Token 自动生成原生排序表格与 Vega-Lite 图表。",
      version: "1.0.0",
      uiMode: "a2ui",
      permissions: [],
      triggers: [
        { event: "clipboard_change", pattern: "^[^,\\n]+,[^,\\n]+\\n.+,", label: "检测到 CSV 表格数据" },
      ],
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", title: "CSV 或 JSON 数组文本" },
        },
      },
    },
    code: `function parseInput(raw) {
  const text = String(raw || "").trim();
  if (!text) return { columns: [], rows: [], numericKeys: [], error: "" };
  if (text.startsWith("[")) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr) && arr.length > 0 && typeof arr[0] === "object") {
        const keys = [...new Set(arr.flatMap((r) => Object.keys(r || {})))];
        const rows = arr.map((r, i) => ({ id: String(i), ...r }));
        const numericKeys = keys.filter((k) => rows.some((r) => typeof r[k] === "number" || (r[k] !== "" && Number.isFinite(Number(r[k])))));
        return { columns: keys, rows, numericKeys, error: "" };
      }
    } catch (e) {
      return { columns: [], rows: [], numericKeys: [], error: "JSON 解析失败：" + e.message };
    }
  }
  const lines = text.split(/\\r?\\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return { columns: [], rows: [], numericKeys: [], error: "请至少输入标题行和一行数据" };
  const headers = lines[0].split(",").map((h) => h.trim());
  const rows = lines.slice(1).map((line, idx) => {
    const cells = line.split(",");
    const obj = { id: String(idx) };
    headers.forEach((h, i) => {
      const val = (cells[i] || "").trim();
      const num = Number(val);
      obj[h] = val !== "" && Number.isFinite(num) ? num : val;
    });
    return obj;
  });
  const numericKeys = headers.filter((k) => rows.some((r) => typeof r[k] === "number"));
  return { columns: headers, rows, numericKeys, error: "" };
}

function buildView(rawText, chartType) {
  const parsed = parseInput(rawText);
  const xField = parsed.columns[0] || "label";
  const yField = parsed.numericKeys[0] || parsed.columns[1] || "value";
  const chartSpec = parsed.rows.length > 0 && parsed.numericKeys.length > 0 ? {
    mark: chartType === "line" ? { type: "line", point: true } : "bar",
    data: { values: parsed.rows.slice(0, 60) },
    encoding: {
      x: { field: xField, type: "nominal" },
      y: { field: yField, type: "quantitative" },
    },
  } : null;

  return {
    rootId: "root",
    title: "CSV / JSON 数据看板",
    components: [
      { id: "root", type: "Column", children: ["bar", "input", "err", "chart", "tbl"], gap: "sm", padding: "md", grow: true, scroll: true },
      { id: "bar", type: "Toolbar", leftIds: ["tabs"], rightIds: ["btn_sample"], border: "bottom" },
      { id: "tabs", type: "Tabs", value: { path: "/chartType" }, options: [{ value: "bar", label: "柱状图" }, { value: "line", label: "折线图" }], action: { name: "set_chart" } },
      { id: "btn_sample", type: "Button", label: "载入示例数据", variant: "capsule", action: { name: "load_sample" } },
      { id: "input", type: "TextArea", label: "CSV / JSON 数据源", value: { path: "/rawText" }, rows: 4, mono: true, changeAction: { name: "parse" }, debounceMs: 80 },
      { id: "err", type: "Callout", visible: Boolean(parsed.error), tone: "warn", message: parsed.error || "" },
      { id: "chart", type: "Chart", visible: Boolean(chartSpec), kind: "vega-lite", title: yField + " 按 " + xField + " 分布", spec: chartSpec || "" },
      { id: "tbl", type: "Table", columns: parsed.columns.map((k) => ({ key: k, label: k, sortable: true })), rows: parsed.rows, searchable: true, sortable: true, maxHeight: 280, emptyText: "粘贴 CSV 或 JSON 数组后自动渲染" },
    ],
    dataModel: { rawText, chartType },
  };
}

const SAMPLE_CSV = "月份,活跃任务,节省Token(K)\\n1月,42,180\\n2月,68,310\\n3月,95,490\\n4月,134,720";

export function run(input) {
  const parsed = parseInput(input && input.text ? input.text : SAMPLE_CSV);
  return { rowCount: parsed.rows.length, columns: parsed.columns, rows: parsed.rows };
}

export function init(input) {
  return buildView((input && input.text) || SAMPLE_CSV, "bar");
}

export function onAction(action) {
  const dm = action.dataModel || {};
  let rawText = typeof dm.rawText === "string" ? dm.rawText : "";
  let chartType = dm.chartType === "line" ? "line" : "bar";
  if (action.actionName === "load_sample") rawText = SAMPLE_CSV;
  if (action.actionName === "set_chart" && action.context && action.context.value) chartType = action.context.value;
  return buildView(rawText, chartType);
}
`,
    readme: "# CSV / JSON 数据看板\n\n纯本地 0 Token 解析 CSV 或 JSON 数组，实时渲染排序表格与 Vega-Lite 统计图表。\n",
  },
  {
    entry: {
      slug: "regex-lab",
      title: "正则表达式实验室",
      description: "实时测试正则表达式、高亮匹配结果、查看命名与编号捕获组并预览替换输出（0 Token）。",
      version: "1.0.0",
      author: "Keyline Official",
      category: "developer",
      source: "official_template",
      tags: ["正则", "Regex", "开发工具", "匹配"],
      permissions: [],
      hasA2UI: true,
    },
    manifest: {
      schemaVersion: 2,
      slug: "regex-lab",
      title: "正则表达式实验室",
      description: "实时测试正则表达式，输出捕获组表格与替换结果（0 Token）。",
      version: "1.0.0",
      uiMode: "a2ui",
      permissions: [],
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", title: "正则表达式" },
          flags: { type: "string", title: "标志位", default: "gm" },
          text: { type: "string", title: "测试文本" },
        },
      },
    },
    code: `function evaluateRegex(pattern, flags, text, replacement) {
  if (!pattern) return { error: "", matches: [], replaced: text };
  try {
    const safeFlags = String(flags || "g").replace(/[^gimsuvy]/g, "");
    const re = new RegExp(pattern, safeFlags.includes("g") ? safeFlags : safeFlags + "g");
    const matches = [];
    let m;
    let guard = 0;
    while ((m = re.exec(text)) !== null && guard < 200) {
      guard += 1;
      matches.push({
        id: String(guard),
        index: m.index,
        match: m[0],
        groups: m.slice(1).join(" | ") || "-",
      });
      if (m[0].length === 0) re.lastIndex += 1;
    }
    const replaced = replacement !== "" ? text.replace(new RegExp(pattern, safeFlags), replacement) : text;
    return { error: "", matches, replaced };
  } catch (e) {
    return { error: e.message || "正则语法错误", matches: [], replaced: text };
  }
}

function buildView(state) {
  const res = evaluateRegex(state.pattern, state.flags, state.text, state.replacement);
  return {
    rootId: "root",
    title: "正则表达式实验室",
    components: [
      { id: "root", type: "Column", children: ["row_re", "err", "txt", "tbl", "rep_out"], gap: "sm", padding: "md", grow: true, scroll: true },
      { id: "row_re", type: "Row", children: ["f_pat", "f_flags", "f_rep"], gap: "sm" },
      { id: "f_pat", type: "TextField", label: "Pattern", value: { path: "/pattern" }, mono: true, grow: true, changeAction: { name: "eval" }, debounceMs: 50 },
      { id: "f_flags", type: "TextField", label: "Flags", value: { path: "/flags" }, mono: true, changeAction: { name: "eval" }, debounceMs: 50 },
      { id: "f_rep", type: "TextField", label: "替换为 (可选)", value: { path: "/replacement" }, mono: true, changeAction: { name: "eval" }, debounceMs: 50 },
      { id: "err", type: "Callout", visible: Boolean(res.error), tone: "danger", message: res.error || "" },
      { id: "txt", type: "TextArea", label: "测试文本（命中 " + res.matches.length + " 处）", value: { path: "/text" }, rows: 4, mono: true, changeAction: { name: "eval" }, debounceMs: 50 },
      { id: "tbl", type: "Table", columns: [{ key: "index", label: "位置", width: "72px", mono: true }, { key: "match", label: "命中内容", mono: true }, { key: "groups", label: "捕获组", mono: true }], rows: res.matches, maxHeight: 220, emptyText: "无匹配结果" },
      { id: "rep_out", type: "CodeBlock", visible: Boolean(state.replacement), title: "替换结果预览", code: res.replaced, copyable: true },
    ],
    dataModel: state,
  };
}

export function run(input) {
  return evaluateRegex((input && input.pattern) || "", (input && input.flags) || "g", (input && input.text) || "", "");
}

export function init(input) {
  return buildView({
    pattern: (input && input.pattern) || "([a-z0-9._%+-]+)@([a-z0-9.-]+\\\\.[a-z]{2,})",
    flags: (input && input.flags) || "gi",
    text: (input && input.text) || "联系团队：dev@keyline.app 或 support@example.com",
    replacement: "",
  });
}

export function onAction(action) {
  const dm = action.dataModel || {};
  return buildView({
    pattern: String(dm.pattern || ""),
    flags: String(dm.flags || "g"),
    text: String(dm.text || ""),
    replacement: String(dm.replacement || ""),
  });
}
`,
    readme: "# 正则表达式实验室\n\n纯本地实时正则匹配、捕获组表格检查与替换预览。\n",
  },
  {
    entry: {
      slug: "jwt-http-inspector",
      title: "JWT 与令牌解析器",
      description: "纯离线解码 JWT Header / Payload、自动校验过期时间（exp / iat）并树形展示声明，绝不上传云端（0 Token）。",
      version: "1.0.0",
      author: "Keyline Official",
      category: "developer",
      source: "official_template",
      tags: ["JWT", "Token", "Auth", "安全"],
      permissions: [],
      hasA2UI: true,
      triggers: [
        { event: "clipboard_change", pattern: "^eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*$", label: "检测到 JWT 令牌" },
      ],
    },
    manifest: {
      schemaVersion: 2,
      slug: "jwt-http-inspector",
      title: "JWT 与令牌解析器",
      description: "纯离线解码 JWT Header/Payload 并检查过期状态（0 Token）。",
      version: "1.0.0",
      uiMode: "a2ui",
      permissions: [],
      triggers: [
        { event: "clipboard_change", pattern: "^eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*$", label: "检测到 JWT 令牌" },
      ],
      inputSchema: {
        type: "object",
        properties: {
          token: { type: "string", title: "JWT 字符串" },
        },
      },
    },
    code: `function decodeB64Url(part) {
  const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

function inspectJwt(raw) {
  const clean = String(raw || "").trim().replace(/^Bearer\\s+/i, "");
  if (!clean) return { ok: false, error: "" };
  const parts = clean.split(".");
  if (parts.length < 2) return { ok: false, error: "不是有效的 JWT 格式（至少需要 header.payload 两段）" };
  try {
    const header = decodeB64Url(parts[0]);
    const payload = decodeB64Url(parts[1]);
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = typeof payload.exp === "number" ? payload.exp : null;
    const expired = exp !== null ? exp < nowSec : null;
    return {
      ok: true,
      header,
      payload,
      status: exp === null ? "无过期声明 (no exp)" : (expired ? "已过期 (" + new Date(exp * 1000).toISOString() + ")" : "有效至 " + new Date(exp * 1000).toISOString()),
      expired: Boolean(expired),
    };
  } catch (e) {
    return { ok: false, error: "JWT 解码失败：" + e.message };
  }
}

function buildView(token) {
  const res = inspectJwt(token);
  const kv = res.ok ? [
    { label: "算法 (alg)", value: String(res.header.alg || "-"), mono: true },
    { label: "签发者 (iss)", value: String(res.payload.iss || "-"), mono: true },
    { label: "主体 (sub)", value: String(res.payload.sub || "-"), mono: true },
    { label: "有效期状态", value: res.status, mono: true },
  ] : [];
  return {
    rootId: "root",
    title: "JWT 与令牌解析器",
    components: [
      { id: "root", type: "Column", children: ["input", "err", "kv", "header", "payload"], gap: "sm", padding: "md", grow: true, scroll: true },
      { id: "input", type: "TextArea", label: "粘贴 JWT（纯本地解析，不联网）", value: { path: "/token" }, rows: 3, mono: true, changeAction: { name: "decode" }, debounceMs: 50 },
      { id: "err", type: "Callout", visible: Boolean(res.error), tone: "danger", message: res.error || "" },
      { id: "kv", type: "KeyValue", visible: res.ok, items: kv, layout: "grid" },
      { id: "header", type: "CodeBlock", visible: res.ok, title: "Header", language: "json", code: res.ok ? JSON.stringify(res.header, null, 2) : "", copyable: true },
      { id: "payload", type: "CodeBlock", visible: res.ok, title: "Payload", language: "json", code: res.ok ? JSON.stringify(res.payload, null, 2) : "", copyable: true },
    ],
    dataModel: { token },
  };
}

export function run(input) {
  return inspectJwt(input && input.token ? input.token : "");
}

export function init(input) {
  return buildView((input && input.token) || "");
}

export function onAction(action) {
  return buildView(String((action.dataModel && action.dataModel.token) || ""));
}
`,
    readme: "# JWT 与令牌解析器\n\n纯本地解码 JWT 令牌并核验有效期状态。\n",
  },
  {
    entry: {
      slug: "hosts-profile-preview",
      title: "Hosts 方案预览与校验器",
      description: "解析、校验并对比多套 Hosts 域名映射方案，以表格和 Markdown 差异形式预览冲突域名（0 Token）。",
      version: "1.0.0",
      author: "Keyline Official",
      category: "system",
      source: "official_template",
      tags: ["Hosts", "网络", "环境切换", "运维"],
      permissions: [],
      hasA2UI: true,
    },
    manifest: {
      schemaVersion: 2,
      slug: "hosts-profile-preview",
      title: "Hosts 方案预览与校验器",
      description: "解析并校验多套 Hosts 规则，发现重复域名冲突并生成合并片段。",
      version: "1.0.0",
      uiMode: "a2ui",
      permissions: [],
      inputSchema: {
        type: "object",
        properties: {
          hostsText: { type: "string", title: "Hosts 规则文本" },
        },
      },
    },
    code: `function parseHosts(raw) {
  const rows = [];
  const hostCounts = {};
  const lines = String(raw || "").split(/\\r?\\n/);
  lines.forEach((line, idx) => {
    const clean = line.replace(/#.*$/, "").trim();
    if (!clean) return;
    const parts = clean.split(/\\s+/);
    if (parts.length < 2) return;
    const ip = parts[0];
    for (const host of parts.slice(1)) {
      hostCounts[host] = (hostCounts[host] || 0) + 1;
      rows.push({ id: idx + ":" + host, line: idx + 1, ip, host, status: "正常" });
    }
  });
  for (const r of rows) {
    if (hostCounts[r.host] > 1) r.status = "冲突(" + hostCounts[r.host] + ")";
  }
  const conflicts = Object.keys(hostCounts).filter((k) => hostCounts[k] > 1);
  return { rows, conflicts };
}

function buildView(hostsText) {
  const parsed = parseHosts(hostsText);
  return {
    rootId: "root",
    title: "Hosts 方案预览与校验器",
    components: [
      { id: "root", type: "Column", children: ["warn", "input", "tbl"], gap: "sm", padding: "md", grow: true, scroll: true },
      { id: "warn", type: "Callout", visible: parsed.conflicts.length > 0, tone: "warn", title: "检测到重复域名映射", message: "冲突域名：" + parsed.conflicts.join(", ") },
      { id: "input", type: "TextArea", label: "Hosts 映射规则（每行：IP 域名）", value: { path: "/hostsText" }, rows: 5, mono: true, changeAction: { name: "parse" }, debounceMs: 60 },
      { id: "tbl", type: "Table", columns: [{ key: "line", label: "行号", width: "60px", mono: true }, { key: "ip", label: "IP 地址", width: "140px", mono: true }, { key: "host", label: "域名", mono: true, sortable: true }, { key: "status", label: "状态", width: "92px" }], rows: parsed.rows, searchable: true, sortable: true, maxHeight: 280, emptyText: "输入 Hosts 规则后自动解析" },
    ],
    dataModel: { hostsText },
  };
}

const DEFAULT_HOSTS = "127.0.0.1 api.local.dev\\n127.0.0.1 web.local.dev\\n10.0.0.18 staging.internal.dev";

export function run(input) {
  return parseHosts((input && input.hostsText) || DEFAULT_HOSTS);
}

export function init(input) {
  return buildView((input && input.hostsText) || DEFAULT_HOSTS);
}

export function onAction(action) {
  return buildView(String((action.dataModel && action.dataModel.hostsText) || ""));
}
`,
    readme: "# Hosts 方案预览与校验器\n\n纯本地解析与冲突校验 Hosts 映射配置。\n",
  },
];

export function listOfficialToolTemplates(): readonly OfficialToolTemplateBundle[] {
  return OFFICIAL_TEMPLATES;
}

export function findOfficialToolTemplate(slug: string): OfficialToolTemplateBundle | undefined {
  const clean = slug.trim().toLowerCase();
  return OFFICIAL_TEMPLATES.find((t) => t.entry.slug.toLowerCase() === clean);
}

export function verifyArchiveSha256(bytes: Buffer, expectedSha256?: string): { ok: boolean; actual: string } {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (!expectedSha256 || !expectedSha256.trim()) {
    return { ok: true, actual };
  }
  return {
    ok: actual.toLowerCase() === expectedSha256.trim().toLowerCase(),
    actual,
  };
}

/**
 * Fetches an external HTTPS JSON Tool Hub registry index (`{ tools: [...] }`).
 */
export async function fetchRemoteToolHubRegistry(registryUrl: string): Promise<ToolHubCatalogEntry[]> {
  const trimmed = registryUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("无效的 Tool Hub 仓库地址。");
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("为保证安全，远程 Tool Hub 仓库仅允许 HTTPS 地址。");
  }
  const resp = await fetch(parsed.toString(), {
    signal: AbortSignal.timeout(12_000),
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(`拉取 Tool Hub 索引失败（HTTP ${resp.status}）。`);
  }
  const json = (await resp.json()) as { tools?: unknown[] };
  if (!Array.isArray(json?.tools)) return [];
  const out: ToolHubCatalogEntry[] = [];
  for (const item of json.tools) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const slug = typeof obj.slug === "string" ? obj.slug.trim() : "";
    const title = typeof obj.title === "string" ? obj.title.trim() : slug;
    const downloadUrl = typeof obj.downloadUrl === "string" ? obj.downloadUrl.trim() : "";
    if (!slug || !downloadUrl) continue;
    out.push({
      slug,
      title,
      description: typeof obj.description === "string" ? obj.description : "",
      version: typeof obj.version === "string" ? obj.version : "1.0.0",
      author: typeof obj.author === "string" ? obj.author : "Community",
      category:
        obj.category === "data" || obj.category === "system" || obj.category === "productivity"
          ? obj.category
          : "developer",
      source: "remote_registry",
      tags: Array.isArray(obj.tags) ? obj.tags.filter((t): t is string => typeof t === "string") : [],
      permissions: Array.isArray(obj.permissions) ? obj.permissions.filter((p): p is string => typeof p === "string") : [],
      hasA2UI: obj.hasA2UI !== false,
      downloadUrl,
      ...(typeof obj.sha256 === "string" && obj.sha256.trim() ? { sha256: obj.sha256.trim() } : {}),
    });
  }
  return out;
}

/**
 * Extracts declarative `triggers` from a tool package's `manifest.json` on disk.
 */
export function extractToolTriggers(tool: Pick<ToolRegistryRecord, "packageDir" | "slug">): MicroToolEventTrigger[] {
  let rawTriggers: unknown;
  if (tool.packageDir) {
    const manifestPath = join(tool.packageDir, "manifest.json");
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { triggers?: unknown };
        rawTriggers = parsed?.triggers;
      } catch {
        rawTriggers = undefined;
      }
    }
  }
  if (!Array.isArray(rawTriggers)) {
    rawTriggers = findOfficialToolTemplate(tool.slug)?.entry.triggers;
  }
  if (!Array.isArray(rawTriggers)) return [];
  const valid: MicroToolEventTrigger[] = [];
  for (const item of rawTriggers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (obj.event !== "clipboard_change" && obj.event !== "app_focus" && obj.event !== "tool_chain") continue;
    if (obj.enabled === false) continue;
    valid.push({
      event: obj.event,
      ...(typeof obj.pattern === "string" && obj.pattern.trim() ? { pattern: obj.pattern.trim() } : {}),
      ...(typeof obj.sourceToolSlug === "string" && obj.sourceToolSlug.trim() ? { sourceToolSlug: obj.sourceToolSlug.trim() } : {}),
      ...(typeof obj.label === "string" && obj.label.trim() ? { label: obj.label.trim() } : {}),
      enabled: true,
    });
  }
  return valid;
}

/**
 * Evaluates registered tools against a desktop or pipeline event (clipboard change, active app focus, or tool chain).
 */
export function matchMicroToolTriggers(
  tools: readonly ToolRegistryRecord[],
  event: {
    kind: MicroToolTriggerEvent;
    text?: string;
    appName?: string;
    sourceToolSlug?: string;
  },
): MicroToolTriggerMatch[] {
  const matches: MicroToolTriggerMatch[] = [];
  for (const tool of tools) {
    if (!tool.enabled) continue;
    const triggers = extractToolTriggers(tool);
    for (const trigger of triggers) {
      if (trigger.event !== event.kind) continue;
      if (event.kind === "tool_chain") {
        if (trigger.sourceToolSlug && trigger.sourceToolSlug !== event.sourceToolSlug) continue;
        matches.push({ toolId: tool.id, slug: tool.slug, title: tool.title, trigger, matchedValue: event.sourceToolSlug });
        break;
      }
      const subject = event.kind === "app_focus" ? (event.appName ?? "") : (event.text ?? "");
      if (!trigger.pattern) {
        if (subject.trim()) {
          matches.push({ toolId: tool.id, slug: tool.slug, title: tool.title, trigger, matchedValue: subject.slice(0, 120) });
          break;
        }
        continue;
      }
      try {
        // Bound subject length to prevent ReDoS on huge clipboard payloads
        const bounded = subject.slice(0, 8_192);
        const re = new RegExp(trigger.pattern, "i");
        if (re.test(bounded)) {
          matches.push({ toolId: tool.id, slug: tool.slug, title: tool.title, trigger, matchedValue: bounded.slice(0, 120) });
          break;
        }
      } catch {
        // Ignore malformed user regex cleanly
      }
    }
  }
  return matches;
}
