import type { RuntimeModelOption } from "./protocol.ts";
import { spawnRuntime } from "./runtime-command.ts";

export type CodeBuddySite = "internal" | "external";

interface CodeBuddyInfo {
  authenticated: boolean;
  models: RuntimeModelOption[];
  currentModelId?: string;
}

interface SignIn {
  site: CodeBuddySite;
  signal: AbortSignal;
  onUrl: (url: string) => void;
}

const UNKNOWN = "无法读取 WorkBuddy 登录状态，请更新 CodeBuddy CLI 后重试。";
const FAILED = "WorkBuddy 授权未完成，请检查网络和登录站点后重试。";

function readInfo(data: Record<string, unknown>): CodeBuddyInfo {
  if (data.account !== null && (!data.account || typeof data.account !== "object" || Array.isArray(data.account))) {
    throw new Error(UNKNOWN);
  }
  const currentModelId = typeof data.currentModelId === "string" ? data.currentModelId.trim() : undefined;
  const models: RuntimeModelOption[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(data.models) ? data.models : []) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id, displayName: typeof item.name === "string" && item.name.trim() || id,
      ...(id === currentModelId ? { isDefault: true } : {}),
    });
  }
  return { authenticated: data.account !== null, models, currentModelId };
}

// CodeBuddy's stream-json control channel exposes the same initialization and
// login callbacks as the SDK. Never forward raw output: even initialization
// may carry credentials. No prompt or conversation is submitted.
function runControl(executable: string, env: NodeJS.ProcessEnv, signIn?: SignIn): Promise<CodeBuddyInfo> {
  return new Promise((resolve, reject) => {
    const child = spawnRuntime(executable, [
      "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
      "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "user",
      "--tools", "", "--settings", '{"disableAllHooks":true}',
    ], { env, cwd: env.HOME || env.USERPROFILE, stdio: ["pipe", "pipe", "pipe"] });
    let info: CodeBuddyInfo | undefined;
    let done = false;
    let buffer = "";
    const timer = setTimeout(() => fail(signIn ? "WorkBuddy 登录超时，请重试。" : UNKNOWN), signIn ? 300_000 : 12_000);
    const abort = () => fail("已取消登录。");
    function finish() {
      done = true;
      clearTimeout(timer);
      signIn?.signal.removeEventListener("abort", abort);
      child.kill();
    }
    function fail(message: string) {
      if (done) return;
      finish();
      reject(new Error(message));
    }
    function complete() {
      if (!info) return fail(UNKNOWN);
      finish();
      resolve(info);
    }
    function send(subtype: string, fields = {}) {
      child.stdin.write(JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype, ...fields } }) + "\n");
    }
    function handle(line: string) {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (frame?.type === "control_response") {
        const reply = frame.response;
        if (!info && reply?.request_id === "initialize") {
          if (reply.subtype !== "success" || !reply.response) return fail(UNKNOWN);
          try { info = readInfo(reply.response); } catch { return fail(UNKNOWN); }
          if (env.CODEBUDDY_API_KEY?.trim() || env.CODEBUDDY_AUTH_TOKEN?.trim()) info.authenticated = true;
          if (!signIn || info.authenticated) return complete();
          send("authenticate", { methodId: "external", environment: signIn.site });
        } else if (info && signIn && reply?.request_id === "authenticate") {
          if (reply.subtype !== "success" || reply.response?.success !== true) return fail(FAILED);
          info.authenticated = true;
          complete();
        }
      } else if (info && signIn && frame?.type === "control_request") {
        const request = frame.request;
        if (request?.subtype === "auth_url_callback") {
          // The CLI opens its own browser. Keep the callback only for manual retry.
          const url = request.authState?.authUrl;
          if (typeof url === "string" && /^https:\/\//i.test(url) && URL.canParse(url)) signIn.onUrl(url);
        } else if (request?.subtype === "auth_result_callback") {
          if (request.success !== true) return fail(FAILED);
          info.authenticated = true;
          complete();
        }
      }
    }
    child.stderr.resume();
    child.on("error", () => fail(UNKNOWN));
    child.stdin.on("error", () => fail(UNKNOWN));
    child.on("close", () => fail(info ? FAILED : UNKNOWN));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (done) return;
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) return fail(UNKNOWN);
      let split;
      while (!done && (split = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, split);
        buffer = buffer.slice(split + 1);
        handle(line);
      }
    });
    if (signIn?.signal.aborted) return abort();
    signIn?.signal.addEventListener("abort", abort, { once: true });
    send("initialize");
  });
}

export function inspectCodeBuddy(executable: string, env: NodeJS.ProcessEnv) {
  return runControl(executable, env);
}

export async function signInCodeBuddy(executable: string, env: NodeJS.ProcessEnv, signIn: SignIn) {
  await runControl(executable, env, signIn);
}
