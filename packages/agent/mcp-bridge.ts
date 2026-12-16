import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import {
  ensureToolSourcesRoot,
  MICRO_TOOL_DATA_DIR_NAME,
  MICRO_TOOL_PACKAGES_DIR_NAME,
} from "./micro-tool-runner.ts";
import { errorMessage, type AgentProfile } from "./protocol.ts";
import { resolveEffectiveAgentSkills } from "./skills.ts";
import type { AgentStore } from "./store.ts";
import { resolveAgentRuntimeSkillsDir, syncAgentRuntimeSkills } from "./workspace-isolation.ts";
import {
  MAX_BODY_BYTES,
  UNHANDLED_MCP_TOOL,
  resolveBridgeScript,
  type McpBridgeCallbacks,
  type McpRunGrant,
  type McpToolContext,
  type McpToolDescriptor,
} from "./mcp/types.ts";
import { buildMcpToolsForGrant } from "./mcp/tool-catalog.ts";
import { handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { handleWorkspaceMcpTool } from "./mcp/handlers-workspace.ts";
import { handleToolsAndSkillsMcpTool } from "./mcp/handlers-tools-skills.ts";
import { handleConnectorsMcpTool } from "./mcp/handlers-connectors.ts";
import { handleBrowserMcpTool } from "./mcp/handlers-browser.ts";

export type { McpBridgeCallbacks, McpRunGrant } from "./mcp/types.ts";

const MCP_TOOL_HANDLERS = [
  handleTeamMcpTool,
  handleWorkspaceMcpTool,
  handleToolsAndSkillsMcpTool,
  handleConnectorsMcpTool,
  handleBrowserMcpTool,
] as const;

class McpMethodNotFoundError extends Error {
  readonly rpcCode = -32601;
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

  private createToolContext(): McpToolContext {
    return {
      store: this.store,
      callbacks: this.callbacks,
      skillTemplateVars: () => this.skillTemplateVars(),
      syncPartnerSkills: (partner) => this.syncPartnerSkills(partner),
      refreshRunGrantAgent: (runId, agent) => this.refreshRunGrantAgent(runId, agent),
    };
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

  refreshRunGrantAgent(runId: string, agent: AgentProfile) {
    for (const grant of this.grants.values()) {
      if (grant.runId === runId) {
        grant.agent = agent;
      }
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
      const code = error && typeof error === "object" && "rpcCode" in error && typeof (error as { rpcCode?: unknown }).rpcCode === "number"
        ? (error as { rpcCode: number }).rpcCode
        : -32000;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code, message: errorMessage(error) },
      }));
    }
  }

  private toolsForGrant(grant: McpRunGrant): McpToolDescriptor[] {
    return buildMcpToolsForGrant(grant, this.createToolContext());
  }

  private async handleRpc(grant: McpRunGrant, method: string, params: Record<string, unknown>) {
    switch (method) {
      case "initialize":
        this.callbacks.onToolActivity?.(grant.runId);
        return {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "keyline-local-mcp", version: "0.4.0" },
        };
      case "ping":
        return {};
      case "tools/list":
        this.callbacks.onToolActivity?.(grant.runId);
        return { tools: this.toolsForGrant(grant) };
      case "tools/call": {
        this.callbacks.onToolActivity?.(grant.runId);
        const name = String(params.name ?? "");
        const grantTools = this.toolsForGrant(grant);
        const allowed = grantTools.some((tool) => tool.name === name)
          || (name === "secretary_create_matter" && grantTools.some((tool) => tool.name === "matter_create"));
        if (!allowed) throw new Error(`当前伙伴无权调用 MCP 工具：${name}`);
        const args = (params.arguments && typeof params.arguments === "object"
          ? params.arguments : {}) as Record<string, unknown>;
        try {
          const payload = await this.executeTool(grant, name, args);
          return { content: [{ type: "text", text: JSON.stringify(payload) }] };
        } finally {
          this.callbacks.onToolActivity?.(grant.runId);
        }
      }
      default:
        throw new McpMethodNotFoundError(`Unsupported MCP method: ${method}`);
    }
  }

  private skillTemplateVars(): Record<string, string> {
    return {
      micro_tool_sources_dir: ensureToolSourcesRoot(this.store.dataDir),
      micro_tool_packages_dir: join(this.store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME),
      micro_tool_data_dir: join(this.store.dataDir, MICRO_TOOL_DATA_DIR_NAME),
    };
  }

  private syncPartnerSkills(partner: AgentProfile) {
    const effective = resolveEffectiveAgentSkills(this.store.skills.list(), partner);
    const runtimeSkillsDir = resolveAgentRuntimeSkillsDir(this.store.dataDir, partner.id);
    return syncAgentRuntimeSkills(runtimeSkillsDir, effective, {
      templateVars: this.skillTemplateVars(),
      readOnly: true,
    });
  }

  private async executeTool(grant: McpRunGrant, name: string, args: Record<string, unknown>): Promise<unknown> {
    const ctx = this.createToolContext();
    for (const handler of MCP_TOOL_HANDLERS) {
      const result = await handler(ctx, grant, name, args);
      if (result !== UNHANDLED_MCP_TOOL) return result;
    }
    throw new Error(`未知 MCP 工具：${name}`);
  }
}
