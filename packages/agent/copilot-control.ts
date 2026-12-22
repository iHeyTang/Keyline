import type { RuntimeAuthStatus } from "./protocol.ts";
import { RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { spawnRuntime } from "./runtime-command.ts";

// Copilot SDK's auth.getStatus uses Content-Length framing, not the CLI's ACP stream.
export async function checkCopilotAuth(executable: string, env: NodeJS.ProcessEnv): Promise<RuntimeAuthStatus> {
  const args = RUNTIME_CATALOG_BY_PRESET.get("copilot")?.authSpec?.statusArgs;
  if (!args?.length) return "unknown";
  const child = spawnRuntime(executable, args, {
    cwd: env.HOME || env.USERPROFILE, env, stdio: ["pipe", "pipe", "ignore"],
  });
  const { stdin, stdout } = child;
  if (!stdin || !stdout) {
    child.kill();
    return "unknown";
  }
  return new Promise(resolve => {
    let done = false;
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish("unknown"), 8_000);
    function finish(status: RuntimeAuthStatus) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin?.end();
      child.kill();
      resolve(status);
    }
    child.once("error", () => finish("unknown"));
    child.once("close", () => finish("unknown"));
    stdin.on("error", () => finish("unknown"));
    stdout.on("error", () => finish("unknown"));
    stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 256 * 1024) return finish("unknown");
      while (!done) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        const length = Number(buffer.toString("ascii", 0, end).match(/^Content-Length:\s*(\d+)\s*$/im)?.[1]);
        if (!length || length > 256 * 1024) return finish("unknown");
        const offset = end + 4;
        if (buffer.length < offset + length) return;
        let msg;
        try { msg = JSON.parse(buffer.toString("utf8", offset, offset + length)); }
        catch { return finish("unknown"); }
        buffer = buffer.subarray(offset + length);
        if (msg?.jsonrpc !== "2.0" || msg.method || msg.id !== 1) continue;
        const flag = msg.result?.isAuthenticated;
        if (msg.error || typeof flag !== "boolean") return finish("unknown");
        return finish(flag ? "authenticated" : "unauthenticated");
      }
    });
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.getStatus", params: {} });
    stdin.write("Content-Length: " + Buffer.byteLength(request) + "\r\n\r\n" + request);
  });
}
