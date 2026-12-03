import { spawn } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { boundText, MAX_UPLOAD_BYTES, type ToolRegistryInput, type ToolRegistryRecord } from "./protocol.ts";

export const MICRO_TOOL_MANIFEST_FILE = "manifest.json";
export const MICRO_TOOL_ALLOWED_PERMISSIONS = new Set([
  "fs:read",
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
    hasCustomView: Boolean(manifest.view),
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

const HARNESS_CODE = `
import { pathToFileURL } from "node:url";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const entryUrl = pathToFileURL(payload.entryPath).href;
const mod = await import(entryUrl);
const fn = typeof mod.default === "function" ? mod.default : typeof mod.run === "function" ? mod.run : null;
if (!fn) {
  throw new Error("Micro-tool entry must export a default function or named run(input, ctx) function.");
}
const rawResult = await fn(payload.input ?? {}, {
  toolId: payload.toolId,
  slug: payload.slug,
  actor: payload.actor,
});
let output = rawResult;
let artifacts = [];
if (rawResult && typeof rawResult === "object" && !Array.isArray(rawResult) && ("output" in rawResult || "artifacts" in rawResult)) {
  output = "output" in rawResult ? rawResult.output : null;
  artifacts = Array.isArray(rawResult.artifacts) ? rawResult.artifacts : [];
}
process.stdout.write(JSON.stringify({ ok: true, output, artifacts }));
`;

export async function runMicroToolSandbox(
  tool: ToolRegistryRecord,
  input: Record<string, unknown>,
  options: {
    actor?: "human" | "agent";
    timeoutMs?: number;
    nodePath?: string;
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

  const nodePath = options.nodePath ?? process.execPath;
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
  const usePermission = await supportsNodePermission(nodePath);

  const nodeArgs: string[] = ["--max-old-space-size=64"];
  if (usePermission) {
    nodeArgs.push("--permission", `--allow-fs-read=${resolvedDir}`);
  }
  nodeArgs.push("--input-type=module", "-e", HARNESS_CODE);

  const startedAt = Date.now();
  const payload = JSON.stringify({
    entryPath,
    input,
    toolId: tool.id,
    slug: tool.slug,
    actor: options.actor ?? "human",
  });

  return new Promise<MicroToolExecutionOutput>((resolveRun, rejectRun) => {
    const child = spawn(nodePath, nodeArgs, {
      cwd: resolvedDir,
      env: { NODE_NO_WARNINGS: "1" },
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
        const parsed = JSON.parse(rawOut) as { ok?: boolean; output?: unknown; artifacts?: unknown; error?: string };
        if (parsed.error) {
          finish(new Error(parsed.error));
          return;
        }
        const artifacts = validateArtifacts(parsed.artifacts);
        finish(null, { output: parsed.output ?? null, artifacts, durationMs });
      } catch (err) {
        finish(new Error(`微工具返回结果解析失败：${err instanceof Error ? err.message : String(err)}`));
      }
    });

    child.stdin.end(payload);
  });
}

export function buildMicroToolPreviewUrl(packageDir: string, viewRelativePath: string): string {
  return pathToFileURL(join(packageDir, viewRelativePath)).href;
}
