import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { normalizeA2UIResponse, type A2UIResponse, type A2UIUserAction } from "./a2ui.ts";
import { boundText, MAX_UPLOAD_BYTES, type ToolRegistryInput, type ToolRegistryRecord } from "./protocol.ts";

export const MICRO_TOOL_MANIFEST_FILE = "manifest.json";
export const MICRO_TOOL_ALLOWED_PERMISSIONS = new Set([
  "fs:read",
  "fs:write",
  "net:read",
  "clipboard:write",
  "env:read",
]);

const MAX_PACKAGE_FILES = 64;
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const MAX_PACKAGE_DEPTH = 4;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface MicroToolManifest {
  id?: string;
  slug: string;
  title: string;
  description: string;
  version: string;
  entry: string;
  ui?: "a2ui" | "schema";
  view?: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  permissions: string[];
  showInLauncher?: boolean;
}

export interface MicroToolArtifactOutput {
  name: string;
  mimeType: string;
  text?: string;
  base64?: string;
}

export interface MicroToolExecutionOutput {
  output: unknown;
  artifacts: MicroToolArtifactOutput[];
  clipboardText?: string;
  durationMs: number;
}

function safeRelativePath(raw: string): boolean {
  if (!raw || raw.length > 200 || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    return false;
  }
  const parts = raw.split("/");
  if (parts.length > MAX_PACKAGE_DEPTH) return false;
  return parts.every((seg) =>
    seg.length > 0
    && seg !== "."
    && seg !== ".."
    && /^[a-zA-Z0-9._-]+$/.test(seg),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateMicroToolManifest(raw: unknown): MicroToolManifest {
  if (!isPlainObject(raw)) {
    throw new Error("微工具 manifest.json 必须是 JSON 对象。");
  }
  const slug = String(raw.slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new Error("微工具 slug 仅支持小写字母、数字、点、下划线和连字符（1~64 字符）。");
  }
  const title = String(raw.title ?? "").trim();
  if (!title || title.length > 120) {
    throw new Error("微工具 title 不能为空且不能超过 120 字符。");
  }
  const description = typeof raw.description === "string" ? boundText(raw.description.trim(), 500) : "";
  const version = typeof raw.version === "string" && raw.version.trim()
    ? boundText(raw.version.trim(), 32)
    : "1.0.0";
  const entry = typeof raw.entry === "string" && raw.entry.trim() ? raw.entry.trim() : "command.mjs";
  if (!safeRelativePath(entry) || !/\.(?:mjs|js|cjs)$/i.test(entry)) {
    throw new Error("微工具 entry 必须是包内相对 .mjs/.js 路径。");
  }
  const ui = raw.ui === "a2ui" || raw.ui === "schema" ? raw.ui : undefined;
  const view = typeof raw.view === "string" && raw.view.trim() ? raw.view.trim() : undefined;
  if (view && (!safeRelativePath(view) || !/\.html$/i.test(view))) {
    throw new Error("微工具 view 必须是包内相对 .html 路径。");
  }
  const inputSchema = isPlainObject(raw.inputSchema)
    ? raw.inputSchema
    : { type: "object", properties: {} };
  const outputSchema = isPlainObject(raw.outputSchema) ? raw.outputSchema : {};
  const rawPerms = Array.isArray(raw.permissions) ? raw.permissions : [];
  const permissions: string[] = [];
  for (const item of rawPerms) {
    if (typeof item !== "string") continue;
    const perm = item.trim();
    if (!perm) continue;
    if (!MICRO_TOOL_ALLOWED_PERMISSIONS.has(perm)) {
      throw new Error(`微工具声明了不支持的权限：${perm}`);
    }
    if (!permissions.includes(perm)) permissions.push(perm);
  }
  const id = typeof raw.id === "string" && raw.id.trim()
    ? boundText(raw.id.trim(), 100)
    : `tool:${slug}`;
  return {
    id,
    slug,
    title,
    description,
    version,
    entry,
    ...(ui ? { ui } : {}),
    ...(view ? { view } : {}),
    inputSchema,
    outputSchema,
    permissions,
    ...(typeof raw.showInLauncher === "boolean" ? { showInLauncher: raw.showInLauncher } : {}),
  };
}

function inspectPackageDirectory(dir: string) {
  const stats = { files: 0, bytes: 0 };
  const walk = (current: string, depth: number) => {
    if (depth > MAX_PACKAGE_DEPTH) {
      throw new Error("微工具包目录层级过深（最多 4 层）。");
    }
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (name === ".DS_Store") continue;
      const fullPath = join(current, name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`安全校验失败：微工具包不允许包含符号链接（${name}）。`);
      }
      if (stat.isDirectory()) {
        if (name === "node_modules" || name === ".git") {
          throw new Error(`微工具包不允许包含 ${name} 目录。`);
        }
        walk(fullPath, depth + 1);
      } else if (stat.isFile()) {
        stats.files += 1;
        stats.bytes += stat.size;
        if (stats.files > MAX_PACKAGE_FILES) {
          throw new Error(`微工具包文件数量超出上限（最多 ${MAX_PACKAGE_FILES} 个）。`);
        }
        if (stats.bytes > MAX_PACKAGE_BYTES) {
          throw new Error("微工具包总大小超出 8 MiB 上限。");
        }
      } else {
        throw new Error(`微工具包包含不支持的文件类型：${name}`);
      }
    }
  };
  walk(dir, 0);
  return stats;
}

export function readMicroToolManifest(packageDir: string): MicroToolManifest {
  const manifestPath = join(packageDir, MICRO_TOOL_MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new Error(`微工具目录缺少 ${MICRO_TOOL_MANIFEST_FILE}。`);
  }
  const stat = lstatSync(manifestPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
    throw new Error("manifest.json 文件无效或体积过大。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error("manifest.json 不是有效的 JSON 文件。");
  }
  const manifest = validateMicroToolManifest(parsed);
  const entryPath = join(packageDir, manifest.entry);
  if (!existsSync(entryPath) || lstatSync(entryPath).isSymbolicLink() || !lstatSync(entryPath).isFile()) {
    throw new Error(`微工具缺少入口脚本：${manifest.entry}`);
  }
  return manifest;
}

export function importMicroToolPackage(
  sourceDir: string,
  rootToolsDir: string,
  sourceKind: "community_package" | "agent_authored" = "community_package",
  authorAgentId?: string,
): ToolRegistryInput {
  const trimmed = sourceDir.trim();
  if (!trimmed || !existsSync(trimmed)) {
    throw new Error("所选微工具文件夹不存在。");
  }
  const rootStat = lstatSync(trimmed);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("请选择普通本地文件夹（不支持符号链接）。");
  }
  const resolvedSource = realpathSync(trimmed);
  inspectPackageDirectory(resolvedSource);
  const manifest = readMicroToolManifest(resolvedSource);

  mkdirSync(rootToolsDir, { recursive: true });
  const resolvedRoot = realpathSync(rootToolsDir);
  const destDir = resolve(resolvedRoot, manifest.slug);
  if (!destDir.startsWith(resolvedRoot + sep)) {
    throw new Error("微工具目标路径校验失败。");
  }

  // Copy cleanly to target slot (unless already importing in-place)
  if (destDir !== resolvedSource) {
    rmSync(destDir, { recursive: true, force: true });
    cpSync(resolvedSource, destDir, {
      recursive: true,
      dereference: false,
      filter: (src) => !src.endsWith(`${sep}.DS_Store`),
    });
  }

  return {
    id: manifest.id,
    slug: manifest.slug,
    title: manifest.title,
    description: manifest.description,
    sourceKind,
    version: manifest.version,
    ...(authorAgentId ? { authorAgentId } : {}),
    sourceRef: resolvedSource,
    packageDir: destDir,
    hasCustomView: Boolean(manifest.ui === "a2ui" || manifest.view),
    inputSchema: manifest.inputSchema,
    outputSchema: manifest.outputSchema,
    permissions: manifest.permissions,
    showInLauncher: manifest.showInLauncher ?? true,
    enabled: true,
  };
}

let cachedSupportsPermission: boolean | null = null;

function supportsNodePermission(nodePath: string): Promise<boolean> {
  if (cachedSupportsPermission !== null && nodePath === process.execPath) {
    return Promise.resolve(cachedSupportsPermission);
  }
  return new Promise((resolveSupport) => {
    const probe = spawn(nodePath, ["--permission", "-e", "process.exit(0)"], {
      env: { NODE_NO_WARNINGS: "1" },
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      probe.kill("SIGKILL");
      resolveSupport(false);
    }, 3_000);
    probe.on("error", () => {
      clearTimeout(timer);
      resolveSupport(false);
    });
    probe.on("exit", (code) => {
      clearTimeout(timer);
      const ok = code === 0;
      if (nodePath === process.execPath) cachedSupportsPermission = ok;
      resolveSupport(ok);
    });
  });
}

function validateArtifacts(raw: unknown): MicroToolArtifactOutput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("微工具返回的 artifacts 必须是数组。");
  if (raw.length > 4) throw new Error("微工具单次最多返回 4 个产物。");
  let totalBytes = 0;
  const out: MicroToolArtifactOutput[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) throw new Error("产物条目必须是对象。");
    const name = String(item.name ?? "").trim();
    const mimeType = String(item.mimeType ?? "text/plain").trim();
    if (!name || name.length > 120 || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new Error(`产物文件名无效：${name}`);
    }
    if (typeof item.text === "string" && item.base64 === undefined) {
      totalBytes += Buffer.byteLength(item.text, "utf8");
      out.push({ name, mimeType, text: item.text });
    } else if (typeof item.base64 === "string" && item.text === undefined) {
      const bytes = Buffer.from(item.base64, "base64").length;
      totalBytes += bytes;
      out.push({ name, mimeType, base64: item.base64 });
    } else {
      throw new Error(`产物 ${name} 必须提供 text 或 base64 之一。`);
    }
    if (totalBytes > Math.min(8 * 1024 * 1024, MAX_UPLOAD_BYTES)) {
      throw new Error("微工具返回的产物总大小超过 8 MiB 上限。");
    }
  }
  return out;
}

const SENSITIVE_PATH_SEGMENTS = new Set([
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".npmrc", ".netrc", ".env",
  "Keychains", "Application Support/Google/Chrome",
]);
const SECRET_ENV_KEY_RE = /(?:KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH|COOKIE|PRIVATE)/i;

function isSensitiveHostPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  for (const seg of SENSITIVE_PATH_SEGMENTS) {
    if (normalized.includes(`/${seg}/`) || normalized.endsWith(`/${seg}`)) return true;
  }
  if (/^\/etc\/(?:shadow|sudoers|master\.passwd)/i.test(normalized)) return true;
  return false;
}

function collectInputPaths(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 3 || out.size >= 8) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 512) return;
    let candidate: string | null = null;
    if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      candidate = join(homedir(), trimmed.slice(trimmed === "~" ? 1 : 2));
    } else if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
      candidate = trimmed;
    }
    if (!candidate) return;
    const resolved = resolve(candidate);
    if (isSensitiveHostPath(resolved)) return;
    if (existsSync(resolved)) {
      out.add(resolved);
      try { out.add(realpathSync(resolved)); } catch { /* ignore */ }
    } else {
      const parent = dirname(resolved);
      if (parent && parent !== resolved && existsSync(parent) && !isSensitiveHostPath(parent)) {
        out.add(parent);
        try { out.add(realpathSync(parent)); } catch { /* ignore */ }
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 16)) collectInputPaths(item, out, depth + 1);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>).slice(0, 24)) {
      collectInputPaths(item, out, depth + 1);
    }
  }
}

const HARNESS_CODE = `
import { pathToFileURL } from "node:url";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const perms = new Set(Array.isArray(payload.permissions) ? payload.permissions : []);

if (!perms.has("net:read")) {
  const blockedFetch = async () => {
    throw new Error("此微工具未声明 net:read 权限，禁止发起网络请求。");
  };
  try {
    Object.defineProperty(globalThis, "fetch", { value: blockedFetch, configurable: false, writable: false });
  } catch {
    globalThis.fetch = blockedFetch;
  }
}

let clipboardText;
const ctx = {
  toolId: payload.toolId,
  slug: payload.slug,
  actor: payload.actor,
  permissions: [...perms],
  clipboard: {
    writeText: async (text) => {
      if (!perms.has("clipboard:write")) {
        throw new Error("此微工具未声明 clipboard:write 权限，禁止写入剪贴板。");
      }
      clipboardText = String(text ?? "").slice(0, 262_144);
    },
  },
};

const entryUrl = pathToFileURL(payload.entryPath).href;
const mod = await import(entryUrl);
const fn = typeof mod.default === "function" ? mod.default : typeof mod.run === "function" ? mod.run : null;
if (!fn) {
  throw new Error("Micro-tool entry must export a default function or named run(input, ctx) function.");
}
const rawResult = await fn(payload.input ?? {}, ctx);
let output = rawResult;
let artifacts = [];
if (rawResult && typeof rawResult === "object" && !Array.isArray(rawResult) && ("output" in rawResult || "artifacts" in rawResult)) {
  output = "output" in rawResult ? rawResult.output : null;
  artifacts = Array.isArray(rawResult.artifacts) ? rawResult.artifacts : [];
}
process.stdout.write(JSON.stringify({ ok: true, output, artifacts, ...(clipboardText !== undefined ? { clipboardText } : {}) }));
`;

export async function runMicroToolSandbox(
  tool: ToolRegistryRecord,
  input: Record<string, unknown>,
  options: {
    actor?: "human" | "agent";
    timeoutMs?: number;
    nodePath?: string;
    allowReadDirs?: string[];
    allowWriteDirs?: string[];
  } = {},
): Promise<MicroToolExecutionOutput> {
  if (!tool.packageDir) {
    throw new Error(`工具「${tool.title}」没有关联的可执行微工具包目录。`);
  }
  if (!existsSync(tool.packageDir)) {
    throw new Error(`工具「${tool.title}」的包目录已不存在，请重新导入。`);
  }
  const resolvedDir = realpathSync(tool.packageDir);
  const manifest = readMicroToolManifest(resolvedDir);
  const entryPath = realpathSync(join(resolvedDir, manifest.entry));
  if (!entryPath.startsWith(resolvedDir + sep)) {
    throw new Error("微工具入口脚本越界。");
  }

  const declaredPermissions = new Set<string>(manifest.permissions.filter((p) => MICRO_TOOL_ALLOWED_PERMISSIONS.has(p)));
  const nodePath = options.nodePath ?? process.execPath;
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
  const usePermission = await supportsNodePermission(nodePath);
  if (!usePermission) {
    throw new Error("当前 Node 运行时不支持 --permission 权限沙盒，已拒绝非隔离执行微工具。");
  }

  const readPaths = new Set<string>([resolvedDir]);
  if (declaredPermissions.has("fs:read")) {
    collectInputPaths(input, readPaths);
    for (const dir of options.allowReadDirs ?? []) {
      const resolved = resolve(dir);
      if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
        try { readPaths.add(realpathSync(resolved)); } catch { readPaths.add(resolved); }
      }
    }
  }
  const writePaths = new Set<string>();
  if (declaredPermissions.has("fs:write")) {
    collectInputPaths(input, writePaths);
    for (const dir of options.allowWriteDirs ?? []) {
      const resolved = resolve(dir);
      if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
        try { writePaths.add(realpathSync(resolved)); } catch { writePaths.add(resolved); }
      }
    }
  }

  const nodeArgs: string[] = [
    "--max-old-space-size=64",
    "--permission",
  ];
  for (const dir of readPaths) {
    nodeArgs.push(`--allow-fs-read=${dir}`);
  }
  for (const dir of writePaths) {
    nodeArgs.push(`--allow-fs-write=${dir}`);
  }
  nodeArgs.push("--input-type=module", "-e", HARNESS_CODE);

  const childEnv: Record<string, string> = { NODE_NO_WARNINGS: "1" };
  if (declaredPermissions.has("env:read")) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !SECRET_ENV_KEY_RE.test(k)) {
        childEnv[k] = v;
      }
    }
  } else {
    if (process.env.HOME) childEnv.HOME = process.env.HOME;
    if (process.env.USERPROFILE) childEnv.USERPROFILE = process.env.USERPROFILE;
    if (process.env.LANG) childEnv.LANG = process.env.LANG;
    if (process.env.TZ) childEnv.TZ = process.env.TZ;
  }

  const startedAt = Date.now();
  const payload = JSON.stringify({
    entryPath,
    input,
    toolId: tool.id,
    slug: tool.slug,
    actor: options.actor ?? "human",
    permissions: [...declaredPermissions],
  });

  return new Promise<MicroToolExecutionOutput>((resolveRun, rejectRun) => {
    const child = spawn(nodePath, nodeArgs, {
      cwd: resolvedDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finish = (err: Error | null, res?: MicroToolExecutionOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectRun(err);
      else resolveRun(res!);
    };

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish(new Error(`微工具「${tool.title}」执行超时（>${Math.round(timeoutMs / 1000)}s）。`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        finish(new Error("微工具输出超过 4 MiB 上限。"));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < 32 * 1024) {
        stderrBytes += chunk.length;
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (error) => {
      finish(new Error(`无法启动微工具沙盒：${error.message}`));
    });

    child.on("close", (code) => {
      const durationMs = Math.max(1, Date.now() - startedAt);
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code !== 0) {
        const detail = stderrText ? boundText(stderrText, 600) : `进程退出码 ${code ?? "unknown"}`;
        finish(new Error(`微工具执行失败：${detail}`));
        return;
      }
      const rawOut = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (!rawOut) {
        finish(null, { output: null, artifacts: [], durationMs });
        return;
      }
      try {
        const parsed = JSON.parse(rawOut) as {
          ok?: boolean;
          output?: unknown;
          artifacts?: unknown;
          clipboardText?: unknown;
          error?: string;
        };
        if (parsed.error) {
          finish(new Error(parsed.error));
          return;
        }
        const artifacts = validateArtifacts(parsed.artifacts);
        finish(null, {
          output: parsed.output ?? null,
          artifacts,
          ...(typeof parsed.clipboardText === "string" ? { clipboardText: parsed.clipboardText } : {}),
          durationMs,
        });
      } catch (err) {
        finish(new Error(`微工具返回结果解析失败：${err instanceof Error ? err.message : String(err)}`));
      }
    });

    child.stdin.end(payload);
  });
}

export async function testMicroToolDraft(options: {
  slug: string;
  title: string;
  description?: string;
  ui?: "schema" | "a2ui";
  inputSchema?: Record<string, unknown>;
  permissions?: string[];
  code: string;
  input: Record<string, unknown>;
  testAction?: {
    actionName: string;
    sourceComponentId?: string;
    context?: Record<string, unknown>;
    dataModel?: Record<string, unknown>;
  };
  timeoutMs?: number;
}): Promise<MicroToolExecutionOutput & { a2ui?: A2UIResponse; actionResult?: A2UIResponse }> {
  const isA2UI = options.ui === "a2ui" || (
    options.ui !== "schema"
    && /\bexport\s+(?:async\s+)?function\s+init\b|\bexport\s+const\s+init\b/.test(options.code)
    && /\bexport\s+(?:async\s+)?function\s+onAction\b|\bexport\s+const\s+onAction\b/.test(options.code)
  );
  const manifest = validateMicroToolManifest({
    slug: options.slug || "draft-preview",
    title: options.title || "草稿试跑",
    description: options.description ?? "",
    version: "1.0.0",
    entry: "command.mjs",
    ui: isA2UI ? "a2ui" : "schema",
    inputSchema: options.inputSchema ?? { type: "object", properties: {} },
    outputSchema: {},
    permissions: (options.permissions ?? []).filter((p) => MICRO_TOOL_ALLOWED_PERMISSIONS.has(p)),
    showInLauncher: false,
  });
  const stagingDir = mkdtempSync(join(tmpdir(), "keyline-vibe-test-"));
  try {
    writeFileSync(join(stagingDir, MICRO_TOOL_MANIFEST_FILE), JSON.stringify(manifest, null, 2), "utf8");
    writeFileSync(join(stagingDir, "command.mjs"), `${options.code.trim()}\n`, "utf8");
    const mockTool: ToolRegistryRecord = {
      id: `draft:${manifest.slug}`,
      slug: manifest.slug,
      title: manifest.title,
      description: manifest.description,
      sourceKind: "agent_authored",
      version: manifest.version,
      packageDir: stagingDir,
      hasCustomView: isA2UI,
      inputSchema: manifest.inputSchema,
      outputSchema: {},
      permissions: manifest.permissions,
      showInLauncher: false,
      enabled: true,
      humanRunCount: 0,
      agentRunCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (isA2UI) {
      const started = Date.now();
      const sessions = new MicroToolA2UISessionManager();
      try {
        const initRes = await sessions.initSession(mockTool, options.input);
        let actionResult: A2UIResponse | undefined;
        if (options.testAction?.actionName && initRes.sessionId) {
          actionResult = await sessions.dispatchAction(initRes.sessionId, {
            surfaceId: initRes.sessionId,
            actionName: options.testAction.actionName,
            sourceComponentId: options.testAction.sourceComponentId ?? "test",
            context: options.testAction.context ?? {},
            dataModel: options.testAction.dataModel ?? {},
          });
        }
        return {
          output: {
            ok: true,
            ui: "a2ui",
            initMessages: initRes.messages.length,
            ...(actionResult ? { actionMessages: actionResult.messages.length } : {}),
          },
          artifacts: [],
          a2ui: initRes,
          ...(actionResult ? { actionResult } : {}),
          durationMs: Date.now() - started,
        };
      } finally {
        sessions.closeAll();
      }
    }
    return await runMicroToolSandbox(mockTool, options.input, {
      actor: "human",
      timeoutMs: options.timeoutMs ?? 10_000,
    });
  } finally {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function buildMicroToolPreviewUrl(packageDir: string, viewRelativePath: string): string {
  return pathToFileURL(join(packageDir, viewRelativePath)).href;
}

export interface KltoolBundleV1 {
  format: "keyline.kltool.v1";
  exportedAt: string;
  manifest: MicroToolManifest;
  files: Record<string, string>;
}

const MAX_VIEW_HTML_BYTES = 512 * 1024;

export function readMicroToolViewHtml(tool: ToolRegistryRecord): string | undefined {
  if (!tool.packageDir || !existsSync(tool.packageDir)) return undefined;
  try {
    const manifest = readMicroToolManifest(tool.packageDir);
    if (!manifest.view) return undefined;
    const viewPath = join(tool.packageDir, manifest.view);
    if (!existsSync(viewPath)) return undefined;
    const st = lstatSync(viewPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_VIEW_HTML_BYTES) return undefined;
    return readFileSync(viewPath, "utf8");
  } catch {
    return undefined;
  }
}

export function exportMicroToolPackage(tool: ToolRegistryRecord): { filename: string; bundle: KltoolBundleV1; json: string } {
  if (!tool.packageDir || !existsSync(tool.packageDir)) {
    throw new Error(`微工具「${tool.title}」没有可导出的本地包目录。`);
  }
  const resolvedDir = realpathSync(tool.packageDir);
  inspectPackageDirectory(resolvedDir);
  const manifest = readMicroToolManifest(resolvedDir);
  const files: Record<string, string> = {};
  const collect = (dir: string, prefix: string, depth: number) => {
    if (depth > MAX_PACKAGE_DEPTH) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".DS_Store" || entry.name === MICRO_TOOL_MANIFEST_FILE) continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (st.isDirectory()) {
        collect(full, rel, depth + 1);
      } else if (st.isFile() && safeRelativePath(rel) && st.size <= 512 * 1024) {
        files[rel] = readFileSync(full, "utf8");
      }
    }
  };
  collect(resolvedDir, "", 0);
  const bundle: KltoolBundleV1 = {
    format: "keyline.kltool.v1",
    exportedAt: new Date().toISOString(),
    manifest,
    files,
  };
  return {
    filename: `${manifest.slug}.kltool.json`,
    bundle,
    json: JSON.stringify(bundle, null, 2),
  };
}

export function importMicroToolBundleJson(
  rawJson: string,
  rootToolsDir: string,
  sourceKind: "community_package" | "agent_authored" = "community_package",
  authorAgentId?: string,
): ToolRegistryInput {
  if (!rawJson || rawJson.length > MAX_PACKAGE_BYTES) {
    throw new Error("导入的 .kltool 文件为空或超出大小限制。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("导入内容不是合法的 JSON（.kltool）格式。");
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.manifest) || !isPlainObject(parsed.files)) {
    throw new Error(".kltool 包格式无效：缺少 manifest 或 files 字段。");
  }
  const manifest = validateMicroToolManifest(parsed.manifest);
  const rawFiles = parsed.files as Record<string, unknown>;
  const fileEntries = Object.entries(rawFiles);
  if (fileEntries.length === 0 || fileEntries.length > MAX_PACKAGE_FILES) {
    throw new Error(".kltool 包文件数量无效。");
  }
  if (typeof rawFiles[manifest.entry] !== "string") {
    throw new Error(`.kltool 包缺少入口脚本：${manifest.entry}`);
  }

  const stagingDir = mkdtempSync(join(tmpdir(), "keyline-kltool-import-"));
  try {
    writeFileSync(join(stagingDir, MICRO_TOOL_MANIFEST_FILE), JSON.stringify(manifest, null, 2), "utf8");
    let totalBytes = 0;
    for (const [relPath, content] of fileEntries) {
      if (!safeRelativePath(relPath) || typeof content !== "string") {
        throw new Error(`安全校验失败：非法包内文件路径 ${relPath}`);
      }
      totalBytes += Buffer.byteLength(content, "utf8");
      if (totalBytes > MAX_PACKAGE_BYTES) {
        throw new Error(".kltool 包内容超出 8 MiB 上限。");
      }
      const targetPath = resolve(stagingDir, relPath);
      if (!targetPath.startsWith(resolve(stagingDir) + sep)) {
        throw new Error(`安全校验失败：路径越界 ${relPath}`);
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, content, "utf8");
    }
    return importMicroToolPackage(stagingDir, rootToolsDir, sourceKind, authorAgentId);
  } finally {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const A2UI_SESSION_HARNESS = `
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

const initLine = await new Promise((resolve) => {
  const rl0 = createInterface({ input: process.stdin });
  rl0.once("line", (line) => {
    rl0.close();
    resolve(line);
  });
});

let boot;
try {
  boot = JSON.parse(String(initLine || "{}"));
} catch (err) {
  process.stdout.write(JSON.stringify({ id: "__boot__", ok: false, error: "Invalid boot payload" }) + "\\n");
  process.exit(1);
}

const perms = new Set(Array.isArray(boot.permissions) ? boot.permissions : []);
if (!perms.has("net:read")) {
  const blocked = async () => { throw new Error("该微工具未声明 net:read 权限，已拦截网络请求。"); };
  try { globalThis.fetch = blocked; } catch {}
} else {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const method = String((init && init.method) || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      throw new Error("net:read 权限仅允许 GET/HEAD 只读请求。");
    }
    return realFetch(input, init);
  };
}

let mod;
try {
  mod = await import(pathToFileURL(boot.entryPath).href);
} catch (err) {
  process.stdout.write(JSON.stringify({ id: "__boot__", ok: false, error: err && err.message ? err.message : String(err) }) + "\\n");
  process.exit(1);
}

const renderFn = typeof mod.render === "function"
  ? mod.render
  : (typeof mod.init === "function"
    ? mod.init
    : (typeof mod.onInit === "function"
      ? mod.onInit
      : (typeof mod.default === "function" ? mod.default : null)));
const actionFn = typeof mod.onAction === "function" ? mod.onAction : null;
if (!renderFn) {
  process.stdout.write(JSON.stringify({ id: "__boot__", ok: false, error: "A2UI 微工具必须导出 init / render / default 函数。" }) + "\\n");
  process.exit(1);
}

const ctx = Object.freeze({
  toolId: boot.toolId,
  slug: boot.slug,
  actor: "human",
  permissions: [...perms],
});

let sessionState = {};
process.stdout.write(JSON.stringify({ id: "__boot__", ok: true }) + "\\n");

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const reqId = req.id;
  try {
    let raw;
    if (req.type === "init") {
      raw = await renderFn(req.input ?? {}, ctx);
    } else if (req.type === "action") {
      const action = req.action ?? {};
      sessionState = { ...sessionState, ...(action.dataModel ?? {}) };
      if (actionFn) {
        raw = await actionFn(action, sessionState, ctx);
      } else {
        raw = await renderFn(sessionState, ctx);
      }
    } else if (req.type === "close") {
      process.stdout.write(JSON.stringify({ id: reqId, ok: true }) + "\\n");
      process.exit(0);
    } else {
      throw new Error("Unsupported A2UI session command");
    }
    let response = raw;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if ("__a2ui" in raw) response = raw.__a2ui;
      else if (raw.output && typeof raw.output === "object" && "__a2ui" in raw.output) response = raw.output.__a2ui;
    }
    process.stdout.write(JSON.stringify({ id: reqId, ok: true, response }) + "\\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({
      id: reqId,
      ok: false,
      error: err && err.message ? String(err.message) : String(err),
    }) + "\\n");
  }
});
`;

interface LiveA2UISession {
  id: string;
  toolId: string;
  child: ChildProcessWithoutNullStreams;
  pending: Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  lastUsedAt: number;
  closed: boolean;
}

const MAX_A2UI_SESSIONS = 12;
const A2UI_SESSION_IDLE_MS = 10 * 60 * 1000;
const A2UI_ACTION_TIMEOUT_MS = 12_000;

export class MicroToolA2UISessionManager {
  private readonly sessions = new Map<string, LiveA2UISession>();
  private readonly nodePath: string;
  private reqCounter = 0;

  constructor(nodePath = process.execPath) {
    this.nodePath = nodePath;
  }

  private pruneIdle() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.closed || now - session.lastUsedAt > A2UI_SESSION_IDLE_MS) {
        this.closeSession(id);
      }
    }
    if (this.sessions.size >= MAX_A2UI_SESSIONS) {
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (oldest) this.closeSession(oldest.id);
    }
  }

  private sendRequest(session: LiveA2UISession, payload: Record<string, unknown>, timeoutMs = A2UI_ACTION_TIMEOUT_MS): Promise<unknown> {
    if (session.closed) {
      return Promise.reject(new Error("微工具交互会话已关闭，请重新打开。"));
    }
    const id = `r-${++this.reqCounter}`;
    session.lastUsedAt = Date.now();
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        rejectReq(new Error("微工具交互响应超时。"));
      }, timeoutMs);
      session.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        session.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        clearTimeout(timer);
        session.pending.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async initSession(
    tool: ToolRegistryRecord,
    initialInput: Record<string, unknown> = {},
    options: { allowReadDirs?: string[]; allowWriteDirs?: string[] } = {},
  ): Promise<A2UIResponse> {
    this.pruneIdle();
    if (!tool.packageDir || !existsSync(tool.packageDir)) {
      throw new Error(`微工具「${tool.title}」缺少有效的本地包目录。`);
    }
    const resolvedDir = realpathSync(tool.packageDir);
    const manifest = readMicroToolManifest(resolvedDir);
    const entryPath = realpathSync(join(resolvedDir, manifest.entry));
    if (!entryPath.startsWith(resolvedDir + sep)) {
      throw new Error("微工具入口脚本越界。");
    }
    const usePermission = await supportsNodePermission(this.nodePath);
    if (!usePermission) {
      throw new Error("当前 Node 运行时不支持 --permission 权限沙盒，已拒绝启动微工具会话。");
    }
    const declaredPermissions = new Set<string>(manifest.permissions.filter((p) => MICRO_TOOL_ALLOWED_PERMISSIONS.has(p)));
    const readPaths = new Set<string>([resolvedDir]);
    if (declaredPermissions.has("fs:read")) {
      collectInputPaths(initialInput, readPaths);
      for (const dir of options.allowReadDirs ?? []) {
        const resolved = resolve(dir);
        if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
          try { readPaths.add(realpathSync(resolved)); } catch { readPaths.add(resolved); }
        }
      }
    }
    const writePaths = new Set<string>();
    if (declaredPermissions.has("fs:write")) {
      collectInputPaths(initialInput, writePaths);
      for (const dir of options.allowWriteDirs ?? []) {
        const resolved = resolve(dir);
        if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
          try { writePaths.add(realpathSync(resolved)); } catch { writePaths.add(resolved); }
        }
      }
    }

    const nodeArgs: string[] = ["--max-old-space-size=64", "--permission"];
    for (const dir of readPaths) nodeArgs.push(`--allow-fs-read=${dir}`);
    for (const dir of writePaths) nodeArgs.push(`--allow-fs-write=${dir}`);
    nodeArgs.push("--input-type=module", "-e", A2UI_SESSION_HARNESS);

    const childEnv: Record<string, string> = { NODE_NO_WARNINGS: "1" };
    if (declaredPermissions.has("env:read")) {
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !SECRET_ENV_KEY_RE.test(k)) childEnv[k] = v;
      }
    } else {
      if (process.env.HOME) childEnv.HOME = process.env.HOME;
      if (process.env.LANG) childEnv.LANG = process.env.LANG;
      if (process.env.TZ) childEnv.TZ = process.env.TZ;
    }

    const startedAt = Date.now();
    const child = spawn(this.nodePath, nodeArgs, {
      cwd: resolvedDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const sessionId = randomUUID();
    const session: LiveA2UISession = {
      id: sessionId,
      toolId: tool.id,
      child,
      pending: new Map(),
      lastUsedAt: Date.now(),
      closed: false,
    };

    const failAll = (reason: string) => {
      if (session.closed) return;
      session.closed = true;
      this.sessions.delete(sessionId);
      for (const entry of session.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      session.pending.clear();
    };

    const bootPromise = new Promise<void>((resolveBoot, rejectBoot) => {
      const timer = setTimeout(() => {
        failAll("微工具交互沙盒启动超时。");
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }, 8_000);
      session.pending.set("__boot__", {
        resolve: () => resolveBoot(),
        reject: rejectBoot,
        timer,
      });
    });

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (line.length > MAX_STDOUT_BYTES) return;
      let msg: { id?: string; ok?: boolean; response?: unknown; error?: string };
      try {
        msg = JSON.parse(line) as { id?: string; ok?: boolean; response?: unknown; error?: string };
      } catch {
        return;
      }
      if (!msg.id) return;
      const waiter = session.pending.get(msg.id);
      if (!waiter) return;
      session.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.ok) waiter.resolve(msg.response);
      else waiter.reject(new Error(msg.error || "微工具执行失败。"));
    });

    child.on("error", (err) => failAll(`无法启动微工具沙盒：${err.message}`));
    child.on("exit", (code) => failAll(`微工具交互沙盒已退出（code=${code ?? "null"}）。`));

    this.sessions.set(sessionId, session);
    child.stdin.write(`${JSON.stringify({
      entryPath,
      toolId: tool.id,
      slug: tool.slug,
      permissions: [...declaredPermissions],
    })}\n`);

    await bootPromise;
    const raw = await this.sendRequest(session, { type: "init", input: initialInput });
    const normalized = normalizeA2UIResponse(raw, tool.slug);
    if (!normalized) {
      this.closeSession(sessionId);
      throw new Error(`微工具「${tool.title}」未返回有效的 A2UI 界面描述。`);
    }
    return {
      ...normalized,
      sessionId,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  async dispatchAction(sessionId: string, action: A2UIUserAction): Promise<A2UIResponse> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      throw new Error("微工具交互会话已过期，请重新打开。");
    }
    const startedAt = Date.now();
    const raw = await this.sendRequest(session, { type: "action", action });
    const normalized = normalizeA2UIResponse(raw, action.surfaceId || "main");
    if (!normalized) {
      throw new Error("微工具未返回有效的 A2UI 更新消息。");
    }
    return {
      ...normalized,
      sessionId,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  closeSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closed = true;
    this.sessions.delete(sessionId);
    for (const entry of session.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("微工具交互会话已关闭。"));
    }
    session.pending.clear();
    try {
      session.child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
  }
}
