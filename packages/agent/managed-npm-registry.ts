import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ManagedNpmFailure } from "./protocol.ts";
import { extendedEnv } from "./runtime-adapter.ts";
import { execRuntimeFile } from "./runtime-command.ts";

const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const PUBLIC_MIRROR = "https://registry.npmmirror.com/";
const TRANSPORT_CODES = /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network timeout|socket hang up|proxy connection ended before receiving CONNECT response)\b/i;
const CERTIFICATE_CODES = /(?:CERT_|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT)/;
const HTTP_URL = /https?:\/\/[^\s"'<>]+/g;

export interface ManagedNpmSource {
  registry: string;
  host: string;
  allowPublicMirror: boolean;
  cacheKey: string;
}

export function findManagedNpmCli(): string | undefined {
  const bundled = fileURLToPath(new URL("./npm/bin/npm-cli.js", import.meta.url));
  if (statSync(bundled, { throwIfNoEntry: false })?.isFile()) return bundled;

  // Source checkouts can use npm from the same Node distribution that started the agent.
  const nodeDir = dirname(process.execPath);
  const modules = process.platform === "win32"
    ? join(nodeDir, "node_modules")
    : join(nodeDir, "..", "lib", "node_modules");
  const paired = join(modules, "npm", "bin", "npm-cli.js");
  if (statSync(paired, { throwIfNoEntry: false })?.isFile()) return paired;
}

function runManagedNpm(prefix: string, args: string[], timeout: number): Promise<string | undefined> {
  const npm = findManagedNpmCli();
  if (!npm) return Promise.resolve(undefined);
  return new Promise(resolve => {
    execRuntimeFile(process.execPath, [npm, "--prefix", prefix, ...args], {
      cwd: prefix,
      env: { ...extendedEnv(), CI: "1", NPM_CONFIG_UPDATE_NOTIFIER: "false" },
      timeout,
      maxBuffer: 128 * 1024,
    }, (error, stdout) => resolve(error ? undefined : stdout.trim()));
  });
}

function parseRegistry(value?: string): URL | undefined {
  if (!value) return;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed;
  } catch { /* npm returned an unset or invalid value */ }
}

export async function readManagedNpmSource(prefix: string, packageName: string): Promise<ManagedNpmSource | undefined> {
  const scope = /^(@[^/]+)\//.exec(packageName)?.[1];
  const scopeKey = scope ? `${scope}:registry` : undefined;
  const output = await runManagedNpm(prefix, ["config", "get", "registry", ...(scopeKey ? [scopeKey] : [])], 4_000);
  if (!output) return;
  const read = (key: string) => output.split(/\r?\n/).find(line => line.startsWith(`${key}=`))?.slice(key.length + 1).trim();
  const scoped = scopeKey ? read(scopeKey) : undefined;
  const scopeRegistry = scoped && !/^(undefined|null)$/i.test(scoped) ? scoped : undefined;
  const registry = parseRegistry(scopeRegistry ?? (scopeKey ? read("registry") : output));
  if (!registry) return;
  return {
    registry: registry.href,
    host: registry.host,
    allowPublicMirror: !scopeRegistry && registry.href === PUBLIC_REGISTRY,
    cacheKey: createHash("sha256").update(registry.href).digest("hex"),
  };
}

export function getPublicMirrorSource(configured: ManagedNpmSource | undefined): Omit<ManagedNpmSource, "cacheKey"> {
  if (!configured?.allowPublicMirror) {
    throw new Error("当前 npm 已配置其他源，请使用原源重试。");
  }
  return {
    registry: PUBLIC_MIRROR,
    host: new URL(PUBLIC_MIRROR).host,
    allowPublicMirror: false,
  };
}

export async function queryManagedNpmVersion(prefix: string, packageName: string): Promise<{ version?: string; error?: string }> {
  const output = await runManagedNpm(prefix, [
    "view", `${packageName}@latest`, "version", "--json", "--prefer-online",
    "--fetch-retries=0", "--fetch-timeout=8000",
  ], 12_000);
  if (output) {
    try {
      const version: unknown = JSON.parse(output);
      if (typeof version === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) return { version };
    } catch { /* npm did not return a version */ }
  }
  return { error: "无法从当前 npm 源获取最新版本。" };
}

export function redactManagedNpmUrls(input: string): string {
  return input.replace(HTTP_URL, value => parseRegistry(value)?.origin ?? "[registry URL]");
}

export function classifyManagedNpmFailure(stdout: string, source?: Omit<ManagedNpmSource, "cacheKey">): ManagedNpmFailure | undefined {
  let error: { code?: unknown; summary?: unknown; detail?: unknown };
  try {
    error = JSON.parse(stdout)?.error;
  } catch {
    return;
  }
  if (!error || typeof error.code !== "string") return;
  const code = error.code;
  const diagnostic = [error.summary, error.detail].filter(value => typeof value === "string").join("\n");
  const requested = /\b(?:request to|at)\s+(https?:\/\/[^\s"'<>]+)/i.exec(diagnostic)?.[1];
  const requestUrl = parseRegistry(requested);
  const registryHost = requestUrl?.host ?? source?.host;
  if (CERTIFICATE_CODES.test(code)) return { kind: "certificate", registryHost };
  if (code === "E401" || code === "E403" || code === "E407" || code === "ENEEDAUTH") return { kind: "authentication", registryHost };
  if (code === "E404" || code === "ETARGET") return { kind: "package", registryHost };
  if (TRANSPORT_CODES.test(code) || (code === "FETCH_ERROR" && TRANSPORT_CODES.test(diagnostic))) {
    const mirrorRetry = source?.allowPublicMirror === true && requestUrl?.origin === new URL(PUBLIC_REGISTRY).origin;
    return { kind: "network", registryHost, ...(mirrorRetry ? { mirrorRetry } : {}) };
  }
  return { kind: "other", registryHost };
}
