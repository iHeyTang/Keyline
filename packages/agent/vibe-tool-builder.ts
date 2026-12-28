import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatA2UICatalogPrompt,
  formatA2UIComponentTypeList,
  formatA2UILayoutRecipes,
  formatA2UIValidationDiagnostics,
} from "./a2ui-catalog.ts";
import {
  ensureToolSourceDir,
  importMicroToolPackage,
  MICRO_TOOL_ALLOWED_PERMISSIONS,
  MICRO_TOOL_MANIFEST_FILE,
  testMicroToolDraft,
  validateMicroToolManifest,
} from "./micro-tool-runner.ts";
import type { ToolRegistryInput, VibeMicroToolDraft } from "./protocol.ts";
import type { LightTextCompleter } from "./task-router.ts";

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 48);
  return cleaned && /^[a-z0-9]/.test(cleaned)
    ? cleaned
    : `tool-${Date.now().toString(36).slice(-6)}`;
}

function defaultLocalMicroToolDraft(brief: string, titleHint?: string): VibeMicroToolDraft {
  const lower = brief.toLowerCase();
  const baseTitle = (titleHint?.trim() || brief.split(/\r?\n/)[0]?.trim() || "快捷小工具")
    .replace(/^[#>*\-\d.\s]+/, "")
    .slice(0, 28);

  if (/json|格式化|压缩|字段|提取/i.test(lower)) {
    return {
      slug: sanitizeSlug("json-quick-transform"),
      title: baseTitle || "JSON 快速整理",
      description: "将输入 JSON 美化、压缩或按路径提取字段，零 Token 本地瞬间执行。",
      permissions: [],
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", title: "JSON 文本", description: "粘贴要处理的 JSON 内容" },
          mode: {
            type: "string",
            title: "处理方式",
            enum: ["pretty", "minify", "keys"],
            default: "pretty",
          },
        },
        required: ["text"],
      },
      code: `export default async function run(input) {
  const parsed = JSON.parse(String(input.text ?? ""));
  const mode = String(input.mode || "pretty");
  if (mode === "minify") {
    return { output: JSON.stringify(parsed) };
  }
  if (mode === "keys") {
    const keys = parsed && typeof parsed === "object" ? Object.keys(parsed) : [];
    return { output: { count: keys.length, keys } };
  }
  return { output: JSON.stringify(parsed, null, 2) };
}
`,
      usedAi: false,
    };
  }

  if (/文件|目录|扫描|批量|文件夹|folder|file/i.test(lower)) {
    return {
      slug: sanitizeSlug("folder-file-summary"),
      title: baseTitle || "目录文件清单汇总",
      description: "统计本地目录中指定后缀文件数量与体积，并生成可读清单。",
      permissions: ["fs:read"],
      inputSchema: {
        type: "object",
        properties: {
          folderPath: { type: "string", title: "目录路径", description: "例如 ~/Downloads" },
          extension: { type: "string", title: "后缀过滤（可选）", description: "例如 .pdf 或留空表示全部" },
        },
        required: ["folderPath"],
      },
      code: `import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export default async function run(input) {
  const rawPath = String(input.folderPath ?? "").trim();
  const dir = rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
  const ext = String(input.extension ?? "").trim().toLowerCase();
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    if (ext && !entry.name.toLowerCase().endsWith(ext)) continue;
    const st = statSync(join(dir, entry.name));
    totalBytes += st.size;
    files.push({ name: entry.name, sizeKB: Math.max(1, Math.round(st.size / 1024)) });
  }
  files.sort((a, b) => b.sizeKB - a.sizeKB);
  return {
    output: {
      directory: dir,
      fileCount: files.length,
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      files: files.slice(0, 100),
    },
  };
}
`,
      usedAi: false,
    };
  }

  if (/csv|表格|去重|排序|统计|汇总|行数/i.test(lower)) {
    return {
      slug: sanitizeSlug("text-lines-stats"),
      title: baseTitle || "文本行去重与统计",
      description: "对多行文本进行去重、排序与行数统计，零 Token 本地秒出结果。",
      permissions: [],
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", title: "输入文本", description: "每行一条数据" },
          dedupe: { type: "boolean", title: "去除重复行", default: true },
          sort: { type: "boolean", title: "按字母排序", default: false },
        },
        required: ["text"],
      },
      code: `export default async function run(input) {
  const raw = String(input.text ?? "");
  let lines = raw.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
  const originalCount = lines.length;
  if (input.dedupe !== false) lines = [...new Set(lines)];
  if (input.sort === true) lines.sort((a, b) => a.localeCompare(b, "zh-CN"));
  return {
    output: {
      originalCount,
      resultCount: lines.length,
      text: lines.join("\\n"),
    },
  };
}
`,
      usedAi: false,
    };
  }

  return {
    slug: sanitizeSlug("quick-text-tool"),
    title: baseTitle || "快捷文本处理工具",
    description: brief.trim().slice(0, 140) || "零 Token 本机可复用小工具。",
    permissions: [],
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", title: "输入内容", description: "粘贴要处理的文本" },
        find: { type: "string", title: "查找内容（可选）", description: "留空则直接清理空白行" },
        replaceWith: { type: "string", title: "替换为（可选）", default: "" },
      },
      required: ["text"],
    },
    code: `export default async function run(input) {
  const text = String(input.text ?? "");
  const find = String(input.find ?? "");
  const replaceWith = String(input.replaceWith ?? "");
  const result = find
    ? text.split(find).join(replaceWith)
    : text.split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean).join("\\n");
  return {
    output: {
      characters: result.length,
      lines: result ? result.split("\\n").length : 0,
      result,
    },
  };
}
`,
    usedAi: false,
  };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function hasValidMicroToolEntry(code: string): boolean {
  if (code.includes("export default")) return true;
  return detectMicroToolUiMode(code) === "a2ui";
}

function draftNeedsA2UIValidation(code: string, ui?: "schema" | "a2ui"): boolean {
  if (ui === "a2ui") return true;
  if (detectMicroToolUiMode(code) === "a2ui") return true;
  return code.includes("__a2ui");
}

function parseDraftPayload(
  parsed: Record<string, unknown>,
  fallback: VibeMicroToolDraft,
): VibeMicroToolDraft | null {
  if (typeof parsed.code !== "string" || !hasValidMicroToolEntry(parsed.code)) {
    return null;
  }
  const code = parsed.code.trim();
  const explicitUi = parsed.ui === "a2ui" || parsed.ui === "schema" ? parsed.ui : undefined;
  const ui = detectMicroToolUiMode(code, explicitUi);
  const permissions = Array.isArray(parsed.permissions)
    ? parsed.permissions
        .filter((p): p is string => typeof p === "string" && MICRO_TOOL_ALLOWED_PERMISSIONS.has(p.trim()))
        .map((p) => p.trim())
    : [];
  const inputSchema = parsed.inputSchema && typeof parsed.inputSchema === "object" && !Array.isArray(parsed.inputSchema)
    ? (parsed.inputSchema as Record<string, unknown>)
    : fallback.inputSchema;
  const slug = sanitizeSlug(typeof parsed.slug === "string" ? parsed.slug : fallback.slug);
  const title = typeof parsed.title === "string" && parsed.title.trim()
    ? parsed.title.trim().slice(0, 64)
    : fallback.title;
  const description = typeof parsed.description === "string" && parsed.description.trim()
    ? parsed.description.trim().slice(0, 280)
    : fallback.description;

  validateMicroToolManifest({
    slug,
    title,
    description,
    version: "1.0.0",
    entry: "command.mjs",
    ui,
    inputSchema,
    outputSchema: {},
    permissions,
    showInLauncher: true,
  });

  return {
    slug,
    title,
    description,
    ui,
    permissions,
    inputSchema,
    code,
    usedAi: true,
  };
}

export async function draftVibeMicroTool(options: {
  brief: string;
  titleHint?: string;
  sourceContext?: string;
  completeText?: LightTextCompleter;
  autoRepair?: boolean;
  maxRepairRounds?: number;
}): Promise<VibeMicroToolDraft> {
  const brief = options.brief.trim().slice(0, 3_000);
  const fallback = defaultLocalMicroToolDraft(brief, options.titleHint);
  if (!options.completeText) {
    return fallback;
  }

  try {
    const systemPrompt = [
      "你是 Keyline 小工具构建器（Vibe Micro-Tools）。",
      "把用户的可复用任务需求封装成一个零外部依赖的 Node.js ESM 小工具。",
      "严格只输出一个合法 JSON 对象，字段如下：",
      '{"slug":"lowercase-slug","title":"简短中文名(<=18字)","description":"一句话说明","ui":"a2ui|schema","permissions":[],"inputSchema":{"type":"object","properties":{},"required":[]},"code":"..."}',
      "规则：",
      "1. permissions 只能从 [\"storage\", \"secrets\", \"fs:read\", \"fs:write\", \"net:read\", \"net:write\", \"clipboard:write\", \"env:read\", \"keyline:tasks:read\", \"keyline:tasks:write\", \"keyline:projects:read\", \"keyline:projects:write\", \"keyline:workspace:read\", \"keyline:memory:write\", \"keyline:automations:read\", \"keyline:automations:write\", \"keyline:connectors:read\", \"keyline:connectors:write\", \"keyline:tools:call\"] 选择最小必要权限；纯文本/计算留空数组 []。需要访问 Keyline 本体任务/项目/Wiki/文档/记忆/自动化/已授权飞书或 GitHub/Apple 日历提醒时，声明对应 `keyline:*` 权限并调用 `await ctx.keyline.*`。",
      "2. code 必须是标准 ESM，导出 `export default async function run(input, ctx)`（或 A2UI 交互工具导出**同步** `export function init(input, ctx)` 与 `export async function onAction(action, state, ctx)`），仅可使用 Node 内置模块（如 node:fs、node:path、node:os、node:crypto、node:sqlite），禁止任何第三方 npm 包或 shell exec。",
      "3. 如需本地持久化数据，优先使用宿主托管的同步 `ctx.storage`（`ctx.storage.get/set/delete/keys/getAll/clear`，也兼容 `await`）或在专属目录 `ctx.dataDir` 内自由读写文件/SQLite，绝不往宿主任意路径写数据。",
      "4. A2UI 体验规范：`init(input, ctx)` 强制为同步函数（禁止 `async` 或返回 Promise，禁止顶层 `await` 做网络/命令请求）；必须立即同步返回本地缓存（`ctx.storage.get(...)`）或清晰加载占位；若有网络请求/耗时任务，由插件自己在后台异步执行，完成后写入缓存并调用 `ctx.update(nextSurface)` 推送最新界面。",
      `5. 返回 \`{ output: ... }\`（可选 \`artifacts: [{ name, mimeType, text }]\`）。若需要定制交互展示，使用 A2UI 声明 \`{ rootId, components, dataModel }\`（组件类型支持 ${formatA2UIComponentTypeList({ scope: "panel" })}），禁止返回原始 HTML。`,
      "6. inputSchema 的 properties 每项都提供清晰的中文 title 和 description，便于自动生成易用表单。",
      "",
      formatA2UICatalogPrompt({ scope: "panel", includeEffects: true }),
      "",
      formatA2UILayoutRecipes(),
    ].join("\n");

    const userPrompt = [
      `用户需求：${brief}`,
      options.titleHint ? `建议标题：${options.titleHint}` : "",
      options.sourceContext ? `参考上下文（来自对话/交付）：\n${options.sourceContext.slice(0, 4_000)}` : "",
    ].filter(Boolean).join("\n\n");

    const text = (await options.completeText(systemPrompt, userPrompt, AbortSignal.timeout(28_000))) ?? "";
    const parsed = extractJsonObject(text);
    if (!parsed) return fallback;
    let draft = parseDraftPayload(parsed, fallback);
    if (!draft) return fallback;

    const shouldAutoRepair = options.autoRepair !== false;
    const maxRounds = Math.max(0, Math.min(2, options.maxRepairRounds ?? 1));
    if (shouldAutoRepair && maxRounds > 0 && draftNeedsA2UIValidation(draft.code, draft.ui)) {
      let repairedRounds = 0;
      for (let round = 0; round < maxRounds; round += 1) {
        let diagMessage = "";
        try {
          const check = await testMicroToolDraft({
            slug: draft.slug,
            title: draft.title,
            description: draft.description,
            ui: draft.ui,
            inputSchema: draft.inputSchema,
            permissions: draft.permissions,
            code: draft.code,
            input: {},
            timeoutMs: 6_000,
          });
          if (!check.validation || check.validation.ok) {
            break;
          }
          diagMessage = formatA2UIValidationDiagnostics(check.validation);
        } catch (err) {
          diagMessage = `- [RUNTIME ERROR] ${err instanceof Error ? err.message : String(err)}`;
        }
        if (!diagMessage) break;

        const repairPrompt = [
          "上一次生成的小工具在真实沙盒自测或 A2UI Schema 校验中发现以下问题，请直接修复并返回完整合法 JSON（保持相同字段结构）：",
          diagMessage,
          "",
          "原草稿 JSON：",
          JSON.stringify({
            slug: draft.slug,
            title: draft.title,
            description: draft.description,
            ui: draft.ui,
            permissions: draft.permissions,
            inputSchema: draft.inputSchema,
            code: draft.code,
          }),
        ].join("\n");

        const repairedText = (await options.completeText(systemPrompt, repairPrompt, AbortSignal.timeout(28_000))) ?? "";
        const repairedObj = extractJsonObject(repairedText);
        if (!repairedObj) break;
        const nextDraft = parseDraftPayload(repairedObj, draft);
        if (!nextDraft) break;
        draft = nextDraft;
        repairedRounds += 1;
      }
      if (repairedRounds > 0) {
        draft = { ...draft, repairedRounds };
      }
    }

    return draft;
  } catch {
    return fallback;
  }
}

export function detectMicroToolUiMode(code: string, explicitUi?: string): "schema" | "a2ui" {
  if (explicitUi === "a2ui") return "a2ui";
  if (explicitUi === "schema") return "schema";
  const hasInit = /\bexport\s+(?:async\s+)?function\s+(?:init|onInit|render)\b|\bexport\s+const\s+(?:init|onInit|render)\b/.test(code);
  const hasAction = /\bexport\s+(?:async\s+)?function\s+onAction\b|\bexport\s+const\s+onAction\b/.test(code);
  return hasInit && hasAction ? "a2ui" : "schema";
}

export function publishVibeMicroTool(options: {
  rootToolsDir: string;
  rootSourcesDir?: string;
  slug: string;
  title: string;
  description?: string;
  ui?: "schema" | "a2ui";
  inputSchema?: Record<string, unknown>;
  permissions?: string[];
  code: string;
  authorAgentId?: string;
  showInLauncher?: boolean;
}): ToolRegistryInput {
  const slug = sanitizeSlug(options.slug);
  const title = options.title.trim().slice(0, 120);
  if (!title) throw new Error("请填写小工具名称。");
  const code = options.code.trim();
  if (!code || code.length > 120_000) {
    throw new Error("小工具脚本不能为空或超过 120 KB。");
  }
  const ui = detectMicroToolUiMode(code, options.ui);
  if (ui === "a2ui") {
    const hasAsyncInit = /\bexport\s+async\s+function\s+(?:init|onInit|render)\b|\bexport\s+const\s+(?:init|onInit|render)\s*=\s*async\b/.test(code);
    if (hasAsyncInit) {
      throw new Error("A2UI 小工具的 init / render 必须是同步函数（禁止使用 async）：请先同步返回缓存或首屏占位，再在后台异步加载数据并通过 ctx.update() 推送更新。");
    }
    const hasEntry = /\bexport\s+function\s+(?:init|onInit|render)\b|\bexport\s+const\s+(?:init|onInit|render)\b|\bexport\s+default\b/.test(code);
    if (!hasEntry) {
      throw new Error("A2UI 交互小工具脚本需要导出同步的 `init(input, ctx)` / `render(input, ctx)` 或 `export default`。");
    }
  } else if (!code.includes("export default")) {
    throw new Error("小工具脚本需要包含 `export default async function run(input)`。");
  }

  const manifest = validateMicroToolManifest({
    schemaVersion: 2,
    slug,
    title,
    description: options.description ?? "",
    version: "1.0.0",
    entry: "command.mjs",
    ui,
    inputSchema: options.inputSchema ?? { type: "object", properties: {} },
    outputSchema: {},
    permissions: options.permissions ?? [],
    showInLauncher: options.showInLauncher !== false,
  });

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const codeBody = `${code}\n`;
  let persistedSourceDir: string | null = null;
  if (options.rootSourcesDir) {
    persistedSourceDir = ensureToolSourceDir(options.rootSourcesDir, slug);
    writeFileSync(join(persistedSourceDir, MICRO_TOOL_MANIFEST_FILE), manifestJson, "utf8");
    writeFileSync(join(persistedSourceDir, "command.mjs"), codeBody, "utf8");
  }

  const stagingDir = mkdtempSync(join(tmpdir(), "keyline-vibe-tool-"));
  try {
    writeFileSync(join(stagingDir, MICRO_TOOL_MANIFEST_FILE), manifestJson, "utf8");
    writeFileSync(join(stagingDir, "command.mjs"), codeBody, "utf8");
    return importMicroToolPackage(
      stagingDir,
      options.rootToolsDir,
      "agent_authored",
      options.authorAgentId,
      { sourceRef: persistedSourceDir },
    );
  } finally {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
