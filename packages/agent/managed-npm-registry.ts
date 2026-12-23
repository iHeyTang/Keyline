import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { ManagedNpmFailure } from "./protocol.ts";
import { extendedEnv } from "./runtime-adapter.ts";
import { execRuntimeFile } from "./runtime-command.ts";

const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const PUBLIC_REGISTRIES = [
  PUBLIC_REGISTRY,
  "https://registry.npmmirror.com/",
  "https://mirrors.huaweicloud.com/repository/npm/",
] as const;
const PUBLIC_REGISTRY_HOSTS = new Set(PUBLIC_REGISTRIES.map(registry => new URL(registry).host));
const TRANSPORT_CODES = /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network timeout|socket hang up|proxy connection ended before receiving CONNECT response)\b/i;
const CERTIFICATE_CODES = /(?:CERT_|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT)/;
const HTTP_URL = /https?:\/\/[^\s"'<>]+/g;

export interface ManagedNpmSource {
  registry: string;
  host: string;
  allowPublicMirror: boolean;
  cacheKey: string;
}

export interface ManagedNpmCandidate {
  registry: string;
  host: string;
  version: string;
  integrity?: string;
  tarballHost?: string;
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

function runManagedNpm(prefix: string, args: string[], timeout: number, npm = findManagedNpmCli(), signal?: AbortSignal): Promise<{ ok: boolean; output: string } | undefined> {
  if (!npm) return Promise.resolve(undefined);
  return new Promise(resolve => {
    execRuntimeFile(process.execPath, [npm, "--prefix", prefix, ...args], {
      cwd: prefix,
      env: { ...extendedEnv(), CI: "1", NPM_CONFIG_UPDATE_NOTIFIER: "false" },
      timeout,
      signal,
      maxBuffer: 128 * 1024,
    }, (error, stdout) => resolve({ ok: !error, output: stdout.trim() }));
  });
}

function parseRegistry(value?: string): URL | undefined {
  if (!value) return;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed;
  } catch { /* npm returned an unset or invalid value */ }
}

export async function readManagedNpmSource(prefix: string, packageName: string, npm?: string, signal?: AbortSignal): Promise<ManagedNpmSource | undefined> {
  const scope = /^(@[^/]+)\//.exec(packageName)?.[1];
  const scopeKey = scope ? `${scope}:registry` : undefined;
  const result = await runManagedNpm(prefix, ["config", "get", "registry", ...(scopeKey ? [scopeKey] : [])], 4_000, npm, signal);
  if (!result?.ok || !result.output) return;
  const { output } = result;
  const read = (key: string) => output.split(/\r?\n/).find(line => line.startsWith(`${key}=`))?.slice(key.length + 1).trim();
  const scoped = scopeKey ? read(scopeKey) : undefined;
  const scopeRegistry = scoped && !/^(undefined|null)$/i.test(scoped) ? scoped : undefined;
  const registry = parseRegistry(scopeRegistry ?? (scopeKey ? read("registry") : output));
  if (!registry) return;
  // Authenticated registries can include private packages even at the npmjs URL.
  const config = !scopeRegistry && registry.href === PUBLIC_REGISTRY
    ? await runManagedNpm(prefix, ["config", "list"], 4_000, npm, signal)
    : undefined;
  const allowPublicMirror = config?.ok === true
    && !/^\s*[^;\r\n]*?(?:_authToken|_auth|_password|username|certfile|keyfile)\s*=/im.test(config.output);
  return {
    registry: registry.href,
    host: registry.host,
    allowPublicMirror,
    cacheKey: createHash("sha256").update(`${registry.href}\n${allowPublicMirror}`).digest("hex"),
  };
}

type NpmPackageMetadata = Pick<ManagedNpmCandidate, "version" | "integrity" | "tarballHost">;

async function readPackageMetadata(prefix: string, packageName: string, npm?: string, registry?: string, signal?: AbortSignal): Promise<{ metadata?: NpmPackageMetadata; failure?: ManagedNpmFailure }> {
  const result = await runManagedNpm(prefix, [
    "view", `${packageName}@latest`, "version", "dist.integrity", "dist.tarball", "--json", "--prefer-online",
    "--fetch-retries=0", `--fetch-timeout=${registry ? 3000 : 8000}`,
    ...(registry ? [`--registry=${registry}`] : []),
  ], registry ? 5_000 : 12_000, npm, signal);
  if (!result?.output) return {};
  if (!result.ok) return { failure: classifyManagedNpmFailure(result.output, registry ? { host: new URL(registry).host } : undefined) };
  try {
    const parsed = JSON.parse(result.output);
    const version = typeof parsed === "string" ? parsed : parsed?.version;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) return {};
    const integrity = parsed?.["dist.integrity"];
    const tarballHost = parseRegistry(parsed?.["dist.tarball"])?.host;
    return { metadata: { version, integrity: typeof integrity === "string" ? integrity : undefined, tarballHost } };
  } catch { return {}; }
}

export async function probeManagedNpmSources(prefix: string, packageName: string, source?: ManagedNpmSource, npm?: string, signal?: AbortSignal): Promise<ManagedNpmCandidate[]> {
  if (!source?.allowPublicMirror || signal?.aborted) return [];
  const results = await Promise.all(PUBLIC_REGISTRIES.map(async registry => {
    const started = performance.now();
    const { metadata, failure } = await readPackageMetadata(prefix, packageName, npm, registry, signal);
    const candidate = metadata && { registry, host: new URL(registry).host, ...metadata, elapsed: performance.now() - started };
    return { candidate, failure };
  }));
  const officialFailure = results[0].failure?.kind;
  if (officialFailure === "authentication" || officialFailure === "certificate" || officialFailure === "package") return [];
  const available = results.flatMap(result => result.candidate ? [result.candidate] : []);
  available.sort((a, b) => Number(b.registry === PUBLIC_REGISTRY) - Number(a.registry === PUBLIC_REGISTRY)
    || a.elapsed - b.elapsed);
  const preferred = available[0];
  if (!preferred) return [];
  // Preserve the selected version and do not switch to a different known tarball.
  return available.filter(candidate => candidate.version === preferred.version
    && (!preferred.integrity || candidate.integrity === preferred.integrity));
}

export async function queryManagedNpmVersion(prefix: string, packageName: string, source?: ManagedNpmSource): Promise<{ version?: string; error?: string }> {
  const configured = source ?? await readManagedNpmSource(prefix, packageName);
  const [candidate] = await probeManagedNpmSources(prefix, packageName, configured);
  const version = candidate?.version ?? (await readPackageMetadata(prefix, packageName)).metadata?.version;
  return version ? { version } : { error: "无法从当前 npm 源获取最新版本。" };
}

export function redactManagedNpmUrls(input: string): string {
  return input.replace(HTTP_URL, value => parseRegistry(value)?.origin ?? "[registry URL]");
}

export function classifyManagedNpmFailure(stdout: string, source?: { host: string }): ManagedNpmFailure | undefined {
  let error: { code?: unknown; summary?: unknown; detail?: unknown };
  try {
    error = JSON.parse(stdout)?.error;
  } catch {
    return;
  }
  if (!error || typeof error.code !== "string") return;
  const code = error.code;
  const diagnostic = [error.summary, error.detail].filter(value => typeof value === "string").join("\n");
  const requested = /\b(?:request to|at|GET)\s+(https?:\/\/[^\s"'<>]+)/i.exec(diagnostic)?.[1];
  const requestUrl = parseRegistry(requested);
  const registryHost = requestUrl?.host ?? source?.host;
  if (CERTIFICATE_CODES.test(code)) return { kind: "certificate", registryHost };
  if (code === "E401" || code === "E403" || code === "E407" || code === "ENEEDAUTH") return { kind: "authentication", registryHost };
  if (code === "E404" || code === "ETARGET") return { kind: "package", registryHost };
  if (/^E(?:408|429|500|502|503|504)$/.test(code)) return { kind: "network", registryHost };
  if (TRANSPORT_CODES.test(code) || (code === "FETCH_ERROR" && TRANSPORT_CODES.test(diagnostic))) {
    return { kind: "network", registryHost: requestUrl?.host };
  }
  return { kind: "other", registryHost };
}

export function canFailOverManagedNpm(failure?: ManagedNpmFailure, tarballHost?: string): boolean {
  return Boolean(failure?.registryHost && (PUBLIC_REGISTRY_HOSTS.has(failure.registryHost) || failure.registryHost === tarballHost)
    && (failure.kind === "network" || failure.kind === "package"));
}
