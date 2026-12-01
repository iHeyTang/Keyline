import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import {
  MAX_UPLOAD_BYTES, boundText, errorMessage,
  type AgentProfile, type ApprovalActionKind, type ChannelRole, type HostToolResult,
  type ReviewVerdict, type ToolDefinition,
} from "./protocol.ts";
import type { AgentStore } from "./store.ts";
import { inferMimeType } from "./workspace-isolation.ts";

export interface McpRunGrant {
  token: string;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  role: ChannelRole;
  agent: AgentProfile;
  taskDir: string;
  cwd: string;
}

export interface McpBridgeCallbacks {
  hostCall: (method: string, args: object) => Promise<unknown>;
  onTaskCreated: (taskId: string, channelId: string) => void;
  onMailSent: (mailId: string, channelId: string, toAgentId?: string, autoWake?: boolean) => void;
  onSubmitReview: (args: {
    taskId: string;
    reviewerAgentId: string;
    verdict: Exclude<ReviewVerdict, "pending">;
    summary: string;
    issues: string[];
  }) => unknown;
  requestApproval: (input: {
    channelId: string;
    taskId?: string;
    runId: string;
    agentId: string;
    actionKind: ApprovalActionKind;
    title: string;
    detail: Record<string, unknown>;
  }) => Promise<"approved" | "rejected">;
  listRunningAgentCounts: () => Record<string, number>;
}

interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function isPathInside(root: string, candidate: string): boolean {
  try {
    const resolvedRoot = realpathSync(root);
    const resolvedTarget = realpathSync(candidate);
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep);
  } catch {
    return false;
  }
}

function resolveBridgeScript(): string {
  const besideRunner = resolve(fileURLToPath(new URL("./mcp-stdio-bridge.mjs", import.meta.url)));
  if (existsSync(besideRunner)) return besideRunner;
  const bundled = resolve(process.cwd(), "src-tauri", "runtime-dist", "mcp-stdio-bridge.mjs");
  if (existsSync(bundled)) return bundled;
  const sibling = resolve(fileURLToPath(new URL("../../runtime/mcp-stdio-bridge.mjs", import.meta.url)));
  if (existsSync(sibling)) return sibling;
  return besideRunner;
}

export class LocalMcpBridge {
  private readonly store: AgentStore;
  private readonly callbacks: McpBridgeCallbacks;
  private readonly grants = new Map<string, McpRunGrant>();
  private server?: Server;
  private port?: number;
  private starting?: Promise<string>;

  constructor(store: AgentStore, callbacks: McpBridgeCallbacks) {
    this.store = store;
    this.callbacks = callbacks;
  }

  async ensureStarted(): Promise<string> {
    if (this.port) return `http://127.0.0.1:${this.port}/mcp`;
    if (this.starting) return this.starting;
    this.starting = new Promise<string>((resolveUrl, reject) => {
      const server = createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("无法绑定本地 MCP 服务端口。"));
          return;
        }
        this.server = server;
        this.port = address.port;
        resolveUrl(`http://127.0.0.1:${address.port}/mcp`);
      });
    });
    return this.starting;
  }

  async issueToken(input: Omit<McpRunGrant, "token">) {
    const url = await this.ensureStarted();
    const token = randomBytes(24).toString("hex");
    this.grants.set(token, { ...input, token });
    const bridgeScript = resolveBridgeScript();
    return {
      url,
      token,
      stdioBridgeCommand: process.execPath,
      stdioBridgeArgs: [bridgeScript],
    };
  }

  revokeToken(token: string) {
    this.grants.delete(token);
  }

  revokeRun(runId: string) {
    for (const [token, grant] of this.grants) {
      if (grant.runId === runId) this.grants.delete(token);
    }
  }

  async close() {
    this.grants.clear();
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    this.starting = undefined;
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST" || (req.url && req.url !== "/mcp")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const auth = req.headers.authorization ?? "";
    const match = /^Bearer\s+([a-f0-9]{32,128})$/i.exec(auth.trim());
    const grant = match ? this.grants.get(match[1]!) : undefined;
    if (!grant) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > MAX_BODY_BYTES) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          return;
        }
        chunks.push(buf);
      }
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid request stream" }));
      return;
    }

    let packet: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      packet = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    const { id, method, params = {} } = packet;
    if (method === "notifications/initialized" || id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    try {
      const result = await this.handleRpc(grant, String(method ?? ""), params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: errorMessage(error) },
      }));
    }
  }

  private toolsForGrant(grant: McpRunGrant): McpToolDescriptor[] {
    const policy = grant.agent.mcpPolicy;
    const tools: McpToolDescriptor[] = [];

    if (policy.team) {
      tools.push(
        {
          name: "team_list_agents",
          description: "List agents in the current channel/team, their roles (leader/worker/reviewer), specialties, and active load.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: "team_create_task",
          description: "Create a collaborative task in this channel, assign an agent and optional reviewer, and declare upstream dependencies.",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string" },
              text: { type: "string" },
              assigneeAgentId: { type: "string" },
              reviewerAgentId: { type: "string" },
              dependsOnTaskIds: { type: "array", items: { type: "string" } },
              workspaceMode: { type: "string", enum: ["shared", "isolated_dir", "git_worktree"] },
              priority: { type: "integer" },
            },
            required: ["title", "text"],
            additionalProperties: false,
          },
        },
        {
          name: "team_get_task",
          description: "Get task status, dependencies, review history, and result artifacts.",
          inputSchema: {
            type: "object",
            properties: { taskId: { type: "string" } },
            required: ["taskId"],
            additionalProperties: false,
          },
        },
        {
          name: "team_send_mail",
          description: "Send an asynchronous message (question, answer, handoff, delegate, status) to another agent or broadcast in the channel.",
          inputSchema: {
            type: "object",
            properties: {
              toAgentId: { type: "string" },
              taskId: { type: "string" },
              kind: { type: "string", enum: ["delegate", "question", "answer", "handoff", "review_request", "status"] },
              subject: { type: "string" },
              body: { type: "string" },
              artifactIds: { type: "array", items: { type: "string" } },
              hopCount: { type: "integer" },
              autoWake: { type: "boolean" },
            },
            required: ["kind", "subject", "body"],
            additionalProperties: false,
          },
        },
        {
          name: "team_read_mail",
          description: "Read mailbox messages addressed to this agent in the current channel.",
          inputSchema: {
            type: "object",
            properties: {
              unreadOnly: { type: "boolean" },
              markRead: { type: "boolean" },
              limit: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
      );
      if (grant.role === "reviewer" || grant.role === "leader") {
        tools.push({
          name: "team_submit_review",
          description: "Submit a formal review verdict (approved, changes_requested, or escalated) for a task under review.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              verdict: { type: "string", enum: ["approved", "changes_requested", "escalated"] },
              summary: { type: "string" },
              issues: { type: "array", items: { type: "string" } },
            },
            required: ["taskId", "verdict", "summary"],
            additionalProperties: false,
          },
        });
      }
    }

    if (policy.artifacts) {
      tools.push(
        {
          name: "artifact_list",
          description: "List artifacts produced in the current channel or by a specific task.",
          inputSchema: {
            type: "object",
            properties: { taskId: { type: "string" } },
            additionalProperties: false,
          },
        },
        {
          name: "artifact_read",
          description: "Read UTF-8 text contents from an artifact by ID.",
          inputSchema: {
            type: "object",
            properties: {
              artifactId: { type: "string" },
              offset: { type: "integer" },
              length: { type: "integer" },
            },
            required: ["artifactId"],
            additionalProperties: false,
          },
        },
        {
          name: "artifact_publish",
          description: "Publish a file created inside the task workspace or outputs directory as a shared Keyline artifact.",
          inputSchema: {
            type: "object",
            properties: {
              path: { type: "string" },
              name: { type: "string" },
              mimeType: { type: "string" },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
      );
    }

    if (policy.memoryRead) {
      tools.push({
        name: "memory_search",
        description: "Search Keyline long-term memory across global, agent-private, and channel scopes.",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          additionalProperties: false,
        },
      });
    }

    if (policy.memoryWrite) {
      tools.push({
        name: "memory_propose",
        description: "Save or update a reusable preference or fact in this agent's private scope or channel scope.",
        inputSchema: {
          type: "object",
          properties: {
            scope: { type: "string", enum: ["agent", "channel", "global"] },
            key: { type: "string" },
            value: { type: "string" },
          },
          required: ["key", "value"],
          additionalProperties: false,
        },
      });
    }

    if (policy.extensions) {
      tools.push(
        {
          name: "keyline_list_extensions",
          description: "List enabled Keyline extensions allowed for this agent.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            additionalProperties: false,
          },
        },
        {
          name: "keyline_run_extension",
          description: "Invoke a declared command on an allowed Keyline extension (e.g. calculator, diff, translation, note, image-studio).",
          inputSchema: {
            type: "object",
            properties: {
              extensionId: { type: "string" },
              command: { type: "string" },
              arguments: { type: "object" },
            },
            required: ["extensionId", "command"],
            additionalProperties: false,
          },
        },
      );
    }

    return tools;
  }

  private async handleRpc(grant: McpRunGrant, method: string, params: Record<string, unknown>) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "keyline-local-mcp", version: "0.4.0" },
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: this.toolsForGrant(grant) };
      case "tools/call": {
        const name = String(params.name ?? "");
        const allowed = this.toolsForGrant(grant).some((tool) => tool.name === name);
        if (!allowed) throw new Error(`当前智能体无权调用 MCP 工具：${name}`);
        const args = (params.arguments && typeof params.arguments === "object"
          ? params.arguments : {}) as Record<string, unknown>;
        const payload = await this.executeTool(grant, name, args);
        return { content: [{ type: "text", text: JSON.stringify(payload) }] };
      }
      default:
        throw new Error(`Unsupported MCP method: ${method}`);
    }
  }

  private async executeTool(grant: McpRunGrant, name: string, args: Record<string, unknown>): Promise<unknown> {
    const ws = this.store.workspace;

    switch (name) {
      case "team_list_agents": {
        const channel = ws.getChannel(grant.channelId);
        const loads = this.callbacks.listRunningAgentCounts();
        if (channel.kind === "team" && channel.members?.length) {
          return channel.members.map((member) => {
            const profile = ws.getAgent(member.agentId);
            return {
              id: profile.id, slug: profile.slug, name: profile.name,
              description: profile.description, role: member.role,
              activeRuns: loads[profile.id] ?? 0, maxConcurrency: profile.maxConcurrency,
            };
          });
        }
        return ws.listAgents().map((profile) => ({
          id: profile.id, slug: profile.slug, name: profile.name,
          description: profile.description, role: "worker",
          activeRuns: loads[profile.id] ?? 0, maxConcurrency: profile.maxConcurrency,
        }));
      }

      case "team_create_task": {
        const title = String(args.title ?? "").trim();
        const text = String(args.text ?? "").trim();
        if (!title || !text) throw new Error("任务标题和内容不能为空。");
        const channel = ws.getChannel(grant.channelId);
        const assigneeAgentId = typeof args.assigneeAgentId === "string" && args.assigneeAgentId.trim()
          ? args.assigneeAgentId.trim() : grant.agentId;
        ws.getAgent(assigneeAgentId);
        const reviewerAgentId = typeof args.reviewerAgentId === "string" && args.reviewerAgentId.trim()
          ? args.reviewerAgentId.trim() : undefined;
        if (reviewerAgentId) ws.getAgent(reviewerAgentId);
        const task = this.store.createBackgroundTask({
          requestId: `mcp:${grant.runId}:${randomBytes(6).toString("hex")}`,
          title, text,
          channelId: grant.channelId,
          creatorAgentId: grant.agentId,
          assigneeAgentId,
          reviewerAgentId,
          parentTaskId: grant.taskId,
          workspaceMode: typeof args.workspaceMode === "string"
            ? args.workspaceMode as "shared" | "isolated_dir" | "git_worktree" : undefined,
          maxReviewRounds: channel.guardrails.maxReviewRounds,
          priority: typeof args.priority === "number" ? args.priority : 0,
        });
        const deps = Array.isArray(args.dependsOnTaskIds) ? args.dependsOnTaskIds : [];
        for (const dep of deps) {
          if (typeof dep === "string" && dep.trim()) ws.addDependency(task.id, dep.trim());
        }
        this.callbacks.onTaskCreated(task.id, grant.channelId);
        return { taskId: task.id, status: task.status, assigneeAgentId, reviewerAgentId, dependsOn: ws.listDependencies(task.id) };
      }

      case "team_get_task": {
        const taskId = String(args.taskId ?? "").trim();
        const detail = this.store.backgroundDetail(taskId, false);
        if (detail.task.channelId && detail.task.channelId !== grant.channelId) {
          throw new Error("不能跨频道访问该任务。");
        }
        return {
          task: detail.task,
          reviews: ws.listReviews(taskId),
          dependenciesMet: ws.areDependenciesMet(taskId),
        };
      }

      case "team_send_mail": {
        const mail = ws.sendMail({
          channelId: grant.channelId,
          taskId: typeof args.taskId === "string" ? args.taskId : grant.taskId,
          fromAgentId: grant.agentId,
          toAgentId: typeof args.toAgentId === "string" ? args.toAgentId : undefined,
          kind: args.kind as "delegate" | "question" | "answer" | "handoff" | "review_request" | "status",
          subject: String(args.subject ?? ""),
          body: String(args.body ?? ""),
          artifactIds: Array.isArray(args.artifactIds) ? args.artifactIds.map(String) : [],
          hopCount: typeof args.hopCount === "number" ? args.hopCount : 1,
        });
        this.callbacks.onMailSent(mail.id, grant.channelId, mail.toAgentId, args.autoWake === true);
        return mail;
      }

      case "team_read_mail": {
        const messages = ws.listMail({
          channelId: grant.channelId,
          toAgentId: grant.agentId,
          unreadOnly: args.unreadOnly === true,
          limit: typeof args.limit === "number" ? args.limit : 20,
        });
        if (args.markRead !== false && messages.length) {
          ws.markMailRead(messages.map(({ id }) => id));
        }
        return { messages };
      }

      case "team_submit_review": {
        return this.callbacks.onSubmitReview({
          taskId: String(args.taskId ?? ""),
          reviewerAgentId: grant.agentId,
          verdict: args.verdict as Exclude<ReviewVerdict, "pending">,
          summary: String(args.summary ?? ""),
          issues: Array.isArray(args.issues) ? args.issues.map(String) : [],
        });
      }

      case "artifact_list": {
        if (typeof args.taskId === "string" && args.taskId.trim()) {
          const detail = this.store.backgroundDetail(args.taskId.trim(), false);
          if (detail.task.channelId && detail.task.channelId !== grant.channelId) {
            throw new Error("不能跨频道读取产物。");
          }
          return { artifacts: detail.task.result?.artifacts ?? [] };
        }
        const snap = this.store.snapshot(undefined, grant.channelId);
        const artifacts = snap.runs.flatMap((run) => run.artifacts);
        return { artifacts };
      }

      case "artifact_read": {
        const id = String(args.artifactId ?? "").trim();
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const length = typeof args.length === "number" ? Math.min(args.length, 32_768) : 16_384;
        const chunk = this.store.readArtifact(id, offset, length);
        return {
          artifact: chunk.artifact,
          offset: chunk.offset,
          nextOffset: chunk.nextOffset,
          text: chunk.buffer.toString("utf8"),
        };
      }

      case "artifact_publish": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) throw new Error("请提供要发布的文件路径。");
        const candidate = isAbsolute(rawPath) ? rawPath : join(grant.cwd, rawPath);
        if (!existsSync(candidate)) throw new Error("待发布的文件不存在。");
        if (!isPathInside(grant.taskDir, candidate) && !isPathInside(grant.cwd, candidate)) {
          throw new Error("只能发布当前任务目录或工作目录内的文件。");
        }
        const stat = statSync(candidate);
        if (!stat.isFile() || stat.size > MAX_UPLOAD_BYTES) throw new Error("文件无效或超过 16 MB 上限。");
        const bytes = readFileSync(candidate);
        const name = typeof args.name === "string" && args.name.trim()
          ? args.name.trim() : candidate.split(/[\\/]/).pop() ?? "artifact";
        const mimeType = typeof args.mimeType === "string" && args.mimeType.trim()
          ? args.mimeType.trim() : inferMimeType(name);
        const artifact = this.store.putArtifact(grant.runId, name, mimeType, bytes);
        return { artifact, previewLink: `keyline://artifact/${artifact.id}` };
      }

      case "memory_search": {
        const query = String(args.query ?? "").trim().toLowerCase();
        const allowedScopes = new Set<string>([`agent:${grant.agentId}`, `channel:${grant.channelId}`]);
        if (grant.agent.memoryMode !== "private_only") allowedScopes.add("global");
        const items = this.store.listMemory().filter((item) => {
          if (!allowedScopes.has(item.scope)) return false;
          if (!query) return true;
          return item.key.toLowerCase().includes(query) || item.value.toLowerCase().includes(query);
        });
        return { items: items.slice(0, 24) };
      }

      case "memory_propose": {
        const key = String(args.key ?? "").trim();
        const value = String(args.value ?? "").trim();
        if (!key || !value) throw new Error("记忆名称和内容不能为空。");
        if (CREDENTIAL_IN_MEMORY.test(`${key}\n${value}`)) throw new Error("凭据不能保存到长期记忆。");
        const scopeChoice = args.scope === "channel" ? `channel:${grant.channelId}`
          : args.scope === "global" && grant.agent.memoryMode === "shared_global" ? "global"
          : `agent:${grant.agentId}`;
        const saved = this.store.memoryUpdate(scopeChoice, key, boundText(value, 900), `agent:${grant.agentId}`);
        return saved.record;
      }

      case "keyline_list_extensions": {
        const result = await this.callbacks.hostCall("extension.list", {
          runId: grant.runId,
          query: typeof args.query === "string" ? args.query : "",
          page: 1,
        });
        const allowAll = grant.agent.extensionIds.includes("*");
        if (allowAll || !result || typeof result !== "object") return result;
        const allowedSet = new Set(grant.agent.extensionIds);
        const list = (result as { extensions?: { id?: string }[] }).extensions;
        if (Array.isArray(list)) {
          return { ...result, extensions: list.filter((ext) => ext.id && allowedSet.has(ext.id)) };
        }
        return result;
      }

      case "keyline_run_extension": {
        const extensionId = String(args.extensionId ?? "").trim();
        const command = String(args.command ?? "").trim();
        if (!extensionId || !command) throw new Error("请提供扩展标识和命令名称。");
        const allowAll = grant.agent.extensionIds.includes("*");
        if (!allowAll && !grant.agent.extensionIds.includes(extensionId)) {
          throw new Error(`当前智能体未被授权使用扩展：${extensionId}`);
        }
        const definitions = await this.callbacks.hostCall("tool.list", { runId: grant.runId, extensionId }) as ToolDefinition[];
        const target = Array.isArray(definitions) ? definitions.find((tool) => tool.name === command) : undefined;
        const isReadOnly = target ? target.sideEffect === "read" : false;
        if (!isReadOnly) {
          const decision = await this.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "extension_write",
            title: `执行扩展写操作：${extensionId}.${command}`,
            detail: { extensionId, command, arguments: args.arguments ?? {} },
          });
          if (decision !== "approved") throw new Error("用户拒绝了此扩展写操作。");
        }
        const reply = await this.callbacks.hostCall("tool.call", {
          name: command,
          extensionId,
          arguments: args.arguments ?? {},
          runId: grant.runId,
          ...(isReadOnly ? { readOnly: true } : {}),
        }) as HostToolResult;
        const artifacts = (reply?.artifacts ?? []).map((artifact) =>
          this.store.putArtifact(grant.runId, artifact.name, artifact.mimeType,
            "text" in artifact ? Buffer.from(artifact.text, "utf8") : Buffer.from(artifact.base64, "base64")));
        return {
          output: reply?.output ?? null,
          artifacts: artifacts.map((a) => ({ ...a, previewLink: `keyline://artifact/${a.id}` })),
        };
      }

      default:
        throw new Error(`未知 MCP 工具：${name}`);
    }
  }
}
