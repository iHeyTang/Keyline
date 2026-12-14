import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { AgentEngine } from "./engine.ts";
import { errorMessage } from "./protocol.ts";
import { AgentStore } from "./store.ts";

const at = process.argv.indexOf("--data-dir");
const directory = at < 0 ? "" : process.argv[at + 1];
if (!directory || !isAbsolute(directory)) throw new Error("Agent requires an absolute private data directory.");

const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity });
const inFlight = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let closed = false;

function write(value: object) {
  if (!closed) process.stdout.write(JSON.stringify(value) + "\n");
}

const agent = new AgentEngine(new AgentStore(directory), (method, args) => new Promise((resolve, reject) => {
  if (closed) {
    reject(new Error("Agent 主进程已经断开。"));
    return;
  }
  const hostCall = randomUUID();
  inFlight.set(hostCall, { resolve, reject });
  write({ hostCall, method, args });
}), (payload) => write({ event: "agent-event", payload }), (event, payload) => write({ event, payload }));

function receive(line: string) {
  let packet: Record<string, unknown>;
  try {
    if (Buffer.byteLength(line) > 48 * 1024 * 1024) throw new Error("Agent frame is too large.");
    packet = JSON.parse(line) as Record<string, unknown>;
    if (!packet || typeof packet !== "object") return;
  } catch {
    stdin.close();
    process.exitCode = 1;
    return;
  }
  if (typeof packet.hostReply === "string") {
    const pending = inFlight.get(packet.hostReply);
    if (!pending) return;
    inFlight.delete(packet.hostReply);
    if (packet.ok === true) pending.resolve(packet.result);
    else pending.reject(new Error(errorMessage(packet.error)));
    return;
  }
  const { id, method } = packet;
  if ((typeof id !== "string" && typeof id !== "number") || typeof method !== "string") return;
  try {
    const args = packet.args && typeof packet.args === "object" ? packet.args as Record<string, unknown> : {};
    const result = agent.handle(method, args);
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void (result as Promise<unknown>).then(
        (resolved) => write({ id, ok: true, result: resolved }),
        (error: unknown) => {
          const safeArgs = packet.args as { connection?: { apiKey?: string } } | undefined;
          write({ id, ok: false, error: errorMessage(error, safeArgs?.connection?.apiKey) });
        },
      );
      return;
    }
    write({ id, ok: true, result });
  } catch (error) {
    const args = packet.args as { connection?: { apiKey?: string } } | undefined;
    write({ id, ok: false, error: errorMessage(error, args?.connection?.apiKey) });
  }
}

stdin.on("line", receive);
stdin.on("close", () => {
  closed = true;
  agent.close();
  for (const request of inFlight.values()) request.reject(new Error("Agent 主进程已经断开。"));
  inFlight.clear();
});
process.stdout.on("error", () => stdin.close());
process.on("unhandledRejection", (reason) => {
  try {
    process.stderr.write(`[keyline-agent] unhandledRejection: ${errorMessage(reason)}\n`);
  } catch { /* ignore */ }
});
