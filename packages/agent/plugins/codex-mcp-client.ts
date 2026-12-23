import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { extendedEnv } from "../runtime-adapter.ts";
import { spawnRuntime } from "../runtime-command.ts";
import { isRecord } from "./capability-manifest.ts";

type Dict = Record<string, unknown>;
type Options = { command: string; server: string; url: string; signal: AbortSignal };
export type CodexMcpSession = {
  tools: unknown[];
  refresh(signal: AbortSignal): Promise<unknown[]>;
  call(name: string, input: Dict, signal: AbortSignal): Promise<unknown>;
  close(): void;
};

const maxFrameBytes = 4 * 1024 * 1024;
const failure = () => new Error("Codex MCP 连接不可用，请检查本机授权和 Codex 版本。");

export class CodexMcpMissingUrl extends Error {
  constructor() {
    super("当前 Codex MCP 版本未提供完整服务地址，无法核对连接。请更新 Codex 或单独授权 Keyline。");
  }
}

function closeWithError(rpc: { close(): void }, error: unknown): never {
  rpc.close();
  throw error instanceof CodexMcpMissingUrl ? error : failure();
}

// One stdio process per Keyline scope. Only the client owns OAuth state. There
// are no model turns, and the app server cannot enlist Keyline to run requests.
function appServer(command: string) {
  const child = spawnRuntime(command, ["app-server", "--listen", "stdio://"], {
    cwd: homedir(), env: extendedEnv(), stdio: ["pipe", "pipe", "pipe"],
  });
  let closed = false, serial = 0;
  // CapabilityMcp serializes requests per scope. A failed request terminates
  // the entire session so a timed-out write cannot be replayed.
  let pending: { id: number; finish: (value?: Dict) => void } | undefined;
  function close() {
    if (closed) return;
    closed = true;
    pending?.finish();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 1_000).unref();
    }
  }
  child.on("error", close).once("exit", close);
  child.stdin.on("error", close);
  child.stderr.on("error", close).resume();
  child.stdout.on("error", close).once("end", close);

  function send(packet: Dict) {
    if (closed || !child.stdin.writable) throw failure();
    const frame = JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n";
    if (Buffer.byteLength(frame) > maxFrameBytes || child.stdin.writableLength > maxFrameBytes) throw failure();
    child.stdin.write(frame);
  }

  function receive(line: string) {
    const packet: unknown = JSON.parse(line);
    if (!isRecord(packet)) throw failure();
    if (typeof packet.method === "string") {
      if (typeof packet.id === "number" || typeof packet.id === "string") {
        send({ id: packet.id, error: { code: -32601, message: "Method not supported" } });
      }
      return;
    }
    if (!pending || packet.id !== pending.id || packet.error || !isRecord(packet.result)) throw failure();
    pending.finish(packet.result);
  }

  // Enforce the size limit even if a peer never terminates the frame.
  let partial = "", bytes = 0;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    try {
      const lines = chunk.split("\n");
      for (const [index, part] of lines.entries()) {
        if (closed) return;
        bytes += Buffer.byteLength(part);
        if (bytes > maxFrameBytes) throw failure();
        partial += part;
        if (index === lines.length - 1) break;
        if (partial.trim()) receive(partial);
        partial = "";
        bytes = 0;
      }
    } catch { close(); } // Never reflect remote errors or malformed JSON in the UI.
  });

  function request(method: string, params: Dict, signal: AbortSignal) {
    return new Promise<Dict>((resolve, reject) => {
      if (closed || pending || signal.aborted) return reject(failure());
      const id = ++serial;
      pending = { id, finish(value) {
        pending = undefined;
        signal.removeEventListener("abort", close);
        if (value) resolve(value);
        else reject(failure());
      } };
      signal.addEventListener("abort", close, { once: true });
      try { send({ id, method, params }); } catch { close(); }
    });
  }
  return { close, send, request };
}

export async function openCodexMcp({ command, server, url, signal }: Options): Promise<CodexMcpSession> {
  let rpc: ReturnType<typeof appServer>;
  let origin: string;
  try {
    const resource = new URL(url);
    origin = resource.origin;
    if (signal.aborted || !isAbsolute(command) || !/^[a-zA-Z0-9._:-]{1,128}$/.test(server) ||
      resource.protocol !== "https:" || resource.username || resource.password || /[?#\s\\]/.test(url)) throw failure();
    rpc = appServer(command);
  } catch { throw failure(); }
  try {
    const startup = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    await rpc.request("initialize", {
      clientInfo: { name: "keyline", title: "Keyline", version: "0.4.4" },
      capabilities: { experimentalApi: true },
    }, startup);
    rpc.send({ method: "initialized" });
    const { thread } = await rpc.request("thread/start", {
      ephemeral: true, cwd: homedir(), approvalPolicy: "never", sandbox: "read-only",
    }, startup);
    if (!isRecord(thread) || thread.ephemeral !== true || typeof thread.id !== "string" || !thread.id) throw failure();
    const threadId = thread.id;

    let pluginId: string | null | undefined;
    const environmentId = "local";
    let tools = new Map<string, Dict>();
    async function refresh(signal: AbortSignal) {
      try {
        const check = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        for (;;) {
          const page = await rpc.request("mcpServerStatus/list", {
            threadId, serverName: server, detail: "toolsAndAuthOnly",
          }, check);
          if (!Array.isArray(page.data) || page.data.length !== 1 || page.nextCursor != null) throw failure();
          const row: unknown = page.data[0];
          if (!isRecord(row) || row.name !== server || row.authStatus !== "oAuth" ||
            row.environmentId !== environmentId || (row.pluginId != null && typeof row.pluginId !== "string")) throw failure();
          // Some older CLIs only report an origin. It cannot establish the MCP path.
          // A null URL (non-HTTP) or a different URL is never eligible for another client.
          const legacy = !tools.size && row.httpUrl === undefined && row.httpOrigin === origin;
          if (!legacy && row.httpUrl !== url) throw failure();
          if (!tools.size && (row.runtimeStatus === "starting" || row.runtimeStatus === "notStarted")) {
            await delay(250, undefined, { signal: check });
            continue;
          }
          if ((tools.size && pluginId !== row.pluginId) || row.runtimeStatus !== "connected" ||
            row.toolsError != null || !isRecord(row.tools)) throw failure();
          const next = new Map<string, Dict>();
          for (const [name, tool] of Object.entries(row.tools)) {
            if (!name || !isRecord(tool) || tool.name !== name) throw failure();
            next.set(name, tool);
          }
          if (!next.size) throw failure();
          if (legacy) throw new CodexMcpMissingUrl();
          tools = next;
          pluginId = row.pluginId;
          return [...tools.values()];
        }
      } catch (error) { closeWithError(rpc, error); }
    }
    return {
      tools: await refresh(startup),
      refresh,
      async call(name, input, signal) {
        try {
          if (!tools.has(name)) throw failure();
          const result = await rpc.request("mcpServer/tool/call", {
            threadId, server, environmentId, tool: name, arguments: input,
          }, AbortSignal.any([signal, AbortSignal.timeout(1_200_000)]));
          if (!Array.isArray(result.content)) throw failure();
          return result;
        } catch { rpc.close(); throw failure(); }
      },
      close: rpc.close,
    };
  } catch (error) { closeWithError(rpc, error); }
}
