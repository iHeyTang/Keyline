import { isDeepStrictEqual } from "node:util";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { buildEnhancedShellEnv, resolveExecutable } from "./runtime-adapter.ts";
import { spawnRuntime } from "./runtime-command.ts";
import { localProcessEnv } from "./pi-process.ts";
import type { AgentMcpServerConfig } from "./protocol.ts";
import { isRecord } from "./plugins/capability-manifest.ts";
import { responseFrame } from "./plugins/capability-mcp.ts";
import { reconcileTools, type McpDiscoveredTool } from "./plugins/capability-mcp-discovery.ts";

type Dict = Record<string, unknown>;
export type PiMcpBinding = AgentMcpServerConfig & { legacySse: boolean };
const failure = () => new Error("外部 MCP 连接、响应或授权无效。若已提交写入，请先核对结果，不要自动重试。");
const limit = 4 * 1024 * 1024;

// One live transport per (grant, server). Only the host provides its endpoint,
// command, environment and headers. Never offer sampling, roots or elicitation.
export class PiMcpClient {
  private readonly binding: PiMcpBinding;
  private readonly stop = new AbortController();
  private child?: ChildProcessWithoutNullStreams;
  private pending?: { id: number; resolve: (frame: Dict) => void; reject: (error: Error) => void };
  private serial = 0;
  private version = "";
  private session = "";
  private endpoint?: URL;
  private catalog = new Map<string, McpDiscoveredTool>();
  private readonly secrets: string[];
  private readonly signal: AbortSignal;

  constructor(binding: PiMcpBinding, cwd: string, parent: AbortSignal) {
    this.binding = binding;
    this.signal = AbortSignal.any([this.stop.signal, parent]);
    this.signal.throwIfAborted();
    const url = binding.url ? new URL(binding.url) : undefined;
    const configured = [
      ...Object.values(binding.env ?? {}), ...Object.values(binding.headers ?? {}),
      ...Array.from(url?.searchParams.values() ?? []),
      ...(binding.args ?? []).flatMap((arg, i, args) =>
        /(?:token|key|secret|password|auth)/i.test(args[i - 1] ?? "") ? [arg] :
        /(?:token|key|secret|password|auth)=/i.test(arg) ? [arg.slice(arg.indexOf("=") + 1)] : []),
    ];
    this.secrets = configured.flatMap(v => [v, v.replace(/^(?:Bearer|Basic)\s+/i, "")]).filter(Boolean);
    if (binding.transport === "stdio") {
      const executable = binding.command && resolveExecutable(binding.command);
      if (!executable) throw failure();
      const env = localProcessEnv(buildEnhancedShellEnv());
      for (const [key, value] of Object.entries(binding.env ?? {})) {
        if (!/^KEYLINE_/i.test(key)) env[key] = value;
      }
      this.child = spawnRuntime(executable, binding.args ?? [], {
        cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
      });
      this.child.stderr.resume();
      this.child.on("error", this.close).on("exit", this.close);
      this.child.stdin.on("error", this.close);
      void this.readStream(this.child.stdout, false).catch(this.close);
    } else {
      if (!url || url.username || url.password ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
        throw failure();
      }
      this.endpoint = url;
    }
    this.signal.addEventListener("abort", this.close, { once: true });
  }

  matches(binding: PiMcpBinding) {
    return !this.signal.aborted && isDeepStrictEqual(binding, this.binding);
  }

  close = () => {
    if (this.stop.signal.aborted) return;
    this.stop.abort();
    this.pending?.reject(failure());
    this.pending = undefined;
    const child = this.child;
    if (child) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.pid && child.signalCode === null && child.exitCode === null) {
        if (process.platform === "win32") child.kill();
        else {
          try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill(); }
        }
      }
    }
    if (this.session && this.endpoint && !this.binding.legacySse) {
      void fetch(this.endpoint, {
        method: "DELETE", headers: this.headers(), redirect: "error", signal: AbortSignal.timeout(3_000),
      }).then(res => res.body?.cancel()).catch(() => {});
    }
  };

  private headers() {
    const headers = new Headers(this.binding.headers);
    for (const key of ["Host", "Content-Length", "MCP-Protocol-Version", "Mcp-Session-Id"]) headers.delete(key);
    headers.set("Accept", "application/json, text/event-stream");
    headers.set("Content-Type", "application/json");
    if (this.version) headers.set("MCP-Protocol-Version", this.version);
    if (this.session) headers.set("Mcp-Session-Id", this.session);
    return headers;
  }

  private async readStream(stream: AsyncIterable<Uint8Array>, sse: boolean) {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.length > limit) throw failure();
      const parts = buffer.split(sse ? /\r?\n\r?\n/ : /\r?\n/);
      buffer = parts.pop()!;
      for (const part of parts) {
        const data = sse ? part.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5)).join("\n").trim() : part.trim();
        if (!data) continue;
        if (sse && /^event:\s*endpoint\s*$/m.test(part)) {
          if (this.pending?.id !== 0) throw failure();
          const next = new URL(data, this.endpoint);
          if (next.origin !== this.endpoint?.origin || next.username || next.password) throw failure();
          this.endpoint = next;
          this.secrets.push(...Array.from(next.searchParams.values()).filter(Boolean));
          this.pending.resolve({});
          continue;
        }
        const frame = JSON.parse(data);
        if (!isRecord(frame) || frame.jsonrpc !== "2.0") throw failure();
        if (frame.id === undefined && typeof frame.method === "string") continue;
        if (!this.pending || frame.id !== this.pending.id || frame.method) throw failure();
        this.pending.resolve(frame);
      }
    }
    throw failure();
  }

  private receive(id: number) {
    return new Promise<Dict>((resolve, reject) => {
      if (this.pending || this.signal.aborted) return reject(failure());
      this.pending = { id, resolve: frame => { this.pending = undefined; resolve(frame); }, reject };
    });
  }

  private async transport(method: string, params: Dict, notify = false): Promise<Dict> {
    this.signal.throwIfAborted();
    const id = ++this.serial;
    const body = JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id }) });
    if (body.length > limit) throw failure();
    if (this.child) {
      const frame = notify ? {} : this.receive(id);
      this.child.stdin.write(body + "\n");
      return frame;
    }
    const post = async () => {
      const response = await fetch(this.endpoint!, {
        method: "POST", headers: this.headers(), body, signal: this.signal, redirect: "error",
      });
      const session = response.headers.get("Mcp-Session-Id");
      if (!response.ok || (session && (method === "initialize"
        ? !/^[\x21-\x7e]{1,4096}$/.test(session) : session !== this.session))) {
        await response.body?.cancel();
        throw failure();
      }
      if (session) this.session = session;
      if (notify || this.binding.legacySse) {
        await response.body?.cancel();
        return {};
      }
      return responseFrame(response, id);
    };
    return this.binding.legacySse && !notify ? (await Promise.all([this.receive(id), post()]))[0] : post();
  }

  private async rpc(method: string, params: Dict) {
    const frame = await this.transport(method, params);
    if (frame.jsonrpc !== "2.0" || frame.id !== this.serial || frame.error || !isRecord(frame.result)) throw failure();
    const text = JSON.stringify(frame.result);
    for (const secret of this.secrets) {
      const encoded = JSON.stringify(secret);
      if (text.includes(secret.length < 5 ? encoded : encoded.slice(1, -1))) throw failure();
    }
    if (this.session && text.includes(this.session.length < 5 ? JSON.stringify(this.session) : this.session)) throw failure();
    return frame.result;
  }

  private async guarded<T>(timeoutMs: number, operation: () => Promise<T>) {
    const timer = setTimeout(this.close, timeoutMs);
    try {
      return await operation();
    } catch {
      this.close();
      throw failure(); // Server/transport errors can contain credentials.
    } finally {
      clearTimeout(timer);
    }
  }

  list() {
    return this.guarded(30_000, async () => {
      if (!this.version) {
        if (this.binding.legacySse) {
          const headers = this.headers();
          headers.set("Accept", "text/event-stream");
          const res = await fetch(this.endpoint!, { headers, redirect: "error", signal: this.signal });
          if (!res.ok || !res.body) throw failure();
          const ready = this.receive(0);
          void this.readStream(res.body, true).catch(this.close);
          await ready;
        }
        const init = await this.rpc("initialize", {
          protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Keyline", version: "1" },
        });
        if (typeof init.protocolVersion !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(init.protocolVersion)) throw failure();
        this.version = init.protocolVersion;
        await this.transport("notifications/initialized", {}, true);
      }
      const raw = new Map<string, Dict>();
      let cursor: unknown;
      for (let pages = 0; ; pages++) {
        if (pages >= 32) throw failure();
        const page = await this.rpc("tools/list", cursor ? { cursor } : {});
        if (!Array.isArray(page.tools)) throw failure();
        for (const item of page.tools) {
          if (!isRecord(item) || typeof item.name !== "string" || raw.has(item.name) || raw.size >= 2048) throw failure();
          raw.set(item.name, item);
        }
        cursor = page.nextCursor;
        if (!cursor) break;
        if (typeof cursor !== "string") throw failure();
      }
      this.catalog = reconcileTools(raw, this.catalog);
      return this.catalog;
    });
  }

  call(name: string, input: Dict) {
    return this.guarded(60_000, () => this.rpc("tools/call", { name, arguments: input }));
  }
}
