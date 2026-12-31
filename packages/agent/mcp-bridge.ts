import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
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
  McpStructuredToolError,
  McpToolDenial,
  UNHANDLED_MCP_TOOL,
  isGrantReadonly,
  resolveBridgeScript,
  type McpBridgeCallbacks,
  type McpRunGrant,
  type McpToolContext,
  type McpToolDescriptor,
  type McpToolsetId,
} from "./mcp/types.ts";
import { buildMcpCatalogForGrant, type ResolvedMcpCatalog } from "./mcp/tool-catalog.ts";
import {
  formatToolTypeScriptSignature,
  isReadOnlyToolInvocation,
  isToolReadOnlyDescriptor,
  MCP_TOOLSET_METADATA,
  normalizeCanonicalToolInvocation,
  resolveCanonicalToolName,
  validateGatewayToolInput,
} from "./mcp/toolset-registry.ts";
import { agentForCapabilityRefresh, handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { handleWorkspaceMcpTool } from "./mcp/handlers-workspace.ts";
import { handleToolsAndSkillsMcpTool } from "./mcp/handlers-tools-skills.ts";
import { handleConnectorsMcpTool } from "./mcp/handlers-connectors.ts";
import { handleBrowserMcpTool } from "./mcp/handlers-browser.ts";
import { handleSpacePeerMcpTool } from "./mcp/handlers-space-peer.ts";
import {
  canUseMediaJob,
  handleMediaMcpTool,
  isMediaJobSessionExpired,
  MEDIA_TOOL_NAMES,
  mediaGetJobTool,
} from "./mcp/handlers-media.ts";
import { scopeLegacyWorkspaceTool } from "./plugins/legacy-workspace-scope.ts";
import { browserToolAccess } from "./mcp/browser-policy.ts";
import { EXTERNAL_MCP_PROXY_DESCRIPTORS, PiHostTools } from "./pi-host-tools.ts";
import { ALL_CODE_TOOL_NAMES } from "./pi-code-tools.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";

export type { McpBridgeCallbacks, McpRunGrant, McpHotContextHints, McpToolsetId } from "./mcp/types.ts";

const MCP_TOOL_HANDLERS = [
  handleTeamMcpTool,
  handleWorkspaceMcpTool,
  handleToolsAndSkillsMcpTool,
  handleConnectorsMcpTool,
  handleBrowserMcpTool,
  handleMediaMcpTool,
  handleSpacePeerMcpTool,
] as const;

export const MAX_MCP_TEXT_CHARS = 16_384;
export const MAX_A2UI_MCP_TEXT_CHARS = 65_536;

const UNCLAMPED_MCP_TOOLS = new Set<string>([
  "browser_screenshot",
  "view_image",
  "keyline_render_tool",
  ...MEDIA_TOOL_NAMES,
]);

const STRUCTURED_RECEIPT_MCP_TOOLS = new Set<string>([
  "create_document",
  "edit_document",
  "organize_files",
  "analyze_data",
  "matter_create",
  "secretary_create_matter",
]);

const PRESERVED_RECEIPT_KEYS = new Set<string>([
  "ok",
  "savedAndChecked",
  "artifact",
  "artifacts",
  "matterId",
  "ownerAgentId",
  "ownerName",
  "matterPhase",
  "reused",
  "taskLink",
  "verification",
  "status",
  "error",
  "message",
  "tabId",
  "url",
  "title",
  "toolId",
  "slug",
  "rowCount",
  "totalRows",
  "columns",
  "filePath",
]);

const MCP_SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const MCP_SPILL_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const lastMcpSpillPruneAt = new Map<string, number>();

function redactMcpOutput(text: string, redactToken?: string): string {
  return (redactToken ? text.replaceAll(redactToken, "[redacted]") : text)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}/g, "[redacted]")
    .replace(/("(?:access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|authorization|cookie)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[redacted]"');
}

function pruneStaleMcpSpills(dir: string): void {
  const now = Date.now();
  const last = lastMcpSpillPruneAt.get(dir) ?? 0;
  if (now - last < MCP_SPILL_PRUNE_INTERVAL_MS) return;
  lastMcpSpillPruneAt.set(dir, now);
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      const full = join(dir, entry);
      try {
        const st = statSync(full);
        if (st.isFile() && now - st.mtimeMs > MCP_SPILL_TTL_MS) {
          unlinkSync(full);
        }
      } catch {
        // Ignore per-file stat/unlink failures
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

function isStructuredReceiptTool(toolName: string): boolean {
  return STRUCTURED_RECEIPT_MCP_TOOLS.has(toolName) || toolName.startsWith("browser_");
}

function clampStructuredReceiptObject(
  parsed: Record<string, unknown>,
  maxChars: number,
  totalChars: number,
  spillPath?: string,
): string | undefined {
  const spillNotice = spillPath
    ? `[Output truncated: ${totalChars} chars total. Full output saved to ${spillPath}; read slices if needed.]`
    : `[Output truncated: ${totalChars} chars total. Narrow your query or read slices if needed.]`;

  const buildEnvelope = (fieldBudget: number, dropExtraLargeFields: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (PRESERVED_RECEIPT_KEYS.has(k)) {
        const serializedVal = JSON.stringify(v) ?? "";
        if (serializedVal.length <= Math.max(2_048, fieldBudget) || k === "artifact" || k === "verification") {
          out[k] = v;
          continue;
        }
      }
      if (typeof v === "string") {
        if (v.length <= fieldBudget) {
          out[k] = v;
        } else if (!dropExtraLargeFields) {
          const head = Math.floor(fieldBudget * 0.72);
          const tail = Math.max(0, fieldBudget - head - 32);
          out[k] = `${safeSliceHead(v, head)}\n... [omitted ${v.length - head - tail} chars] ...\n${safeSliceTail(v, tail)}`;
        }
      } else if (Array.isArray(v)) {
        const serializedVal = JSON.stringify(v) ?? "";
        if (serializedVal.length <= fieldBudget) {
          out[k] = v;
        } else if (!dropExtraLargeFields) {
          const previewItems: unknown[] = [];
          let used = 2;
          for (const item of v) {
            const itemStr = JSON.stringify(item) ?? "";
            if (previewItems.length > 0 && used + itemStr.length + 1 > fieldBudget) break;
            if (itemStr.length <= fieldBudget) {
              previewItems.push(item);
              used += itemStr.length + 1;
            } else {
              break;
            }
          }
          out[k] = previewItems;
          out[`${k}Truncated`] = { shown: previewItems.length, total: v.length };
        }
      } else if (v && typeof v === "object") {
        const serializedVal = JSON.stringify(v) ?? "";
        if (serializedVal.length <= fieldBudget) {
          out[k] = v;
        } else if (!dropExtraLargeFields) {
          out[k] = `[object omitted: ${serializedVal.length} chars]`;
        }
      } else {
        out[k] = v;
      }
    }
    out._truncated = true;
    out._totalChars = totalChars;
    out._spillNotice = spillNotice;
    if (spillPath) out._spillPath = spillPath;
    return out;
  };

  for (const [fieldBudget, dropLarge] of [[4_096, false], [1_500, false], [400, false], [256, true]] as const) {
    const serialized = JSON.stringify(buildEnvelope(fieldBudget, dropLarge));
    if (serialized.length <= maxChars) return serialized;
  }
  return undefined;
}

function safeSliceHead(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function safeSliceTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

function shouldSkipMcpClamping(toolName: string, payload: unknown, safeLength: number): boolean {
  if (UNCLAMPED_MCP_TOOLS.has(toolName)) return true;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const rec = payload as Record<string, unknown>;
  if (typeof rec.base64 === "string") return true;
  if (
    typeof rec.data === "string"
    && typeof rec.mimeType === "string"
    && rec.mimeType.trim().toLowerCase().startsWith("image/")
  ) {
    return true;
  }
  if (rec.a2ui !== undefined || rec.surfaceId !== undefined || rec.embedSnippet !== undefined) {
    return safeLength <= MAX_A2UI_MCP_TEXT_CHARS;
  }
  if (
    Array.isArray(rec.content)
    && rec.content.some((block) => Boolean(block && typeof block === "object" && (block as { type?: unknown }).type !== "text"))
  ) {
    return true;
  }
  return false;
}

function spillMcpOutputToDisk(
  toolName: string,
  serialized: string,
  taskDir?: string,
  dataDir?: string,
): string | undefined {
  const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "tool";
  const hash = createHash("sha256").update(serialized).digest("hex").slice(0, 12);
  const fileName = `${safeTool}-${hash}.json`;
  const candidateDirs: string[] = [];
  if (typeof taskDir === "string" && taskDir.trim() && existsSync(taskDir)) {
    candidateDirs.push(join(taskDir, "mcp-outputs"));
  }
  if (typeof dataDir === "string" && dataDir.trim() && existsSync(dataDir)) {
    const privateDir = join(dataDir, "mcp-outputs");
    if (!candidateDirs.includes(privateDir)) candidateDirs.push(privateDir);
  }
  if (candidateDirs.length === 0) {
    candidateDirs.push(join(tmpdir(), "keyline-mcp-outputs"));
  }

  for (const dir of candidateDirs) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      pruneStaleMcpSpills(dir);
      const filePath = join(dir, fileName);
      writeFileSync(filePath, serialized, { encoding: "utf8", mode: 0o600 });
      return filePath;
    } catch {
      // Try fallback spill directory
    }
  }
  return undefined;
}

export function clampMcpToolOutput(
  toolName: string,
  payload: unknown,
  options?: { maxChars?: number; taskDir?: string; dataDir?: string; redactToken?: string },
): { content: Array<{ type: "text"; text: string }> } {
  const maxChars = options?.maxChars ?? MAX_MCP_TEXT_CHARS;
  const raw = JSON.stringify(payload) ?? "null";
  const safe = redactMcpOutput(raw, options?.redactToken);
  if (safe.length <= maxChars || shouldSkipMcpClamping(toolName, payload, safe.length)) {
    return { content: [{ type: "text", text: safe }] };
  }
  const spillPath = spillMcpOutputToDisk(toolName, safe, options?.taskDir, options?.dataDir);
  if (isStructuredReceiptTool(toolName) && payload && typeof payload === "object" && !Array.isArray(payload)) {
    try {
      const redactedObj = JSON.parse(safe) as Record<string, unknown>;
      const structured = clampStructuredReceiptObject(redactedObj, maxChars, safe.length, spillPath);
      if (structured) {
        return { content: [{ type: "text", text: structured }] };
      }
    } catch {
      // Fall through to generic head/tail clamping
    }
  }
  const notice = spillPath
    ? `\n\n[Output truncated: ${safe.length} chars total. Full output saved to ${spillPath}; read slices if needed.]`
    : `\n\n[Output truncated: ${safe.length} chars total. Narrow your query or read slices if needed.]`;
  const divider = "\n... [middle output omitted] ...\n";
  const budget = Math.max(256, maxChars - notice.length);
  if (budget > divider.length + 512) {
    const usable = budget - divider.length;
    const headChars = Math.floor(usable * 0.72);
    const tailChars = Math.max(0, usable - headChars);
    const head = safeSliceHead(safe, headChars);
    const tail = safeSliceTail(safe, tailChars);
    return { content: [{ type: "text", text: `${head}${divider}${tail}${notice}` }] };
  }
  return { content: [{ type: "text", text: `${safeSliceHead(safe, budget)}${notice}` }] };
}

class McpMethodNotFoundError extends Error {
  readonly rpcCode = -32601;
}

interface RunPluginTool {
  pluginSlug: string;
  pluginName: string;
  descriptor: McpToolDescriptor;
  capability: boolean;
  legacyInstallKey?: string;
  legacyAgentRevision?: number;
  riskLevel: "read" | "write";
}

export class LocalMcpBridge {
  private readonly store: AgentStore;
  private readonly callbacks: McpBridgeCallbacks;
  // Only the response to a real client request marks discovery complete.
  // In-process catalog inspection (Pi, prompts, settings) does not count.
  private readonly catalogs = new WeakMap<McpRunGrant, () => void>();
  private readonly grants = new Map<string, McpRunGrant>();
  // Tracks grants that were legitimately authorized for keyline_get_media_job so a later
  // session logout still returns structured auth_required on tools/call instead of a raw error.
  private readonly mediaJobAuthorizedGrants = new WeakSet<McpRunGrant>();
  // Connections and credentials stay in the host, scoped to one live grant.
  private readonly piHosts = new Map<McpRunGrant, PiHostTools>();
  private readonly approvedLegacyReads = new WeakMap<McpRunGrant, Map<string, Promise<"approved" | "rejected">>>();
  private readonly activeRpcControllers = new Map<string, AbortController>();
  private server?: Server;
  private port?: number;
  private starting?: Promise<string>;
  private externalProxyUrl: string | null = null;

  constructor(store: AgentStore, callbacks: McpBridgeCallbacks) {
    this.store = store;
    this.callbacks = callbacks;
  }

  /**
   * Configures a persistent external HTTP proxy URL (hosted by `RuntimeBrokerServer`).
   * Issued tokens will hand this stable proxy URL to external CLI/ACP processes so MCP
   * calls survive full `AgentEngine` daemon restarts seamlessly.
   */
  setExternalProxyUrl(url: string | null) {
    this.externalProxyUrl = url && url.trim() ? url.trim() : null;
  }

  getUpstreamUrl(): string | null {
    return this.port ? `http://127.0.0.1:${this.port}/mcp` : null;
  }

  private createToolContext(isDisconnected?: () => boolean, requestSignal?: AbortSignal): McpToolContext {
    return {
      store: this.store,
      callbacks: this.callbacks,
      assertActiveGrant: (grant) => {
        if (this.grants.get(grant.token) !== grant || this.callbacks.getRunAbortSignal?.(grant.runId)?.aborted) {
          throw new Error("本次运行已停止或 MCP 授权已撤销。");
        }
        if (isDisconnected?.()) throw new Error("浏览器操作请求已断开，审批已失效。");
      },
      skillTemplateVars: () => this.skillTemplateVars(),
      syncPartnerSkills: (partner) => this.syncPartnerSkills(partner),
      refreshRunGrantAgent: (runId, agent) => this.refreshRunGrantAgent(runId, agent),
      unlockRunGrantToolsets: (runId, toolsets) => this.unlockRunGrantToolsets(runId, toolsets),
      ...(requestSignal ? { requestSignal } : {}),
    };
  }

  async ensureStarted(): Promise<string> {
    if (this.port) return `http://127.0.0.1:${this.port}/mcp`;
    if (this.starting) return this.starting;
    this.starting = new Promise<string>((resolveUrl, reject) => {
      const server = createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      // Disable Node 22's default 300s requestTimeout so long-running MCP tools
      // (e.g. run_engine_subagent up to 900s) never drop mid-flight.
      server.requestTimeout = 0;
      server.headersTimeout = 0;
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
    const upstreamUrl = await this.ensureStarted();
    const token = randomBytes(24).toString("hex");
    const unlockedToolsets = new Set<McpToolsetId>([
      ...(input.hotContext?.unlockedToolsets ?? []),
      ...(input.unlockedToolsets ?? []),
    ]);
    const grant = { ...input, unlockedToolsets, token };
    this.grants.set(token, grant);
    if (canUseMediaJob(this.createToolContext(), grant)) {
      this.mediaJobAuthorizedGrants.add(grant);
    }
    let ready = false;
    const pending = new Set<() => void>();
    this.catalogs.set(grant, () => {
      ready = true;
      for (const notify of pending) notify();
      pending.clear();
    });
    const bridgeScript = resolveBridgeScript();
    return {
      waitForCatalog: (signal: AbortSignal, timeout = 10_000) => {
        if (ready) return Promise.resolve(this.grants.get(token) === grant && !signal.aborted);
        if (signal.aborted || this.grants.get(token) !== grant) return Promise.resolve(false);
        return new Promise<boolean>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            pending.delete(finish);
            resolve(ready && !signal.aborted && this.grants.get(token) === grant);
          };
          const timer = setTimeout(finish, timeout);
          signal.addEventListener("abort", finish, {once:true});
          pending.add(finish);
        });
      },
      url: this.externalProxyUrl ?? upstreamUrl,
      token,
      stdioBridgeCommand: process.execPath,
      stdioBridgeArgs: [bridgeScript],
    };
  }

  /** Restores a previously issued run grant token after a broker-backed engine restart. */
  async restoreRunGrant(grant: McpRunGrant): Promise<string> {
    const upstreamUrl = await this.ensureStarted();
    this.revokeToken(grant.token);
    const restoredGrant: McpRunGrant = {
      ...grant,
      unlockedToolsets: new Set<McpToolsetId>(grant.unlockedToolsets ?? []),
    };
    this.grants.set(grant.token, restoredGrant);
    const ctx = this.createToolContext();
    if (canUseMediaJob(ctx, restoredGrant) || isMediaJobSessionExpired(ctx, restoredGrant)) {
      this.mediaJobAuthorizedGrants.add(restoredGrant);
    }
    return upstreamUrl;
  }

  isCurrentRunGrant(grant: McpRunGrant): boolean {
    return this.grants.get(grant.token) === grant && !this.callbacks.getRunAbortSignal?.(grant.runId)?.aborted;
  }

  revokeToken(token: string) {
    const grant = this.grants.get(token);
    if (!grant) return;
    this.piHosts.get(grant)?.close();
    this.piHosts.delete(grant);
    this.grants.delete(token);
    this.callbacks.browser?.cancelRun?.(grant.runId);
  }

  revokeRun(runId: string) {
    for (const [token, grant] of this.grants) {
      if (grant.runId === runId) {
        this.piHosts.get(grant)?.close();
        this.piHosts.delete(grant);
        this.grants.delete(token);
      }
    }
    this.callbacks.browser?.cancelRun?.(runId);
  }

  refreshRunGrantAgent(runId: string, agent: AgentProfile) {
    for (const grant of this.grants.values()) {
      if (grant.runId === runId) {
        // Invalidate both cached decisions and pending approvals when permissions change.
        if (agent.mcpPolicy?.extensions !== grant.agent.mcpPolicy?.extensions ||
            JSON.stringify(agent.extensionIds) !== JSON.stringify(grant.agent.extensionIds)) {
          this.approvedLegacyReads.delete(grant);
        }
        if (agent.executionSafetyMode !== grant.agent.executionSafetyMode
            || JSON.stringify(agent.mcpPolicy) !== JSON.stringify(grant.agent.mcpPolicy)) {
          this.piHosts.get(grant)?.close();
          this.piHosts.delete(grant);
        }
        grant.agent = agentForCapabilityRefresh(grant.agent, agent);
      }
    }
  }

  /** Carry only prior native toolset selections across a session restart.
   * Actual permissions and plugin descriptors are resolved from the new grant. */
  snapshotUnlockedToolsets(token: string): Set<McpToolsetId> {
    return new Set(this.grants.get(token)?.unlockedToolsets);
  }

  unlockRunGrantToolsets(runId: string, toolsets: readonly McpToolsetId[]) {
    if (toolsets.length === 0) return;
    for (const grant of this.grants.values()) {
      if (grant.runId === runId) {
        grant.unlockedToolsets ??= new Set<McpToolsetId>();
        for (const ts of toolsets) {
          grant.unlockedToolsets.add(ts);
        }
      }
    }
  }

  async close() {
    const runs = new Set([...this.grants.values()].map(grant => grant.runId));
    for (const host of this.piHosts.values()) host.close();
    this.piHosts.clear();
    this.grants.clear();
    for (const runId of runs) this.callbacks.browser?.cancelRun?.(runId);
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    this.starting = undefined;
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    if (req.url && req.url !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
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

    // Receiving the body can outlive the grant, including a broker restart
    // that restores the same token with a different grant object.
    if (this.grants.get(grant.token) !== grant) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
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
    if (method === "notifications/cancelled") {
      const targetId = params && typeof params === "object" ? (params as Record<string, unknown>).requestId : undefined;
      if (targetId !== undefined && targetId !== null) {
        const key = `${grant.token}:${String(targetId)}`;
        const activeController = this.activeRpcControllers.get(key);
        if (activeController && !activeController.signal.aborted) {
          activeController.abort();
        }
      }
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === "notifications/initialized" || id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    const reqAbort = new AbortController();
    const rpcKey = id !== null ? `${grant.token}:${String(id)}` : null;
    if (rpcKey) this.activeRpcControllers.set(rpcKey, reqAbort);
    const onResponseClose = () => {
      if (!res.writableEnded && !reqAbort.signal.aborted) {
        reqAbort.abort();
      }
    };
    res.once("close", onResponseClose);

    try {
      // The incoming request stream closes normally once its body has been read.
      // A destroyed response before end means this individual caller has gone.
      const result = await this.handleRpc(
        grant,
        String(method ?? ""),
        params,
        () => (res.destroyed && !res.writableEnded) || reqAbort.signal.aborted,
        reqAbort.signal,
      );
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "tools/list") res.once("finish", () => this.catalogs.get(grant)?.());
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      if (res.destroyed) return;
      const code = error && typeof error === "object" && "rpcCode" in error && typeof (error as { rpcCode?: unknown }).rpcCode === "number"
        ? (error as { rpcCode: number }).rpcCode
        : -32000;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code, message: errorMessage(error) },
      }));
    } finally {
      res.off("close", onResponseClose);
      if (rpcKey && this.activeRpcControllers.get(rpcKey) === reqAbort) {
        this.activeRpcControllers.delete(rpcKey);
      }
    }
  }

  private catalogForGrant(grant: McpRunGrant): ResolvedMcpCatalog {
    const catalog = buildMcpCatalogForGrant(grant, this.createToolContext());
    if (catalog.authorizedTools.has("keyline_get_media_job")) {
      this.mediaJobAuthorizedGrants.add(grant);
    }
    return catalog;
  }

  private canFallbackExpiredMediaJob(grant: McpRunGrant, args?: Record<string, unknown>): boolean {
    if (!this.mediaJobAuthorizedGrants.has(grant)) return false;
    if (!this.withinToolLimits(grant, "keyline_get_media_job", args)) return false;
    return isMediaJobSessionExpired(this.createToolContext(), grant);
  }

  /** A compact relay is safe only if this run can retrieve every page of the original. */
  handoffReadTool(token: string) {
    const grant = this.grants.get(token);
    if (!grant?.taskId || !grant.rootTaskId || !grant.agent.mcpPolicy.team
      || grant.nativeToolAllowlist || this.callbacks.allowsNativeTool) return undefined;
    const catalog = this.catalogForGrant(grant);
    if (!catalog.authorizedTools.has("team_read_mail")) return undefined;
    if (catalog.exposedTools.some(t => t.name === "team_read_mail")) return "team_read_mail";
    if (catalog.exposedTools.some(t => t.name === "keyline_toolset_read")) return "keyline_toolset_read";
    return undefined;
  }

  private pluginToolsForGrant(
    grant: McpRunGrant,
    builtInNames: ReadonlySet<string>,
  ): RunPluginTool[] {
    if ((grant.externalTrustScope ?? "owner") !== "owner") return [];
    const listed = this.callbacks.listPluginAgentTools?.({
      agentId:grant.agentId, channelId:grant.channelId, taskId:grant.taskId,
    }) ?? [];
    if (listed.length === 0) return [];
    const readonlyMode = isGrantReadonly(grant);
    const seen = new Set<string>(builtInNames);
    const counts = new Map<string,number>();
    for (const item of listed) {
      const name = item.tool.name?.trim();
      if (name) counts.set(name,(counts.get(name) ?? 0)+1);
    }
    const out: RunPluginTool[] = [];
    const persisted = listed.some(item => !item.capability) ? this.store.workspace.findAgent(grant.agentId) : undefined;
    const allowsLegacy = (agent: AgentProfile, slug: string) => !agent.archived &&
      agent.mcpPolicy?.extensions !== false && (!Array.isArray(agent.extensionIds) ||
        agent.extensionIds.includes("*") || agent.extensionIds.includes(slug));
    for (const item of listed) {
      const toolName = item.tool.name?.trim();
      if (!toolName || MEDIA_TOOL_NAMES.has(toolName) || seen.has(toolName) || counts.get(toolName) !== 1) continue;
      // A read-only catalog must not free up a hidden browser tool name
      // for a plugin to serve as a different operation.
      if (this.callbacks.browser && browserToolAccess(toolName)) continue;
      const riskLevel = item.tool.riskLevel === "read" ? "read" : "write";
      const capability = item.capability === true && (item.tool.riskLevel === "read" || item.tool.riskLevel === "write");
      if (!capability) {
        if (!persisted || !allowsLegacy(grant.agent, item.pluginSlug) || !allowsLegacy(persisted, item.pluginSlug)) continue;
      }
      if (readonlyMode && (riskLevel === "write" || (!capability && !item.legacyInstallKey))) continue;
      seen.add(toolName);
      out.push({
        pluginSlug: item.pluginSlug,
        pluginName: item.pluginName,
        capability,
        legacyInstallKey: item.legacyInstallKey,
        legacyAgentRevision: capability ? undefined : persisted?.updatedAt,
        riskLevel,
        descriptor: {
          name: toolName,
          description: `[插件：${item.pluginName}] ${item.tool.description}`,
          inputSchema: (item.tool.inputSchema && typeof item.tool.inputSchema === "object"
            ? item.tool.inputSchema
            : { type: "object", properties: {} }),
        },
      });
    }
    return out;
  }

  /** Resolve exactly the action the bridge would dispatch in this live run.
   * No prefix rule, no fallback to legacy tools with inferred risk. */
  resolvePluginToolRisk(runId: string, name: string): "read" | "write" | undefined {
    const grant = [...this.grants.values()].find(entry => entry.runId === runId);
    if (!grant || (grant.externalTrustScope ?? "owner") !== "owner") return undefined;
    const builtins = this.catalogForGrant(grant).authorizedTools;
    if (builtins.has(resolveCanonicalToolName(name))) return undefined;
    return this.pluginToolsForGrant(grant, new Set(builtins.keys()))
      .find(item => (item.capability || item.legacyInstallKey) && item.descriptor.name === name)?.riskLevel;
  }

  private legacyWorkspace(grant: McpRunGrant) {
    const taskId = grant.rootTaskId ?? grant.taskId;
    const projectId = taskId ? this.store.background.findTask(taskId)?.projectId : undefined;
    const projectRoot = projectId ? this.store.workspace.getProject(projectId)?.defaultCwd : undefined;
    return { cwd: grant.cwd ?? "", projectId, projectRoot, taskId: grant.taskId, rootTaskId: grant.rootTaskId };
  }

  private async approveLegacyTool(
    grant: McpRunGrant, tool: RunPluginTool, args: Record<string, unknown>,
  ) {
    const ctx = this.createToolContext();
    ctx.assertActiveGrant(grant);
    const name = tool.descriptor.name;
    const workspace = this.legacyWorkspace(grant);
    const prepare = () => scopeLegacyWorkspaceTool(tool.pluginSlug, name, args, workspace);
    const prepared = prepare();
    const read = tool.riskLevel === "read";
    // An unsigned legacy plugin may declare anything. All adapters (including
    // Codex direct MCP) ask the owner here, before entering the plugin process.
    // Only identical reads of a verified installation share an approval.
    const key = createHash("sha256").update(JSON.stringify([
      tool.legacyInstallKey, tool.legacyAgentRevision, tool.pluginSlug, name, workspace, prepared.args,
    ])).digest("hex");
    let cache = this.approvedLegacyReads.get(grant);
    if (!cache) {
      cache = new Map();
      this.approvedLegacyReads.set(grant, cache);
    }
    const reusable = read && !!tool.legacyInstallKey;
    const decision = (reusable && cache.get(key)) || this.callbacks.requestApproval({
      channelId: grant.channelId, taskId: grant.taskId, agentId: grant.agentId, runId: grant.runId,
      actionKind: read ? "capability_grant" : "extension_write",
      title: `允许插件「${tool.pluginName}」调用 ${name}？`,
      summary: reusable
        ? "旧版插件声明此操作为读取。仅在信任该插件时批准，本轮内相同参数的读取将复用授权。"
        : "旧版插件请求执行操作，本次批准仅适用于当前调用。",
      detail: { pluginSlug: tool.pluginSlug, toolName: name, toolInput: prepared.args, ...workspace },
    });
    if (reusable) cache.set(key, decision);
    try {
      if (await decision !== "approved") throw new McpToolDenial("user_denied", "用户已取消插件操作。");
      ctx.assertActiveGrant(grant);
      const live = this.pluginToolsForGrant(grant, new Set(this.catalogForGrant(grant).authorizedTools.keys()))
        .find(item => item.descriptor.name === name);
      if (!live || live.capability || live.pluginSlug !== tool.pluginSlug || live.riskLevel !== tool.riskLevel
          || this.approvedLegacyReads.get(grant) !== cache
          || JSON.stringify(prepare().args) !== JSON.stringify(prepared.args)
          || live.legacyAgentRevision !== tool.legacyAgentRevision || live.legacyInstallKey !== tool.legacyInstallKey
          || JSON.stringify(this.legacyWorkspace(grant)) !== JSON.stringify(workspace)) {
        throw new Error("插件或工作区已变化，请重新确认。");
      }
      return { workspace, ...prepared };
    } catch (error) {
      cache.delete(key);
      throw error;
    }
  }

  private withinToolLimits(grant: McpRunGrant, name: string, args?: Record<string, unknown>) {
    return (grant.nativeToolAllowlist?.includes(name) ?? true) &&
      (this.callbacks.allowsNativeTool?.(grant, name, args) ?? true);
  }

  private toolsForGrant(grant: McpRunGrant): McpToolDescriptor[] {
    const catalog = this.catalogForGrant(grant);
    const lazyProxyTools = grant.lazyExternalMcpProxy
      && !grant.piHostMode
      && !grant.externalLink
      && !grant.externalInboundMessageId
      && (grant.externalTrustScope ?? "owner") === "owner"
      ? EXTERNAL_MCP_PROXY_DESCRIPTORS
      : [];
    if (grant.nativeToolAllowlist || this.callbacks.allowsNativeTool) {
      const base = catalog.exposedTools.filter(t =>
        catalog.authorizedTools.has(t.name) && this.withinToolLimits(grant, t.name),
      );
      const extraLazy = lazyProxyTools.filter(t => this.withinToolLimits(grant, t.name));
      return extraLazy.length > 0 ? [...base, ...extraLazy] : base;
    }
    // Cold greetings defer host plugin schemas too, but keep lazy external MCP proxy descriptors
    // available when explicitly enabled so external CLIs can still discover bound MCP servers.
    if (catalog.onDemandToolsets.has("chat_tools")) {
      return lazyProxyTools.length > 0 ? [...catalog.exposedTools, ...lazyProxyTools] : catalog.exposedTools;
    }
    const builtInNames = new Set<string>(catalog.authorizedTools.keys());
    const pluginTools = this.pluginToolsForGrant(grant, builtInNames);
    if (pluginTools.length === 0 && lazyProxyTools.length === 0) return catalog.exposedTools;
    return [...catalog.exposedTools, ...lazyProxyTools, ...pluginTools.map((p) => p.descriptor)];
  }

  private handleToolsetHelp(
    grant: McpRunGrant,
    catalog: ResolvedMcpCatalog,
    args: Record<string, unknown>,
  ) {
    const rawToolset = String(args.toolset ?? "").trim() as McpToolsetId;
    const toolsInSet = catalog.toolsets.get(rawToolset);
    if (!toolsInSet || toolsInSet.length === 0) {
      const meta = MCP_TOOLSET_METADATA[rawToolset];
      const available = [...catalog.toolsets.keys()];
      if (meta?.capabilityHint) {
        throw new Error(
          `当前伙伴无权访问工具包「${rawToolset}」（需要宿主权限 \`${meta.capabilityHint}\`，请先调用 boss_request_capability 申请开通）。当前可用工具包：${available.join(", ") || "无"}。`,
        );
      }
      throw new Error(
        `未找到或当前无权使用工具包「${rawToolset || "(空)"}」。当前可用工具包：${available.join(", ") || "无"}。`,
      );
    }

    grant.unlockedToolsets ??= new Set<McpToolsetId>();
    grant.unlockedToolsets.add(rawToolset);
    this.callbacks.onToolsetUnlocked?.({
      runId: grant.runId,
      channelId: grant.channelId,
      agentId: grant.agentId,
      toolset: rawToolset,
    });

    const filterToolRaw = typeof args.tool === "string" && args.tool.trim() ? args.tool.trim() : "";
    const filterCanonical = filterToolRaw ? resolveCanonicalToolName(filterToolRaw) : "";
    const matched = filterCanonical
      ? toolsInSet.filter((t) => t.name === filterCanonical)
      : toolsInSet;
    if (filterCanonical && matched.length === 0) {
      throw new Error(
        `工具包「${rawToolset}」中不存在工具「${filterToolRaw}」。可用工具：${toolsInSet.map((t) => t.name).join(", ")}。`,
      );
    }

    const meta = MCP_TOOLSET_METADATA[rawToolset];
    const readonlyMode = isGrantReadonly(grant);
    return {
      toolset: rawToolset,
      summary: meta.summary,
      ...(meta.skillHint ? { skillHint: meta.skillHint, skillReadHint: `如需完整操作规范，可先调用 skill_read({ id: "${meta.skillHint}" })` } : {}),
      readonlyMode,
      usage: readonlyMode
        ? "当前为只读模式：请通过 keyline_toolset_read({ tool, input }) 调用只读工具。"
        : "只读工具请用 keyline_toolset_read({ tool, input })，写/执行工具请用 keyline_toolset_exec({ tool, input })（无需重启会话）。",
      tools: matched.map((tool) => ({
        name: tool.name,
        mode: isToolReadOnlyDescriptor(tool) ? "read" : "exec",
        signature: formatToolTypeScriptSignature(tool),
        description: tool.description,
      })),
    };
  }

  private async handleToolsetDispatch(
    grant: McpRunGrant,
    catalog: ResolvedMcpCatalog,
    mode: "read" | "exec",
    args: Record<string, unknown>,
    isDisconnected?: () => boolean,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    const rawToolName = String(args.tool ?? "").trim();
    if (!rawToolName) {
      throw new Error(`请提供要调用的 tool 名称（可先调用 keyline_toolset_help 查看可用工具签名）。`);
    }
    if (
      rawToolName === "keyline_toolset_help"
      || rawToolName === "keyline_toolset_read"
      || rawToolName === "keyline_toolset_exec"
    ) {
      throw new Error(`不允许嵌套调用网关元工具：${rawToolName}。`);
    }
    const canonicalName = resolveCanonicalToolName(rawToolName);
    let descriptor = catalog.authorizedTools.get(canonicalName);
    const usedExpiredMediaJobFallback = !descriptor
      && canonicalName === "keyline_get_media_job"
      && this.canFallbackExpiredMediaJob(grant);
    if (usedExpiredMediaJobFallback) {
      descriptor = mediaGetJobTool;
    }
    if (!descriptor) {
      throw new McpToolDenial("policy_denied", `当前伙伴无权调用 MCP 工具：${rawToolName}`);
    }

    const rawInput = args.input === undefined
      ? {}
      : (args.input && typeof args.input === "object" && !Array.isArray(args.input)
        ? (args.input as Record<string, unknown>)
        : undefined);
    if (!rawInput) {
      throw new Error(`工具 ${rawToolName} 的 input 必须是一个 JSON 对象。`);
    }
    if (usedExpiredMediaJobFallback && !this.canFallbackExpiredMediaJob(grant, rawInput)) {
      throw new McpToolDenial("policy_denied", `当前伙伴无权调用 MCP 工具：${rawToolName}`);
    }

    if (rawToolName === canonicalName) {
      const validationError = validateGatewayToolInput(descriptor, rawInput);
      if (validationError) {
        throw new Error(validationError);
      }
    }

    const { handlerToolName, handlerArgs } = normalizeCanonicalToolInvocation(grant, rawToolName, rawInput);
    if (mode === "read" && !isReadOnlyToolInvocation(rawToolName, rawInput, handlerToolName)) {
      const nextStep = isGrantReadonly(grant)
        ? "当前为只读模式，请调整参数或改用只读工具。"
        : `请改用 keyline_toolset_exec({ tool: "${canonicalName}", input: ... })，或改用只读参数。`;
      throw new McpToolDenial(
        "policy_denied",
        `工具 ${rawToolName} 的当前调用属于写/执行操作，不能通过 keyline_toolset_read 调用。${nextStep}`,
      );
    }
    const effectiveHandlerArgs = mode === "read"
      && handlerToolName === "browser_screenshot"
      && handlerArgs.saveAsArtifact === undefined
      ? { ...handlerArgs, saveAsArtifact: false }
      : handlerArgs;

    return this.executeHandlerTool(grant, handlerToolName, effectiveHandlerArgs, isDisconnected, requestSignal);
  }

  private async handleRpc(
    grant: McpRunGrant,
    method: string,
    params: Record<string, unknown>,
    isDisconnected?: () => boolean,
    requestSignal?: AbortSignal,
  ) {
    switch (method) {
      case "initialize":
        this.callbacks.onToolActivity?.(grant.runId);
        return {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "keyline-local-mcp", version: "0.5.1" },
        };
      case "ping":
        return {};
      case "tools/list":
        this.callbacks.onToolActivity?.(grant.runId);
        return { tools: this.toolsForGrant(grant) };
      case "tools/call": {
        this.callbacks.onToolActivity?.(grant.runId);
        const name = String(params.name ?? "");
        const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? params.arguments : {}) as Record<string, unknown>;
        const catalog = this.catalogForGrant(grant);

        try {
          const canonicalName = resolveCanonicalToolName(name);
          const isLazyExternalProxyTool = Boolean(
            grant.lazyExternalMcpProxy
            && !grant.piHostMode
            && (name === "external_mcp_list" || name === "external_mcp_call"),
          );
          const allowExpiredMediaJobFallback = canonicalName === "keyline_get_media_job"
            && !catalog.authorizedTools.has(canonicalName)
            && this.canFallbackExpiredMediaJob(grant, args);
          if ((grant.nativeToolAllowlist || this.callbacks.allowsNativeTool) &&
              ((!catalog.authorizedTools.has(name) && !allowExpiredMediaJobFallback && !isLazyExternalProxyTool) || !this.withinToolLimits(grant, name, args))) {
            throw new McpToolDenial("policy_denied", "此工作区未授权该工具或参数。");
          }
          const formatResult = (toolName: string, payload: unknown) =>
            clampMcpToolOutput(toolName, payload, { taskDir: grant.taskDir, dataDir: this.store.dataDir, redactToken: grant.token });

          if (name === "keyline_toolset_help") {
            if (!catalog.authorizedTools.has("keyline_toolset_help")) {
              throw new McpToolDenial("policy_denied", `当前伙伴无权调用 MCP 工具：${name}`);
            }
            const payload = this.handleToolsetHelp(grant, catalog, args);
            return formatResult(name, payload);
          }
          if (name === "keyline_toolset_read") {
            if (!catalog.authorizedTools.has("keyline_toolset_read")) {
              throw new McpToolDenial("policy_denied", `当前伙伴无权调用 MCP 工具：${name}`);
            }
            const payload = await this.handleToolsetDispatch(grant, catalog, "read", args, isDisconnected, requestSignal);
            return formatResult(resolveCanonicalToolName(String(args.tool ?? name)), payload);
          }
          if (name === "keyline_toolset_exec") {
            if (isGrantReadonly(grant)) {
              throw new McpToolDenial(
                "policy_denied",
                "当前伙伴或任务处于只读安全模式（readonly），无权通过 keyline_toolset_exec 执行写操作。请改用只读方式或向用户说明限制。",
              );
            }
            if (!catalog.authorizedTools.has("keyline_toolset_exec")) {
              throw new McpToolDenial("policy_denied", `当前伙伴无权调用 MCP 工具：${name}`);
            }
            const payload = await this.handleToolsetDispatch(grant, catalog, "exec", args, isDisconnected, requestSignal);
            return formatResult(resolveCanonicalToolName(String(args.tool ?? name)), payload);
          }

          // Authorize direct canonical OR legacy-alias invocation against the full authorized catalog
          if (!catalog.authorizedTools.has(canonicalName) && !allowExpiredMediaJobFallback && !isLazyExternalProxyTool) {
            const pluginMatch = this.pluginToolsForGrant(grant, new Set<string>(catalog.authorizedTools.keys()))
              .find((p) => p.descriptor.name === name);
            if (pluginMatch && this.callbacks.callPluginAgentTool) {
              const legacy = pluginMatch.capability ? undefined : await this.approveLegacyTool(grant, pluginMatch, args);
              const payload = await this.callbacks.callPluginAgentTool(
                pluginMatch.pluginSlug,
                pluginMatch.descriptor.name,
                legacy?.args ?? args,
                {
                  ...legacy?.workspace,
                  runId: grant.runId,
                  channelId: grant.channelId,
                  agentId: grant.agentId,
                  ...(grant.taskId ? { taskId: grant.taskId } : {}),
                  ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
                },
              );
              return formatResult(name, legacy ? legacy.result(payload) : payload);
            }
            if ((grant.externalTrustScope ?? "owner") === "owner" && (this.callbacks.listPluginAgentTools?.({
              agentId:grant.agentId,channelId:grant.channelId,taskId:grant.taskId,
            }) ?? []).filter(p => p.tool.name?.trim() === name).length > 1) {
              throw new Error("多个插件声明了同名工具，请停用冲突的提供方后重试。");
            }
            throw new McpToolDenial("policy_denied", `当前伙伴无权调用 MCP 工具：${name}`);
          }
          const { handlerToolName, handlerArgs } = normalizeCanonicalToolInvocation(grant, name, args);
          const payload = await this.executeHandlerTool(grant, handlerToolName, handlerArgs, isDisconnected, requestSignal);
          return formatResult(canonicalName, payload);
        } catch (err) {
          if (err instanceof McpStructuredToolError) {
            return {
              isError: true,
              content: [{ type: "text", text: redactMcpOutput(JSON.stringify(err.payload), grant.token) }],
            };
          }
          throw err;
        } finally {
          if (this.grants.get(grant.token) === grant) this.callbacks.onToolActivity?.(grant.runId);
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

  private async executeHandlerTool(
    grant: McpRunGrant,
    name: string,
    args: Record<string, unknown>,
    isDisconnected?: () => boolean,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    // Apply the native readonly classification after resolving aliases and gateway arguments.
    // Adapters may hand off an authenticated Keyline call before this policy decision.
    if (isGrantReadonly(grant) && classifyKeylineNativeMcpPermission(
      `mcp__keyline__${name}`, "readonly", { server: "keyline", toolName: name, arguments: args },
    )?.decision === "reject") {
      throw new McpToolDenial("policy_denied", "当前伙伴或任务处于只读安全模式（readonly），禁止该操作。请改用只读方式。");
    }
    // Browser inputs recheck the grant after approval, immediately before applying
    // clicks, typing or form submissions. Human takeover can outlive its caller.
    const ctx = this.createToolContext(browserToolAccess(name, args) === "input" ? isDisconnected : undefined, requestSignal);
    if (
      (grant.piHostMode && (ALL_CODE_TOOL_NAMES.has(name) || ["shell", "async_command_start", "external_mcp_list", "external_mcp_call", "project_list_files", "project_read_file", "project_write_file"].includes(name)))
      || (grant.lazyExternalMcpProxy && (name === "external_mcp_list" || name === "external_mcp_call"))
    ) {
      ctx.assertActiveGrant(grant);
      let host = this.piHosts.get(grant);
      if (!host) {
        host = new PiHostTools(ctx, grant);
        this.piHosts.set(grant, host);
      }
      return host.handle(name, args);
    }
    for (const handler of MCP_TOOL_HANDLERS) {
      const result = await handler(ctx, grant, name, args);
      if (result !== UNHANDLED_MCP_TOOL) return result;
    }
    throw new Error(`未知 MCP 工具：${name}`);
  }
}
