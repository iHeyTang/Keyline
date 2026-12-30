import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { McpToolDescriptor } from "./mcp/types.ts";
import { boundText, errorMessage } from "./protocol.ts";
import {
  boundMediaAwareToolPayload,
  isMediaToolName,
  MEDIA_TOOL_MAX_PAYLOAD_BYTES,
} from "./media-provenance.ts";
import type { RuntimeLaunchRequest, RuntimeMcpEndpoint } from "./runtime-adapter.ts";
import {
  buildRuntimePermissionOptions,
  classifyKeylineNativeMcpPermission,
  classifyPluginTool,
  type PauseableTimeout,
} from "./runtime-permissions.ts";

import { piBudget } from "./pi-policy.ts";
import { unpackToolResult, type ToolResponse } from "./pi-tool-result.ts";

const DISCOVER = "keyline_find_tools";
const MAX_INITIAL_BYTES = 8_500;
const MAX_RESULT_BYTES = 10_240;
const MAX_FRESH_SEED_TOOLS = 6;
const MAX_DISCOVERED_TOOLS = 24;

// Deterministic session-stable core native tools exposed in Zone 1 whenever authorized in the catalog.
// Keeping this prefix independent of prompt text preserves KV prompt cache across turns.
const CORE_BASE_NATIVE_TOOLS = new Set([
  "keyline_toolset_help",
  "keyline_toolset_read",
  "keyline_toolset_exec",
  "read_file",
  "glob",
  "grep",
  "edit_file",
  "apply_patch",
  "shell",
  "subagent",
  "update_plan",
  "matter_plan_update",
  "project_list_files",
  "project_read_file",
  "project_write_file",
  "workbench_context_read",
]);

export interface PiToolsLoadOptions {
  hasRecentFiles?: boolean;
  /** When true, restores `pinnedTools` monotonically without re-ranking by prompt regex. */
  resumed?: boolean;
  /** Monotonically ordered non-base tool names previously exposed in this session. */
  pinnedTools?: readonly string[];
}

// Only provably read-only, non-image, non-approval native tools may run concurrently in a tool batch.
// Every mutating, approval-gated, image-returning, handoff, or unknown tool runs sequentially.
const PARALLEL_SAFE_NATIVE_TOOLS = new Set([
  "read_file",
  "glob",
  "grep",
  "subagent",
  "update_plan",
  "matter_plan_update",
  "project_list_files",
  "project_read_file",
  "read_document",
  "memory_search",
  "skill_read",
  "project_wiki_list",
  "project_wiki_read",
  "project_wiki_history",
  "artifact_list",
  "artifact_read",
  "team_list_agents",
  "team_list_active_runs",
  "team_get_task",
  "project_list",
  "keyline_list_tools",
  "keyline_list_plugins",
  "external_mcp_list",
  "async_command_status",
  "wakeup_watch_list",
]);

const CODE_READ_HOSTED = new Set(["read_file", "glob", "grep", "update_plan"]);
const WRITE_HOSTED = new Set([
  "edit_file",
  "apply_patch",
  "shell",
  "external_mcp_list",
  "external_mcp_call",
  "project_list_files",
  "project_read_file",
  "project_write_file",
  "keyline_generate_image",
  "keyline_generate_video",
  "keyline_generate_music",
  "keyline_generate_speech",
  "keyline_get_media_job",
]);

const DENIED = "该工具操作未获授权，已停止执行。";

function redact(text: string, token?: string): string {
  return (token ? text.replaceAll(token, "[已隐藏]") : text)
    .replace(/\bBearer\s+[^\s"',}]+/gi, "Bearer [已隐藏]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[已隐藏]")
    .replace(/("(?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|password|secret|authorization|cookie)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[已隐藏]"');
}

function textResult(text: string, isError = false): AgentToolResult {
  return { content: [{ type: "text", text }], details: undefined, isError };
}

// Only a run-scoped LocalMcpBridge (or its local broker) can see the host grant.
// Neither the cloud fetch function nor a model-supplied address participates here.
// Uses node:http directly instead of global fetch() to avoid Node 22 Undici's 300s headersTimeout
// on long-running tools such as run_engine_subagent / subagent.
async function rpc<T>(endpoint: RuntimeMcpEndpoint, signal: AbortSignal, method: string, params = {}): Promise<T> {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint.url) || !endpoint.token) {
    throw new Error("本机工具授权地址无效。");
  }
  if (signal.aborted) {
    throw new Error("本机工具请求已取消。");
  }
  const target = new URL(endpoint.url);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const timeoutMs = Math.max(60_000, ((endpoint.toolTimeoutSeconds ?? 900) + 60) * 1000);
  const packet = await new Promise<{ error?: { message?: string }; result?: T }>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, value?: { error?: { message?: string }; result?: T }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value!);
    };
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Authorization: "Bearer " + endpoint.token,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            finish(new Error("本机工具连接或授权已失效。"));
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              error?: { message?: string };
              result?: T;
            };
            finish(undefined, parsed);
          } catch {
            finish(new Error("本机工具返回格式异常。"));
          }
        });
        res.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      },
    );
    const onAbort = () => {
      req.destroy(new Error("本机工具请求已取消。"));
      finish(new Error("本机工具请求已取消。"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => {
      const err = new Error(`本机工具请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒）。`);
      req.destroy(err);
      finish(err);
    });
    req.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.end(body);
  });
  if (packet.error || !packet.result) throw new Error(packet.error?.message || "本机工具未返回结果。");
  return packet.result;
}

// Native descriptions are English. Pick common Chinese intents locally instead
// of paying for a separate model request to identify a tool.
const INTENTS = new Map<string, RegExp>([
  ["read_file", /文件|读取|查看|源码|代码|仓库|修复|调试|重构|实现|补丁|排查|bug|fix|debug|read_file|tsconfig|package\.json/i],
  ["edit_file", /修改|编辑|修复|实现|编写|重构|补丁|代码|源码|bug|fix|edit_file/i],
  ["apply_patch", /修改|编辑|修复|实现|重构|补丁|多文件|代码|源码|patch|apply_patch|refactor/i],
  ["glob", /文件|目录|查找|列出|源码|代码|仓库|项目|结构|glob|find/i],
  ["grep", /搜索|检索|查找|定位|引用|调用|源码|代码|仓库|报错|grep|search/i],
  ["subagent", /并行|子任务|子代理|分开查|同时查|核查|检索|分析|subagent/i],
  ["run_engine_subagent", /codex|claude|antigravity|agy|gemini|跨引擎|换引擎|另一.?引擎|审.?代码|审核|复核/i],
  ["update_plan", /计划|步骤|重构|实现|排查|多文件|方案|plan/i],
  ["project_list_files", /文件|修复|代码|仓库|项目|issue/],
  ["project_read_file", /文件|修复|代码|仓库|项目|issue/],
  ["project_write_file", /修改|修复|代码|仓库|项目|issue/],
  ["shell", /shell|命令|终端|脚本|编[译码]|构建|代码|运行|测试|仓库|修复|\b(?:cli|git|gh|node|npm|python3?|bash|pwd|ls|cargo|pytest|tsc)\b/i],
  ["external_mcp_list", /mcp|外部工具|已挂载/],
  ["external_mcp_call", /mcp|外部工具|已挂载/],
  ["edit_document", /修改|更改|修订|替换|改成|改为|改一下|编辑文档|edit_document|replace/],
  ["create_document", /文档|工作簿|表格|纪要|简报|幻灯片|制作|汇报|报告|word|excel|ppt|docx|xlsx|pdf/],
  ["analyze_data", /分析|汇总|排序|筛选|统计|分组|清洗|订单|csv|xlsx|json/],
  ["read_document", /附件|读取|查看|核对|提取|文档|表格|报告|docx|pdf|pptx|xlsx|csv/],
  ["organize_files", /打包|整理文件|整理附件|归类|压缩包|转换|zip/],
  ["view_image", /截图|图片|看图|裁剪|识图|图像|放大/],
  ["keyline_generate_image", /seedream|nano.?banana|gpt.?image|生图|出图|画一张|绘制|(?:生成|创作|制作).{0,32}(?:图|海报|插画|图标|icon)|generate.{0,32}image/i],
  ["keyline_generate_video", /seedance|kling|可灵|omni|视频|短片|动画|(?:生成|创作|制作).{0,32}(?:视频|短片|mv|宣传片)|generate.{0,32}video/i],
  ["keyline_generate_music", /seed.?audio|mureka|音乐|配乐|歌曲|bgm|伴奏|作曲|(?:生成|创作|制作).{0,32}(?:音乐|配乐|歌曲|曲子|bgm)|generate.{0,32}(?:music|song)/i],
  ["keyline_generate_speech", /tts|语音|配音|旁白|朗读|读出来|播报|豆包语音|(?:生成|合成).{0,32}(?:语音|配音|旁白|音频)|text.?to.?speech|generate.{0,32}(?:speech|voice)/i],
  ["keyline_get_media_job", /(?:视频|音乐|歌曲|配乐|媒体).{0,12}(?:进度|状态|结果|任务)|media_job|(?:video|music).{0,12}status/i],
  ["browser_open", /浏览器|网站|网页|https?:/],
  ["browser_snapshot", /浏览器|网站|网页|https?:|页面|快照/],
  ["browser_screenshot", /网页截图|浏览器截图|截屏|截图/],
  ["browser_scroll", /滚动|下翻|上翻|下拉|翻页/],
  ["browser_click", /点击|点选/],
  ["browser_type", /填写|输入框|填表/],
  ["browser_upload_file", /上传|文件选择|附件上传|上传图片|上传视频/],
  ["memory_search", /记忆|还记得|偏好|之前提到/],
  ["memory_write", /记住|记下来|忘掉/],
  ["skill_read", /浏览器|网页|技能|\$[a-z]/],
  ["keyline_list_tools", /小工具|微工具/],
  ["keyline_run_tool", /小工具|微工具/],
  ["team_list_agents", /伙伴|团队成员/],
  ["team_list_active_runs", /活跃运行|正在运行|运行中|后台任务|负载/],
  ["project_wiki_read", /资料库|项目文档/],
  ["workbench_context_read", /wref_/],
  ["artifact_list", /附件|上传的文件/],
  ["artifact_read", /附件|上传的文件/],
]);

function rank(tool: McpToolDescriptor, query: string) {
  const name = tool.name.toLowerCase();
  const terms = query.split(/[^\p{L}\d_-]+/u).filter(t => t.length > 1).slice(0, 48);
  if (terms.includes(name)) return 100;
  if (INTENTS.get(name)?.test(query)) return 50;
  const description = tool.description.toLowerCase();
  return terms.reduce((score, term) => score + (name.includes(term) ? 3 : term.length > 3 && description.includes(term) ? 1 : 0), 0);
}

function signature(name: string, input: unknown): string {
  const payload = JSON.stringify(input, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    : value);
  return name + ":" + payload;
}

function boundTextTail(text: string, bytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.byteLength <= bytes) return text;
  const start = Math.max(0, encoded.byteLength - Math.max(0, bytes - 3));
  return "…" + encoded.subarray(start).toString("utf8").replace(/^\uFFFD+/, "");
}

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function safeSpillFileName(toolCallId: string, toolName: string): string {
  const cleanId = toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  const cleanTool = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  const hash = createHash("sha256").update(`${toolName}:${toolCallId}`).digest("hex").slice(0, 8);
  return `${cleanId || cleanTool || "tool"}-${hash}.txt`;
}

const PI_SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const PI_SPILL_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const lastPiSpillPruneAt = new Map<string, number>();

function pruneStaleToolSpills(dir: string): void {
  const now = Date.now();
  const last = lastPiSpillPruneAt.get(dir) ?? 0;
  if (now - last < PI_SPILL_PRUNE_INTERVAL_MS) return;
  lastPiSpillPruneAt.set(dir, now);
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".txt")) continue;
      const full = join(dir, entry);
      try {
        const st = statSync(full);
        if (st.isFile() && now - st.mtimeMs > PI_SPILL_TTL_MS) {
          unlinkSync(full);
        }
      } catch {
        // Ignore individual file errors
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

function spillToolOutputToDisk(
  safeText: string,
  toolCallId: string,
  toolName: string,
  request: RuntimeLaunchRequest,
): string | undefined {
  const fileName = safeSpillFileName(toolCallId, toolName);
  const runKey = (request.runId || "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "default";
  const candidateDirs: string[] = [];
  // Spill strictly into private Keyline runtime/state directories; NEVER write into user `request.cwd`!
  if (typeof request.taskDir === "string" && request.taskDir.trim() && existsSync(request.taskDir)) {
    candidateDirs.push(join(request.taskDir, "tool-outputs"));
    const stateRoot = dirname(dirname(request.taskDir));
    if (stateRoot && existsSync(stateRoot)) {
      const privateStateOut = join(stateRoot, "tool-outputs", runKey);
      if (!candidateDirs.includes(privateStateOut)) candidateDirs.push(privateStateOut);
    }
  }
  candidateDirs.push(join(tmpdir(), "keyline-tool-outputs", runKey));

  for (const dir of candidateDirs) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      pruneStaleToolSpills(dir);
      const filePath = join(dir, fileName);
      writeFileSync(filePath, safeText, { encoding: "utf8", mode: 0o600 });
      return filePath;
    } catch {
      // Try next writable directory
    }
  }
  return undefined;
}

function clampAndSpillToolOutput(
  safeText: string,
  maxBytes: number,
  toolCallId: string,
  toolName: string,
  request: RuntimeLaunchRequest,
): string {
  const alreadySpilledByBridge = safeText.includes("[Full output saved to ") || safeText.includes('"_spillPath":');
  const totalBytes = Buffer.byteLength(safeText);
  if (totalBytes <= maxBytes) return safeText;
  // Avoid double-clamping and double-spilling outputs already spilled by `mcp-bridge`.
  if (alreadySpilledByBridge) {
    const existingSpillMatch = /Full output saved to ([^;\]]+)|"_spillPath":"([^"]+)"/.exec(safeText);
    const existingSpillPath = existingSpillMatch?.[1] ?? existingSpillMatch?.[2];
    const footer = existingSpillPath
      ? `\n\n[内容已截短：原始输出共 ${totalBytes} 字节。完整输出已保存至 ${existingSpillPath}，可按需分段读取。]`
      : `\n\n[内容已截短：原始输出共 ${totalBytes} 字节。完整输出已在桥接层落盘。]`;
    const bodyBudget = Math.max(256, maxBytes - Buffer.byteLength(footer));
    return `${boundText(safeText, bodyBudget)}${footer}`;
  }
  const spillPath = spillToolOutputToDisk(safeText, toolCallId, toolName, request);
  const footer = spillPath
    ? `\n\n[内容已截短：原始输出共 ${totalBytes} 字节。完整输出已保存至 ${spillPath}，可按需分段读取。]`
    : `\n\n[内容已截短：原始输出共 ${totalBytes} 字节。如需更多，请缩小范围或分页读取。]`;
  const footerBytes = Buffer.byteLength(footer);
  const divider = "\n... [省略中间输出] ...\n";
  const dividerBytes = Buffer.byteLength(divider);
  const bodyBudget = Math.max(256, maxBytes - footerBytes);
  if (bodyBudget > dividerBytes + 512) {
    const usable = bodyBudget - dividerBytes;
    const headBudget = Math.floor(usable * 0.72);
    const tailBudget = Math.max(0, usable - headBudget);
    const head = boundText(safeText, headBudget);
    const tail = boundTextTail(safeText, tailBudget);
    return `${head}${divider}${tail}${footer}`;
  }
  return `${boundText(safeText, bodyBudget)}${footer}`;
}

function approvalDenied(text: string, failed: boolean): boolean {
  if (failed) return /用户(?:已)?(?:拒绝|未批准|取消)|主人(?:已)?拒绝|user (?:denied|rejected)/i.test(text);
  const result = tryParseJsonObject(text);
  if (!result) return false;
  return result.approved === false || result.status === "rejected"
    || (typeof result.message === "string" && /用户(?:已)?(?:拒绝|未批准|取消)/.test(result.message));
}

export class PiTools {
  private readonly catalog = new Map<string, McpToolDescriptor>();
  private readonly initial: AgentTool[] = [];
  private readonly discovered = new Map<string, AgentTool>();
  private readonly repeats = new Map<string, number>();
  private calls = 0;
  private readonly limit: number;
  readonly deliveries = new Map<string, string>();
  private readonly changedAt = new Map<string, number>();
  private changes = 0;
  private batchDenied = false;
  stopped?: string;
  handoff?: string;

  resetBatchDenial() {
    this.batchDenied = false;
  }

  private readonly request: RuntimeLaunchRequest;
  private readonly signal: AbortSignal;
  private readonly timer: PauseableTimeout;
  private readonly onValidatedToolStart?: (toolCallId: string, toolName: string, args: unknown) => void;

  constructor(
    request: RuntimeLaunchRequest,
    signal: AbortSignal,
    timer: PauseableTimeout,
    onValidatedToolStart?: (toolCallId: string, toolName: string, args: unknown) => void,
  ) {
    this.request = request;
    this.limit = piBudget(request).tools;
    this.signal = signal;
    this.timer = timer;
    this.onValidatedToolStart = onValidatedToolStart;
  }

  async load(options: boolean | PiToolsLoadOptions = false) {
    const opts: PiToolsLoadOptions = typeof options === "boolean" ? { hasRecentFiles: options } : options;
    const { mcpEndpoint, prompt, quickMode } = this.request;
    if (!mcpEndpoint || quickMode) return;
    const { tools } = await rpc<{ tools: McpToolDescriptor[] }>(mcpEndpoint, this.signal, "tools/list");
    for (const tool of tools) {
      if (tool.name === DISCOVER || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || !tool.inputSchema) continue;
      this.catalog.set(tool.name, tool);
    }

    // Zone 1: strictly deterministic core base tool set ordered consistently independent of prompt text.
    if (this.catalog.size <= 7) {
      const allSorted = [...this.catalog.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const tool of allSorted) {
        this.initial.push(this.wrap(tool));
      }
      return;
    }

    const baseNames = new Set<string>();
    const coreTools: McpToolDescriptor[] = [];
    for (const tool of this.catalog.values()) {
      const isCore = Boolean(tool.annotations) && (
        CORE_BASE_NATIVE_TOOLS.has(tool.name)
        || (Boolean(this.request.privateChatTaskRouting) && tool.name === "matter_create")
      );
      if (isCore) {
        baseNames.add(tool.name);
        coreTools.push(tool);
      }
    }
    coreTools.sort((a, b) => a.name.localeCompare(b.name));
    for (const tool of coreTools) {
      this.initial.push(this.wrap(tool));
    }

    const deferredNames = [...this.catalog.keys()]
      .filter((name) => !baseNames.has(name))
      .sort((a, b) => a.localeCompare(b));
    if (deferredNames.length > 0) {
      this.initial.push(this.findTool(deferredNames));
    }

    // Zone 2: monotonically appended tools.
    // On resumed turns, restore prior session tools in exact order without re-ranking by prompt regex
    // so the KV prompt cache prefix stays valid across turns.
    if (opts.resumed) {
      for (const name of opts.pinnedTools ?? []) {
        if (baseNames.has(name) || this.discovered.has(name)) continue;
        const descriptor = this.catalog.get(name);
        if (!descriptor) continue;
        if (this.discovered.size >= MAX_DISCOVERED_TOOLS) break;
        this.discovered.set(name, this.wrap(descriptor));
      }
      if (opts.hasRecentFiles && !baseNames.has("read_document") && !this.discovered.has("read_document")) {
        const readDoc = this.catalog.get("read_document");
        if (readDoc && this.discovered.size < MAX_DISCOVERED_TOOLS) {
          this.discovered.set("read_document", this.wrap(readDoc));
        }
      }
      return;
    }

    // Fresh session Turn 1 only: seed high-confidence direct matches AFTER Zone 1 so first-turn
    // specialized tasks (media, tabular, plugin, desk handoff) avoid an extra discovery round-trip
    // while keeping Zone 1 byte-identical across prompts.
    if (deferredNames.length === 0) return;
    const query = [prompt, ...this.request.attachments.map(a => a.name.split(".").pop())].join(" ").toLowerCase();
    const tabular = this.request.attachments.some(a => /\.(xlsx|csv|tsv|json)$/i.test(a.name))
      && /汇总|筛选|分组|统计|排序/.test(query) && !/ppt|docx|pdf|word|多表|图表/.test(query);
    const handoff = Boolean(this.request.piForegroundDesk) && !tabular
      && /纪要|简报|汇报|报告|幻灯片|演示稿|ppt|docx|word|pdf|后台任务/.test(query);
    const ranked = deferredNames
      .map((name) => this.catalog.get(name)!)
      .map((tool) => ({
        tool,
        score: handoff && tool.name === "matter_create" && tool.annotations ? 100 : rank(tool, query),
      }))
      .filter(({ tool, score }) => {
        if (score <= 0) return false;
        if (tabular && ["create_document", "read_document"].includes(tool.name)
          && !query.includes(tool.name) && this.catalog.get("analyze_data")?.annotations) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

    let remaining = MAX_INITIAL_BYTES;
    for (const { tool, score } of ranked) {
      if (this.discovered.size >= MAX_FRESH_SEED_TOOLS) break;
      const size = Buffer.byteLength(JSON.stringify(tool));
      if (size > remaining && score < 50) continue;
      this.discovered.set(tool.name, this.wrap(tool));
      remaining -= size;
    }
    if (opts.hasRecentFiles && !baseNames.has("read_document") && !this.discovered.has("read_document")) {
      const readDoc = this.catalog.get("read_document");
      if (readDoc && this.discovered.size < MAX_DISCOVERED_TOOLS) {
        this.discovered.set("read_document", this.wrap(readDoc));
      }
    }
  }

  hasNative(name: string) {
    return !!this.catalog.get(name)?.annotations;
  }

  discoveredNames(): string[] {
    return [...this.discovered.keys()];
  }

  current() {
    return [...this.initial, ...this.discovered.values()];
  }

  private findTool(names: string[]): AgentTool {
    const sortedNames = [...names].sort((a, b) => a.localeCompare(b));
    return {
      name: DISCOVER, label: "查找工具",
      executionMode: "sequential",
      description: "按名称或关键词加载最多 4 个已授权工具，下轮可直接调用。可选工具含 " + boundText(sortedNames.join(", "), 1_500),
      parameters: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 256 } }, required: ["query"], additionalProperties: false },
      execute: async (_, args) => {
        const query = String((args as { query: string }).query).trim().toLowerCase();
        const selected = sortedNames.map(name => this.catalog.get(name)!)
          .map(tool => ({ tool, score: rank(tool, query) }))
          .filter(item => item.score > 0)
          .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
          .slice(0, 4);
        const newlyLoaded: string[] = [];
        const alreadyLoaded: string[] = [];
        for (const { tool } of selected) {
          if (this.discovered.has(tool.name)) {
            alreadyLoaded.push(tool.name);
            continue;
          }
          if (this.discovered.size >= MAX_DISCOVERED_TOOLS) break;
          this.discovered.set(tool.name, this.wrap(tool));
          newlyLoaded.push(tool.name);
        }
        if (newlyLoaded.length || alreadyLoaded.length) {
          const parts: string[] = [];
          if (newlyLoaded.length) parts.push("已加载 " + newlyLoaded.join(", "));
          if (alreadyLoaded.length) parts.push("此前已加载（可直接调用） " + alreadyLoaded.join(", "));
          return textResult(parts.join("；"));
        }
        const alreadyBase = this.initial
          .filter((tool) => tool.name !== DISCOVER)
          .map((tool) => this.catalog.get(tool.name))
          .filter((tool): tool is McpToolDescriptor => Boolean(tool && rank(tool, query) > 0))
          .map((tool) => tool.name)
          .slice(0, 4);
        if (alreadyBase.length) {
          return textResult("以下工具已在当前可用列表中，可直接调用：" + alreadyBase.join(", "));
        }
        return textResult("没有匹配项。请换用简短关键词，或查看 keyline_toolset_help 可用的工具包。");
      },
    };
  }

  private wrap(tool: McpToolDescriptor): AgentTool {
    const parallelSafe = tool.name === "subagent"
      || (Boolean(tool.annotations?.readOnlyHint) && PARALLEL_SAFE_NATIVE_TOOLS.has(tool.name));
    return {
      name: tool.name, label: tool.name, description: boundText(tool.description, 750),
      parameters: tool.inputSchema,
      ...(parallelSafe ? {} : { executionMode: "sequential" as const }),
      execute: async (toolCallId, args) => {
        this.signal.throwIfAborted();
        if (this.stopped) return textResult(this.stopped, true);
        this.onValidatedToolStart?.(toolCallId, tool.name, args);
        const endpoint = this.request.mcpEndpoint!;
        let text: string;
        let failed: boolean;
        let images: Awaited<ReturnType<typeof unpackToolResult>>["images"] = [];
        try {
          const call = (name: string, input: unknown) => rpc<ToolResponse>(
            endpoint, this.signal, "tools/call", { name, arguments: input },
          );
          const result = await call(tool.name, args);
          failed = !!result.isError;
          const actual = tool.annotations && /^keyline_toolset_(exec|read)$/.test(tool.name)
            ? String((args as Record<string, unknown>).tool) : tool.name;
          const canView = tool.annotations && this.catalog.get("view_image")?.annotations?.readOnlyHint;
          ({ text, images } = await unpackToolResult(actual, result, canView ? id => call("view_image", { id }) : undefined));
          if (!failed && tool.annotations) {
            if ((actual === "matter_create" || actual === "secretary_create_matter")
                && this.request.piForegroundDesk && !this.request.sessionTaskScope) {
              const receipt = tryParseJsonObject(text);
              if (typeof receipt?.matterId === "string" && receipt.matterId.trim()
                  && typeof receipt.ownerAgentId === "string" && receipt.ownerAgentId.trim()
                  && (receipt.matterPhase === "running" || receipt.matterPhase === "planning" || receipt.reused === true) && receipt.ok !== false) {
                const owner = typeof receipt.ownerName === "string"
                  ? boundText(redact(receipt.ownerName, endpoint.token).replace(/\s+/g, " ").trim(), 90) : "";
                this.handoff = owner ? `已启动后台任务，由${owner}负责。完成后可在任务中查看结果。`
                  : "已启动后台任务，完成后可在任务中查看结果。";
                if (/^[\w:-]{1,128}$/.test(receipt.matterId) && receipt.taskLink === `keyline://task/${receipt.matterId}`) {
                  this.handoff += ` [打开任务](${receipt.taskLink})`;
                }
              }
            }
            if (actual === "shell" || actual === "async_command_start" || actual === "external_mcp_call"
                || actual === "edit_file" || actual === "apply_patch") {
              // Host commands, code edits and mounted MCP calls carry their own outcome
              // inside a successful local JSON-RPC response.
              const parsed = tryParseJsonObject(text);
              if (parsed ? parsed.ok === false : /^\{\s*"ok"\s*:\s*false\b/.test(text)) failed = true;
            }
            if (/^browser_(open|click|type|navigate|scroll|tabs)$/.test(actual)) {
              const receipt = tryParseJsonObject(text);
              const okFalse = receipt ? receipt.ok === false : /^\{\s*"ok"\s*:\s*false\b/.test(text);
              if (okFalse) failed = true;
              else this.changes++;
              const verification = receipt?.verification as Record<string, unknown> | undefined;
              if (verification && verification.textFound !== true)
                text += "\n尚未确认结果，请重新读取快照。不要重复提交。";
            }
            if (["create_document", "edit_document", "organize_files", "analyze_data"].includes(actual)) {
              const out = tryParseJsonObject(text);
              const artifact = out?.artifact as Record<string, unknown> | undefined;
              if (out?.savedAndChecked && typeof artifact?.id === "string" && typeof artifact?.name === "string") {
                this.deliveries.set(artifact.id, artifact.name);
              }
            }
          }
        } catch (err) {
          this.signal.throwIfAborted();
          text = errorMessage(err, endpoint.token);
          failed = true;
        }
        if (approvalDenied(text, failed)) {
          // Do not terminate the entire run on host/user denial; only skip remaining calls in
          // the same stale batch and hand the actual redacted denial feedback back to the model.
          this.batchDenied = true;
          failed = true;
        }
        const actualForCap = tool.annotations && /^keyline_toolset_(exec|read)$/.test(tool.name)
          ? String((args as Record<string, unknown>).tool ?? tool.name)
          : tool.name;
        const safe = redact(text, endpoint.token);
        const output = isMediaToolName(actualForCap)
          ? textResult(boundMediaAwareToolPayload(actualForCap, safe, MAX_RESULT_BYTES, MEDIA_TOOL_MAX_PAYLOAD_BYTES), failed)
          : textResult(clampAndSpillToolOutput(safe, MAX_RESULT_BYTES, toolCallId, actualForCap, this.request), failed);
        output.content.push(...images);
        return output;
      },
    };
  }

  async before(name: string, args: unknown) {
    this.signal.throwIfAborted();
    if (this.handoff) return { block: true, terminate: true, reason: "已交接后台，跳过重复的前台操作。" };
    if (this.stopped) return this.block(this.stopped);
    if (this.batchDenied) {
      return {
        block: true,
        reason: "同批次前序工具未获授权，已跳过本次后续调用；请结合前序拒绝反馈重新决定下一步。",
      };
    }
    const gateway = this.hasNative(name) && /^keyline_toolset_(read|exec)$/.test(name)
      ? args as Record<string, unknown> : undefined;
    const actual = gateway ? String(gateway.tool) : name;
    const actualArgs = (gateway ? (gateway.input ?? {}) : args) as Record<string, unknown> | undefined;
    const mode = this.request.executionSafetyMode ?? this.request.agent.executionSafetyMode ?? "workspace_write";
    const key = signature(actual, gateway ? gateway.input ?? {} : args);
    const scroll = this.hasNative(name) && actual === "browser_scroll";
    // A fresh snapshot or pure read-only screenshot after page interaction is not a polling loop.
    const screenshotIsRead = actual === "browser_screenshot"
      && (mode === "readonly"
        || actualArgs?.saveAsArtifact === false
        || (name === "keyline_toolset_read" && actualArgs?.saveAsArtifact !== true));
    const browserRead = this.hasNative(name) && (actual === "browser_snapshot" || screenshotIsRead);
    if (browserRead && this.changedAt.get(key) !== this.changes) {
      this.repeats.delete(key);
      this.changedAt.set(key, this.changes);
    }
    const count = (this.repeats.get(key) ?? 0) + 1;
    this.repeats.set(key, count);
    if (++this.calls > this.limit || count > ((scroll || name === "keyline_get_media_job") ? 8 : 2)) {
      return this.block("已停止重复或过多的工具调用，请缩小任务范围后继续。");
    }
    if (name === DISCOVER) return;
    const tool = this.catalog.get(name);
    if (!tool) return this.deny(`当前安全策略已拒绝工具「${name}」：该工具未在本轮授权目录中。请先查询可用工具或改用其他方式。`);
    // Only native descriptors have host annotations. Plugin authority comes from
    // the run's grant lookup, never from arguments or a trusted-looking name.
    // These built-ins apply the live grant and action-specific approvals in the host.
    // Never authorize a plugin or external tool based on its name alone.
    const codeReadHosted = tool.annotations && CODE_READ_HOSTED.has(name);
    if (codeReadHosted && (this.request.externalTrustScope ?? "owner") !== "owner") {
      return this.deny(`当前安全策略已拒绝工具「${name}」：外部会话信任边界不允许直接访问本地工作区。请改用允许的方式或向用户说明限制。`);
    }
    const hosted = tool.annotations && WRITE_HOSTED.has(name);
    if (hosted && (mode === "readonly" || (this.request.externalTrustScope ?? "owner") !== "owner")) {
      return this.deny(mode === "readonly"
        ? `当前安全策略已拒绝工具「${name}」：当前任务或伙伴处于只读安全模式（readonly），禁止写操作或外部命令。请改用只读方式继续或向用户说明限制。`
        : `当前安全策略已拒绝工具「${name}」：外部会话信任边界不允许该写操作。请改用允许的方式或向用户说明限制。`);
    }
    const decision = (hosted || codeReadHosted) ? { decision: "allow" as const, actionKind: "extension_write" as const } : tool.annotations
      ? classifyKeylineNativeMcpPermission(name, mode, { server: "keyline", toolName: name, arguments: args })
      : classifyPluginTool(name, mode, this.request.resolvePluginToolRisk);
    if (decision?.decision === "reject") {
      // In non-readonly mode, let `keyline_toolset_read` reach LocalMcpBridge so the host returns
      // the exact actionable gateway guidance (e.g. `请改用 keyline_toolset_exec(...)`) as a normal
      // tool response instead of a vague outer policy rejection.
      if (mode !== "readonly" && name === "keyline_toolset_read" && tool.annotations) {
        return;
      }
      return this.deny(mode === "readonly"
        ? `当前安全策略已拒绝工具「${name}」：当前任务或伙伴处于只读安全模式（readonly），禁止该操作。请改用只读方式继续或向用户说明限制。`
        : `当前安全策略已拒绝工具「${name}」，未执行。请勿重复该调用，自行决定改用替代方案或向用户说明限制。`);
    }
    const read = tool.annotations
      ? (tool.annotations.readOnlyHint
        || (name === "subagent" && (args as Record<string, unknown>)?.readOnly !== false)
        || (name === "run_engine_subagent" && (args as Record<string, unknown>)?.readOnly !== false)
        || (name === "analyze_data" && (args as Record<string,unknown>).export === undefined))
      : this.request.resolvePluginToolRisk?.(name) === "read";
    const mediaReplay = (
      name === "keyline_generate_image"
      || name === "keyline_generate_video"
      || name === "keyline_generate_music"
      || name === "keyline_generate_speech"
      || name === "keyline_get_media_job"
    ) && tool.annotations?.idempotentHint;
    if (count > 1 && !read && !scroll && !browserRead && !mediaReplay && name !== "external_mcp_list") return this.block("检测到相同的写入请求，已停止以避免重复执行。");
    if (read || decision?.decision === "allow") return; // Native writes use the host's own approval cards.
    if (mode === "readonly") {
      return this.deny(`当前安全策略已拒绝工具「${name}」：当前任务或伙伴处于只读安全模式（readonly），禁止该操作。请改用只读方式继续或向用户说明限制。`);
    }
    if (!this.request.onPermissionRequest) {
      return this.deny(`当前安全策略已拒绝工具「${name}」：当前运行环境不支持交互式审批。请改用免审批方式或向用户说明限制。`);
    }
    this.timer.pause();
    try {
      const result = await this.request.onPermissionRequest({
        actionKind: decision?.actionKind ?? "extension_write", title: "允许调用 " + name + "？",
        options: buildRuntimePermissionOptions({ allowSession: false }),
        detail: { engine: "Keyline AI", toolName: name, toolInput: boundText(redact(JSON.stringify(args), this.request.mcpEndpoint?.token), 4_000) },
      });
      if (result !== "approved" && (typeof result === "string" || result?.status !== "approved")) {
        const note = typeof result === "object" && typeof result?.note === "string" ? result.note.trim() : "";
        return this.deny(note
          ? `用户已拒绝工具「${name}」的执行请求（用户附言：${boundText(note, 500)}）。请勿重复发起该操作，结合用户要求调整方案或向用户说明。`
          : `用户已拒绝工具「${name}」的执行请求，未执行。请勿重复发起该操作，自行决定改用其他方式或向用户说明。`);
      }
    } catch {
      return this.deny(`${DENIED} 请改用其他方式或向用户说明。`);
    } finally {
      this.timer.resume();
    }
  }

  private deny(reason: string) {
    this.batchDenied = true;
    return { block: true, reason };
  }

  private block(reason: string) {
    this.stopped = reason;
    return { block: true, terminate: true, reason };
  }
}
