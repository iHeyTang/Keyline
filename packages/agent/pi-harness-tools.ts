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
const GATEWAY = new Set(["keyline_toolset_help", "keyline_toolset_read", "keyline_toolset_exec"]);
const MAX_INITIAL_BYTES = 8_500;
const MAX_RESULT_BYTES = 10_240;

// Only provably read-only, non-image, non-approval native tools may run concurrently in a tool batch.
// Every mutating, approval-gated, image-returning, handoff, or unknown tool runs sequentially.
const PARALLEL_SAFE_NATIVE_TOOLS = new Set([
  "read_file",
  "glob",
  "grep",
  "update_plan",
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
async function rpc<T>(endpoint: RuntimeMcpEndpoint, signal: AbortSignal, method: string, params = {}): Promise<T> {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint.url) || !endpoint.token) {
    throw new Error("本机工具授权地址无效。");
  }
  const response = await fetch(endpoint.url, {
    method: "POST", signal, redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + endpoint.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error("本机工具连接或授权已失效。");
  const packet = await response.json() as { error?: { message?: string }; result?: T };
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
  ["memory_search", /记忆|还记得|偏好|之前提到/],
  ["memory_write", /记住|记下来|忘掉/],
  ["skill_read", /浏览器|网页|技能|\$[a-z]/],
  ["keyline_list_tools", /小工具|微工具/],
  ["keyline_run_tool", /小工具|微工具/],
  ["team_list_agents", /伙伴|团队成员/],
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

function approvalDenied(text: string, failed: boolean): boolean {
  if (failed) return /用户(?:已)?(?:拒绝|未批准|取消)|主人(?:已)?拒绝|user (?:denied|rejected)/i.test(text);
  try {
    const result = JSON.parse(text);
    return result?.approved === false || result?.status === "rejected"
      || (typeof result?.message === "string" && /用户(?:已)?(?:拒绝|未批准|取消)/.test(result.message));
  } catch { return false; }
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

  async load(hasRecentFiles = false) {
    const { mcpEndpoint, prompt, quickMode } = this.request;
    if (!mcpEndpoint || quickMode) return;
    const { tools } = await rpc<{ tools: McpToolDescriptor[] }>(mcpEndpoint, this.signal, "tools/list");
    const query = [prompt, ...this.request.attachments.map(a => a.name.split(".").pop())].join(" ").toLowerCase();
    for (const tool of tools) {
      if (tool.name === DISCOVER || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || !tool.inputSchema) continue;
      this.catalog.set(tool.name, tool);
    }
    // Keep the native, permission-filtered gateway available. Add direct matches
    // without sending every plugin's full schema on every model request.
    const focused = /_document|analyze_data|organize_files|文档|表格|汇总|统计|纪要|简报|幻灯片|打包|转换|pdf|ppt|docx|xlsx|excel|word|csv|zip|识图|图片|图像/.test(query);
    const tabular = this.request.attachments.some(a => /\.(xlsx|csv|tsv|json)$/i.test(a.name))
      && /汇总|筛选|分组|统计|排序/.test(query) && !/ppt|docx|pdf|word|多表|图表/.test(query);
    const canDeferGateway = focused && !/网页|浏览器|https?:|工具包/.test(query);
    // The foreground desk can require a tracked handoff for formal work.
    // Make its schema visible before the first call, not after a failed guess.
    const handoff = this.request.privateChatTaskRouting || (this.request.piForegroundDesk && !tabular
      && /纪要|简报|汇报|报告|幻灯片|演示稿|ppt|docx|word|pdf|后台任务/.test(query));
    // With only inline source material the writer verifies its own output.
    // Leave the reader discoverable for further inspection or recovery.
    const inlineDraft = !hasRecentFiles && !this.request.attachments.length
      && /生成|创建|制作|整理|写成|撰写|做成|create_document/.test(query)
      && !/附件|读取|回读|查看|提取|检查内容|核对内容|对照|对比|修改|修订|read_document/.test(query)
      && this.catalog.get("create_document")?.annotations && INTENTS.get("create_document")!.test(query);
    const ranked = [...this.catalog.values()].map(tool => ({
      tool, score: handoff && tool.name === "matter_create" && tool.annotations ? 100
        : GATEWAY.has(tool.name) ? (focused ? 1 : 1_000) : rank(tool, query),
    })).sort((a, b) => b.score - a.score);
    let remaining = MAX_INITIAL_BYTES;
    const codingIntent = /代码|源码|仓库|修复|调试|重构|实现|补丁|编译|构建|测试|bug|fix|debug|refactor|patch|read_file|edit_file|apply_patch|grep|glob/i.test(query);
    const maxInitialTools = codingIntent ? 9 : 7;
    const deferred: string[] = [];
    for (const { tool, score } of ranked) {
      const size = Buffer.byteLength(JSON.stringify(tool));
      // analyze_data can export a verified workbook itself. Defer the general
      // writer and reader until the model explicitly asks for custom layout.
      const defer = (inlineDraft && tool.name === "read_document") ||
        (tabular && ["create_document", "read_document"].includes(tool.name)
          && !query.includes(tool.name) && this.catalog.get("analyze_data")?.annotations);
      const full = this.initial.length >= maxInitialTools || (size > remaining && score < 50) || (score === 0 && ranked.length > 7);
      if (defer || (GATEWAY.has(tool.name) ? canDeferGateway : full)) {
        deferred.push(tool.name);
        continue;
      }
      this.initial.push(this.wrap(tool));
      remaining -= size;
    }
    if (deferred.length) this.initial.push(this.findTool(deferred));
    this.initial.sort((a, b) => a.name.localeCompare(b.name));
  }

  hasNative(name: string) {
    return !!this.catalog.get(name)?.annotations;
  }

  current() {
    return [...this.initial, ...this.discovered.values()];
  }

  private findTool(names: string[]): AgentTool {
    return {
      name: DISCOVER, label: "查找工具",
      executionMode: "sequential",
      description: "按名称或关键词加载最多 4 个已授权工具，下轮可直接调用。可选工具含 " + boundText(names.sort().join(", "), 1_500),
      parameters: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 256 } }, required: ["query"], additionalProperties: false },
      execute: async (_, args) => {
        const query = String((args as { query: string }).query).trim().toLowerCase();
        const selected = names.map(name => this.catalog.get(name)!)
          .map(tool => ({ tool, score: rank(tool, query) }))
          .filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, 4);
        for (const { tool } of selected) {
          this.discovered.delete(tool.name);
          this.discovered.set(tool.name, this.wrap(tool));
        }
        while (this.discovered.size > 10) this.discovered.delete(this.discovered.keys().next().value!);
        return textResult(selected.length
          ? "已加载 " + selected.map(({ tool }) => tool.name).join(", ")
          : "没有匹配项。请换用简短关键词，或查看 keyline_toolset_help 可用的工具包。");
      },
    };
  }

  private wrap(tool: McpToolDescriptor): AgentTool {
    const parallelSafe = Boolean(tool.annotations?.readOnlyHint) && PARALLEL_SAFE_NATIVE_TOOLS.has(tool.name);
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
              const receipt = JSON.parse(text);
              if (typeof receipt?.matterId === "string" && receipt.matterId.trim()
                  && typeof receipt.ownerAgentId === "string" && receipt.ownerAgentId.trim()
                  && (receipt.matterPhase === "planning" || receipt.reused === true) && receipt.ok !== false) {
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
              if (JSON.parse(text)?.ok === false) failed = true;
            }
            if (/^browser_(open|click|type|navigate|scroll|tabs)$/.test(actual)) {
              const receipt = JSON.parse(text);
              if (receipt?.ok === false) failed = true;
              else this.changes++;
              if (receipt?.verification && receipt.verification.textFound !== true)
                text += "\n尚未确认结果，请重新读取快照。不要重复提交。";
            }
            if (["create_document", "edit_document", "organize_files", "analyze_data"].includes(actual)) {
              const out = JSON.parse(text);
              if (out.savedAndChecked && out.artifact?.id) this.deliveries.set(out.artifact.id, out.artifact.name);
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
          : (() => {
              const clipped = boundText(safe, MAX_RESULT_BYTES);
              return textResult(clipped === safe ? safe : clipped + "\n[内容已截短。如需更多，请缩小范围或分页读取。]", failed);
            })();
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
    const key = signature(actual, gateway ? gateway.input ?? {} : args);
    const scroll = this.hasNative(name) && actual === "browser_scroll";
    // A fresh snapshot after page interaction is not a polling loop.
    const browserRead = this.hasNative(name) && (actual === "browser_snapshot" || actual === "browser_screenshot");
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
    const mode = this.request.executionSafetyMode ?? this.request.agent.executionSafetyMode ?? "workspace_write";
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
      return this.deny(mode === "readonly"
        ? `当前安全策略已拒绝工具「${name}」：当前任务或伙伴处于只读安全模式（readonly），禁止该操作。请改用只读方式继续或向用户说明限制。`
        : `当前安全策略已拒绝工具「${name}」，未执行。请勿重复该调用，自行决定改用替代方案或向用户说明限制。`);
    }
    const read = tool.annotations ? (tool.annotations.readOnlyHint || (name === "analyze_data"
      && (args as Record<string,unknown>).export === undefined)) : this.request.resolvePluginToolRisk?.(name) === "read";
    const mediaReplay = (
      name === "keyline_generate_image"
      || name === "keyline_generate_video"
      || name === "keyline_generate_music"
      || name === "keyline_generate_speech"
      || name === "keyline_get_media_job"
    ) && tool.annotations?.idempotentHint;
    if (count > 1 && !read && !scroll && !mediaReplay && name !== "external_mcp_list") return this.block("检测到相同的写入请求，已停止以避免重复执行。");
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
