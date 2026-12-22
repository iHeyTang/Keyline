import type { RuntimeAuthStatus } from "./protocol.ts";
import { spawnRuntime } from "./runtime-command.ts";

// Both generations install a "kimi" executable. Python prints "kimi, version
// 1.52.0" (even after retirement); Kimi Code prints a bare version such as 2.10.2.
export function isLegacyKimiVersion(version?: string): boolean {
  return /^(?:kimi,\s*version\b|(?:kimi(?:\s+cli)?\s+)?v?[01]\.\d+\.\d+\b)|kimi[- ]cli.*(?:deprecated|retired)/i.test(version?.trim() ?? "");
}

export function isKimiCodeVersion(version?: string): boolean {
  return /^(?:kimi(?: code)?(?: cli)?\s+v?)?(?:[2-9]|\d{2,})\.\d+\.\d+\b/i.test(version?.trim() ?? "");
}

// Kimi creates config.toml before first login. Use the ACP readiness check,
// which never starts a session or browser, instead of inspecting config or tokens.
export async function checkKimiAuth(executable: string, env: NodeJS.ProcessEnv): Promise<RuntimeAuthStatus> {
  const child = spawnRuntime(executable, ["acp"], {
    cwd: env.HOME || env.USERPROFILE, env, stdio: ["pipe", "pipe", "ignore"],
  });
  const { stdin, stdout } = child;
  if (!stdin || !stdout) {
    child.kill();
    return "unknown";
  }
  return new Promise(resolve => {
    let initialized = false;
    let done = false;
    let buffer = "";
    const timer = setTimeout(() => finish("unknown"), 8_000);
    function finish(status: RuntimeAuthStatus) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      resolve(status);
    }
    const send = (id: number, method: string, params: object) => {
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    };
    child.once("error", () => finish("unknown"));
    child.once("close", () => finish("unknown"));
    stdin.on("error", () => finish("unknown"));
    stdout.on("error", () => finish("unknown"));
    stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (done) return;
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return finish("unknown");
      let end;
      while (!done && (end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let rpc;
        try { rpc = JSON.parse(line); } catch { continue; }
        if (rpc?.jsonrpc !== "2.0" || rpc.method) continue;
        if (!initialized && rpc.id === 1) {
          if (rpc.error || !Array.isArray(rpc.result?.authMethods)
            || !rpc.result.authMethods.some((method: { id?: string }) => method?.id === "login")) {
            return finish("unknown");
          }
          initialized = true;
          send(2, "authenticate", { methodId: "login" });
        } else if (initialized && rpc.id === 2) {
          if (rpc.error?.code === -32000) return finish("unauthenticated");
          const ok = !rpc.error && rpc.result && typeof rpc.result === "object" && !Array.isArray(rpc.result);
          return finish(ok ? "authenticated" : "unknown");
        }
      }
    });
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
  });
}
