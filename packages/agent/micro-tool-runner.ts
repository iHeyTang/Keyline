import { getDeclaredMicroToolHostApiSpecs, getDeclaredMicroToolRequiredArgs } from "./plugins/plugin-extensions.ts";

// Pass data only. The same wrappers are used in headless tools and A2UI.
function providerMethods() {
  const argsByMethod = new Map(getDeclaredMicroToolRequiredArgs());
  return getDeclaredMicroToolHostApiSpecs().map(({ method }) => ({
    method,
    keys: argsByMethod.get(method) ?? [],
  }));
}
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { applyA2UIMessages, normalizeA2UIResponse, type A2UIEffect, type A2UIResponse, type A2UISurfaceState, type A2UIUserAction } from "./a2ui.ts";
import {
  A2UI_HOST_EFFECT_REQUIRED_PERMISSION,
  validateA2UIResponse,
  type A2UIValidationIssue,
  type A2UIValidationReport,
} from "./a2ui-catalog.ts";
import { parseMaterialInput, type MaterialInput } from "./material-input.ts";
import { parseToolRecommendation, type ToolRecommendation } from "./tool-recommendation.ts";
import { assertAppVersionCompatible } from "./version-compat.ts";
import { wrapCommandWithOsSandbox, type OsSandboxSettings } from "./os-sandbox.ts";
import { resolveExecutable } from "./runtime-adapter.ts";
import { spawnRuntime } from "./runtime-command.ts";
import {
  buildChecksumsDocument,
  createZipArchive,
  extractZipArchive,
  isZipBuffer,
  KTOOL_CHECKSUMS_FILE,
  verifyArchiveChecksums,
  type KtoolChecksumsV1,
  type ZipReadEntry,
  type ZipWriteEntry,
} from "./ktool-zip.ts";
import {
  boundText,
  MAX_UPLOAD_BYTES,
  MICRO_TOOL_TRIGGER_INTENTS,
  type KtoolImportPreview,
  type MicroToolExecPolicy,
  type MicroToolProjectContext,
  type MicroToolTriggerIntent,
  type ToolDataInfo,
  type ToolRegistryInput,
  type ToolRegistryRecord,
} from "./protocol.ts";
import {
  hasElevatedMicroToolPermissions,
  MICRO_TOOL_ALLOWED_PERMISSIONS,
  type MicroToolHostApiBridge,
} from "./micro-tool-host-api.ts";

export { MICRO_TOOL_ALLOWED_PERMISSIONS, type MicroToolHostApiBridge };

export const MICRO_TOOL_MANIFEST_FILE = "manifest.json";
export const MICRO_TOOL_SOURCES_DIR_NAME = "micro-tool-sources";
export const MICRO_TOOL_PACKAGES_DIR_NAME = "micro-tools";
export const MICRO_TOOL_DATA_DIR_NAME = "micro-tools-data";

export interface MicroToolSecretStore {
  get: (slug: string, projectScope: string | undefined, key: string) => Promise<string | null>;
  has: (slug: string, projectScope: string | undefined, key: string) => Promise<boolean>;
  keys: (slug: string, projectScope: string | undefined) => Promise<string[]>;
  delete: (slug: string, projectScope: string | undefined, key: string) => Promise<boolean>;
  purge?: (slug: string, projectScope: string | undefined) => Promise<number>;
}

const SECRET_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MIN_REDACT_SECRET_LEN = 6;

export function validateToolSecretKeyName(raw: unknown): string {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key || key === "__index__" || key.includes("..") || !SECRET_KEY_RE.test(key)) {
    throw new Error("密钥键名无效（需为 1~64 位字母、数字、点、下划线或连字符）。");
  }
  return key;
}

export function createInMemoryToolSecretStore(
  initial?: Record<string, Record<string, string>>,
): MicroToolSecretStore & { setForTest: (slug: string, projectScope: string | undefined, key: string, value: string) => void } {
  const buckets = new Map<string, Map<string, string>>();
  const scopeKey = (slug: string, projectScope: string | undefined) =>
    projectScope ? `${slug}::p::${projectScope}` : slug;
  const ensureBucket = (slug: string, projectScope: string | undefined) => {
    const id = scopeKey(slug, projectScope);
    let b = buckets.get(id);
    if (!b) {
      b = new Map<string, string>();
      buckets.set(id, b);
    }
    return b;
  };
  if (initial) {
    for (const [slug, map] of Object.entries(initial)) {
      const bucket = ensureBucket(slug, undefined);
      for (const [k, v] of Object.entries(map)) {
        if (v) bucket.set(k, v);
      }
    }
  }
  return {
    setForTest(slug, projectScope, key, value) {
      const validKey = validateToolSecretKeyName(key);
      ensureBucket(slug, projectScope).set(validKey, value);
    },
    async get(slug, projectScope, key) {
      const validKey = validateToolSecretKeyName(key);
      return buckets.get(scopeKey(slug, projectScope))?.get(validKey) ?? null;
    },
    async has(slug, projectScope, key) {
      const validKey = validateToolSecretKeyName(key);
      const val = buckets.get(scopeKey(slug, projectScope))?.get(validKey);
      return typeof val === "string" && val.length > 0;
    },
    async keys(slug, projectScope) {
      return [...(buckets.get(scopeKey(slug, projectScope))?.keys() ?? [])].sort();
    },
    async delete(slug, projectScope, key) {
      const validKey = validateToolSecretKeyName(key);
      return buckets.get(scopeKey(slug, projectScope))?.delete(validKey) ?? false;
    },
    async purge(slug, projectScope) {
      const id = scopeKey(slug, projectScope);
      const count = buckets.get(id)?.size ?? 0;
      buckets.delete(id);
      return count;
    },
  };
}

export function redactSecretText(text: string, secrets: ReadonlySet<string>): string {
  if (!text || secrets.size === 0) return text;
  const candidates = [...secrets]
    .filter((s) => s.length >= MIN_REDACT_SECRET_LEN)
    .sort((a, b) => b.length - a.length);
  if (candidates.length === 0) return text;
  let out = text;
  for (const secret of candidates) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export function redactSecretValues<T>(value: T, secrets: ReadonlySet<string>, depth = 0): T {
  if (secrets.size === 0 || depth > 24 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactSecretText(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretValues(item, secrets, depth + 1)) as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactSecretText(k, secrets)] = redactSecretValues(v, secrets, depth + 1);
    }
    return out as T;
  }
  return value;
}

async function handleToolSecretHostRpc(params: {
  method: string;
  request: Record<string, unknown>;
  declaredPermissions: Set<string>;
  slug: string;
  projectScope?: string;
  secretStore?: MicroToolSecretStore;
  loadedSecrets: Set<string>;
}): Promise<unknown> {
  if (!params.declaredPermissions.has("secrets")) {
    throw new Error("此小工具未声明 secrets 权限，禁止访问密钥库。");
  }
  if (!params.secretStore) {
    throw new Error("当前运行环境未挂载系统密钥库。");
  }
  switch (params.method) {
    case "secrets.get": {
      const key = validateToolSecretKeyName(params.request.key);
      const value = await params.secretStore.get(params.slug, params.projectScope, key);
      if (typeof value === "string" && value.length > 0) {
        params.loadedSecrets.add(value);
        const trimmed = value.trim();
        if (trimmed.length >= MIN_REDACT_SECRET_LEN) params.loadedSecrets.add(trimmed);
      }
      return { value: value ?? null };
    }
    case "secrets.has": {
      const key = validateToolSecretKeyName(params.request.key);
      const exists = await params.secretStore.has(params.slug, params.projectScope, key);
      return { exists };
    }
    case "secrets.keys": {
      const keys = await params.secretStore.keys(params.slug, params.projectScope);
      return { keys };
    }
    case "secrets.delete": {
      const key = validateToolSecretKeyName(params.request.key);
      const deleted = await params.secretStore.delete(params.slug, params.projectScope, key);
      return { deleted };
    }
    default:
      throw new Error(`不支持的密钥库宿主方法：${params.method}`);
  }
}

export const DEFAULT_TOOL_DATA_QUOTA_BYTES = 100 * 1024 * 1024; // 100 MiB per tool

const MAX_PACKAGE_FILES = 256;
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_DEPTH = 8;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 256 * 1024;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_EXEC_ARGS = 64;
const MAX_EXEC_ARG_CHARS = 8_192;
const MAX_EXEC_STDIN_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const FORBIDDEN_EXEC_COMMANDS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "csh", "tcsh", "ksh",
  "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta",
  "sudo", "su", "doas", "osascript", "eval", "exec",
]);

function normalizeExecCommandName(cmd: string): string {
  return cmd.trim().toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "");
}

const ALLOWED_OS_VALUES = new Set(["macos", "windows", "linux"]);
const ALLOWED_TRIGGER_INTENTS = new Set<string>(MICRO_TOOL_TRIGGER_INTENTS);

const HOST_EFFECT_REQUIRED_PERMISSION: Record<string, string> = A2UI_HOST_EFFECT_REQUIRED_PERMISSION;

function validateA2UITestRun(
  initRes: A2UIResponse,
  actionResult: A2UIResponse | undefined,
  pushedUpdates: readonly A2UIResponse[],
  declaredPermissions: ReadonlySet<string>,
): A2UIValidationReport {
  const errors: A2UIValidationIssue[] = [];
  const warnings: A2UIValidationIssue[] = [];
  let surface: A2UISurfaceState | null = null;

  const inspect = (res: A2UIResponse, prefix: string) => {
    const existingIds = surface ? new Set(Object.keys(surface.components)) : undefined;
    const report = validateA2UIResponse(res, {
      scope: "panel",
      declaredPermissions,
      existingComponentIds: existingIds,
    });
    for (const issue of report.errors) {
      errors.push({ ...issue, path: `${prefix}.${issue.path}` });
    }
    for (const issue of report.warnings) {
      warnings.push({ ...issue, path: `${prefix}.${issue.path}` });
    }
    surface = applyA2UIMessages(surface, res.messages);
  };

  inspect(initRes, "init");
  if (actionResult) inspect(actionResult, "action");
  for (let i = 0; i < pushedUpdates.length; i += 1) {
    inspect(pushedUpdates[i]!, `update[${i}]`);
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function filterPermittedA2UIEffects(
  effects: readonly A2UIEffect[] | undefined,
  declaredPermissions: ReadonlySet<string>,
): A2UIEffect[] | undefined {
  if (!effects || effects.length === 0) return effects ? [] : undefined;
  const out: A2UIEffect[] = [];
  for (const eff of effects) {
    if (!eff || typeof eff !== "object" || typeof eff.type !== "string") continue;
    const reqPerm = HOST_EFFECT_REQUIRED_PERMISSION[eff.type];
    if (reqPerm && !declaredPermissions.has(reqPerm)) {
      out.push({
        type: "toast",
        tone: "error",
        text: `小工具未声明 ${reqPerm} 权限，宿主已拦截 ${eff.type} 请求。`,
      });
      continue;
    }
    out.push(eff);
  }
  return out;
}

export interface MicroToolManifest {
  materialInput?: MaterialInput;
  recommendation?: ToolRecommendation;
  schemaVersion?: 1 | 2;
  id?: string;
  slug: string;
  title: string;
  description: string;
  version: string;
  author?: string;
  icon?: string;
  keywords?: string[];
  triggers?: MicroToolTriggerIntent[];
  defaultWindowSize?: { width: number; height: number };
  os?: ("macos" | "windows" | "linux")[];
  engines?: { keyline?: string };
  entry: string;
  ui?: "a2ui" | "schema";
  headless?: boolean;
  view?: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  permissions: string[];
  exec?: MicroToolExecPolicy;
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

export interface MicroToolExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

function safeRelativePath(raw: string): boolean {
  if (!raw || raw.length > 240 || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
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

function currentPlatformTag(): "macos" | "windows" | "linux" {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function validateExecPolicy(raw: unknown): MicroToolExecPolicy | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error("小工具 manifest.exec 必须是 JSON 对象。");
  }
  const scripts: string[] = [];
  if (raw.scripts !== undefined) {
    if (!Array.isArray(raw.scripts)) throw new Error("manifest.exec.scripts 必须是数组。");
    for (const item of raw.scripts.slice(0, 16)) {
      if (typeof item !== "string") continue;
      const rel = item.trim();
      if (!rel) continue;
      if (!safeRelativePath(rel)) {
        throw new Error(`manifest.exec.scripts 包含非法相对路径：${rel}`);
      }
      if (!scripts.includes(rel)) scripts.push(rel);
    }
  }
  const commands: string[] = [];
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands)) throw new Error("manifest.exec.commands 必须是数组。");
    for (const item of raw.commands.slice(0, 16)) {
      if (typeof item !== "string") continue;
      const cmd = item.trim();
      if (!cmd) continue;
      if (!SAFE_COMMAND_NAME_RE.test(cmd)) {
        throw new Error(`manifest.exec.commands 仅支持纯命令名，不允许路径或参数：${cmd}`);
      }
      if (FORBIDDEN_EXEC_COMMANDS.has(normalizeExecCommandName(cmd))) {
        throw new Error(`安全策略禁止在 exec.commands 中直接声明通用 Shell 或提权命令：${cmd}（请改用包内脚本并在 exec.scripts 中声明）。`);
      }
      if (!commands.includes(cmd)) commands.push(cmd);
    }
  }
  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    const num = Number(raw.timeoutMs);
    if (!Number.isFinite(num) || num < 1_000 || num > 60_000) {
      throw new Error("manifest.exec.timeoutMs 必须在 1000~60000 毫秒之间。");
    }
    timeoutMs = Math.round(num);
  }
  if (scripts.length === 0 && commands.length === 0 && timeoutMs === undefined) {
    return undefined;
  }
  return {
    ...(scripts.length > 0 ? { scripts } : {}),
    ...(commands.length > 0 ? { commands } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function validateMicroToolManifest(raw: unknown): MicroToolManifest {
  if (!isPlainObject(raw)) {
    throw new Error("小工具 manifest.json 必须是 JSON 对象。");
  }
  const slug = String(raw.slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new Error("小工具 slug 仅支持小写字母、数字、点、下划线和连字符（1~64 字符）。");
  }
  const title = String(raw.title ?? "").trim();
  if (!title || title.length > 120) {
    throw new Error("小工具 title 不能为空且不能超过 120 字符。");
  }
  const description = typeof raw.description === "string" ? boundText(raw.description.trim(), 500) : "";
  const version = typeof raw.version === "string" && raw.version.trim()
    ? boundText(raw.version.trim(), 32)
    : "1.0.0";
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    throw new Error(
      `小工具「${title}」需要更新版本的 Keyline（不支持 schemaVersion: ${String(raw.schemaVersion)}，当前最高支持 v2），请先升级 Keyline 后再导入。`,
    );
  }
  const schemaVersion: 1 | 2 | undefined = raw.schemaVersion === 2
    ? 2
    : raw.schemaVersion === 1
      ? 1
      : undefined;

  let author: string | undefined;
  if (typeof raw.author === "string" && raw.author.trim()) {
    author = boundText(raw.author.trim(), 120);
  } else if (isPlainObject(raw.author) && typeof raw.author.name === "string" && raw.author.name.trim()) {
    author = boundText(raw.author.name.trim(), 120);
  }

  let icon: string | undefined;
  if (typeof raw.icon === "string" && raw.icon.trim()) {
    const candidate = raw.icon.trim();
    if (!safeRelativePath(candidate) || !/\.(?:png|svg|webp|jpg|jpeg)$/i.test(candidate)) {
      throw new Error("小工具 icon 必须是包内相对 .png/.svg/.webp/.jpg 路径。");
    }
    icon = candidate;
  }

  let keywords: string[] | undefined;
  if (Array.isArray(raw.keywords)) {
    const list = [...new Set(
      raw.keywords
        .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        .map((k) => boundText(k.trim(), 40)),
    )].slice(0, 16);
    if (list.length > 0) keywords = list;
  }

  let triggers: MicroToolTriggerIntent[] | undefined;
  if (Array.isArray(raw.triggers)) {
    const list = [...new Set(
      raw.triggers
        .filter((t): t is string => typeof t === "string" && ALLOWED_TRIGGER_INTENTS.has(t.trim().toLowerCase()))
        .map((t) => t.trim().toLowerCase() as MicroToolTriggerIntent),
    )].slice(0, 10);
    if (list.length > 0) triggers = list;
  }

  let defaultWindowSize: { width: number; height: number } | undefined;
  if (isPlainObject(raw.defaultWindowSize)) {
    const w = Number(raw.defaultWindowSize.width);
    const h = Number(raw.defaultWindowSize.height);
    if (Number.isFinite(w) && Number.isFinite(h)) {
      defaultWindowSize = {
        width: Math.max(480, Math.min(1600, Math.round(w))),
        height: Math.max(360, Math.min(1200, Math.round(h))),
      };
    }
  }

  let os: ("macos" | "windows" | "linux")[] | undefined;
  if (Array.isArray(raw.os)) {
    const list: ("macos" | "windows" | "linux")[] = [];
    for (const item of raw.os) {
      if (typeof item !== "string") continue;
      const tag = item.trim().toLowerCase();
      if (!ALLOWED_OS_VALUES.has(tag)) {
        throw new Error(`小工具 manifest.os 包含不支持的平台：${item}`);
      }
      const typed = tag as "macos" | "windows" | "linux";
      if (!list.includes(typed)) list.push(typed);
    }
    if (list.length > 0) os = list;
  }

  let engines: { keyline?: string } | undefined;
  if (isPlainObject(raw.engines) && typeof raw.engines.keyline === "string" && raw.engines.keyline.trim()) {
    engines = { keyline: boundText(raw.engines.keyline.trim(), 32) };
  }
  const minAppVersion = typeof raw.minAppVersion === "string" && raw.minAppVersion.trim()
    ? boundText(raw.minAppVersion.trim(), 32)
    : undefined;
  assertAppVersionCompatible({
    minAppVersion,
    enginesKeyline: engines?.keyline,
    itemLabel: title,
  });

  const entry = typeof raw.entry === "string" && raw.entry.trim() ? raw.entry.trim() : "command.mjs";
  if (!safeRelativePath(entry) || !/\.(?:mjs|js|cjs)$/i.test(entry)) {
    throw new Error("小工具 entry 必须是包内相对 .mjs/.js 路径。");
  }
  const ui = raw.ui === "a2ui" || raw.ui === "schema" ? raw.ui : undefined;
  const recommendation = parseToolRecommendation(raw.recommendation);
  if (raw.recommendation !== undefined && !recommendation) {
    throw new Error("请在 recommendation.intents 填写适用场景，可在 exclude 填写排除项。每组最多 24 条，每条 2–80 个字符。");
  }
  const materialInput = parseMaterialInput(raw.materialInput);
  if (raw.materialInput !== undefined && (!materialInput || ui !== "a2ui" || schemaVersion !== 2)) {
    throw new Error("materialInput 仅适用于 v2 A2UI 小工具。请检查文件类型和数量范围（1–32）。");
  }
  const view = typeof raw.view === "string" && raw.view.trim() ? raw.view.trim() : undefined;
  if (view && (!safeRelativePath(view) || !/\.html$/i.test(view))) {
    throw new Error("小工具 view 必须是包内相对 .html 路径。");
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
      throw new Error(`小工具声明了不支持的权限：${perm}`);
    }
    if (!permissions.includes(perm)) permissions.push(perm);
  }
  const exec = validateExecPolicy(raw.exec);
  const id = typeof raw.id === "string" && raw.id.trim()
    ? boundText(raw.id.trim(), 100)
    : `tool:${slug}`;

  return {
    ...(schemaVersion ? { schemaVersion } : {}),
    ...(materialInput ? { materialInput } : {}),
    ...(recommendation ? { recommendation } : {}),
    id,
    slug,
    title,
    description,
    version,
    ...(author ? { author } : {}),
    ...(icon ? { icon } : {}),
    ...(keywords ? { keywords } : {}),
    ...(triggers ? { triggers } : {}),
    ...(defaultWindowSize ? { defaultWindowSize } : {}),
    ...(os ? { os } : {}),
    ...(engines ? { engines } : {}),
    entry,
    ...(ui ? { ui } : {}),
    ...(raw.headless === false ? { headless:false } : {}),
    ...(view ? { view } : {}),
    inputSchema,
    outputSchema,
    permissions,
    ...(exec ? { exec } : {}),
    ...(typeof raw.showInLauncher === "boolean" ? { showInLauncher: raw.showInLauncher } : {}),
  };
}

const LOCAL_IGNORED_PACKAGE_ENTRIES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  ".git",
  ".svn",
  ".hg",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
]);

function shouldCopyPackageEntry(rootDir: string, srcPath: string): boolean {
  if (srcPath === rootDir) return true;
  const rel = srcPath.startsWith(rootDir + sep) ? srcPath.slice(rootDir.length + 1) : srcPath;
  const segments = rel.split(sep).filter(Boolean);
  return !segments.some((seg) => LOCAL_IGNORED_PACKAGE_ENTRIES.has(seg));
}

function inspectPackageDirectory(dir: string) {
  const stats = { files: 0, bytes: 0 };
  const walk = (current: string, depth: number) => {
    if (depth > MAX_PACKAGE_DEPTH) {
      throw new Error(`小工具包目录层级过深（最多 ${MAX_PACKAGE_DEPTH} 层）。`);
    }
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (LOCAL_IGNORED_PACKAGE_ENTRIES.has(name)) continue;
      const fullPath = join(current, name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`安全校验失败：小工具包不允许包含符号链接（${name}）。`);
      }
      if (stat.isDirectory()) {
        if (name === "node_modules") {
          throw new Error("小工具包不允许包含 node_modules 目录（仅允许零外部依赖）。");
        }
        walk(fullPath, depth + 1);
      } else if (stat.isFile()) {
        if (stat.size > MAX_SINGLE_FILE_BYTES) {
          throw new Error(`小工具包单文件 ${name} 超出 16 MiB 上限。`);
        }
        stats.files += 1;
        stats.bytes += stat.size;
        if (stats.files > MAX_PACKAGE_FILES) {
          throw new Error(`小工具包文件数量超出上限（最多 ${MAX_PACKAGE_FILES} 个）。`);
        }
        if (stats.bytes > MAX_PACKAGE_BYTES) {
          throw new Error("小工具包总大小超出 32 MiB 上限。");
        }
      } else {
        throw new Error(`小工具包包含不支持的文件类型：${name}`);
      }
    }
  };
  walk(dir, 0);
  return stats;
}

export function readMicroToolManifest(packageDir: string): MicroToolManifest {
  const manifestPath = join(packageDir, MICRO_TOOL_MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new Error(`小工具目录缺少 ${MICRO_TOOL_MANIFEST_FILE}。`);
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
    throw new Error(`小工具缺少入口脚本：${manifest.entry}`);
  }
  for (const relScript of manifest.exec?.scripts ?? []) {
    const scriptPath = join(packageDir, relScript);
    if (!existsSync(scriptPath) || lstatSync(scriptPath).isSymbolicLink() || !lstatSync(scriptPath).isFile()) {
      throw new Error(`小工具声明的可执行脚本不存在：${relScript}`);
    }
  }
  return manifest;
}

export function readMicroToolIconDataUrl(packageDir: string, manifest?: MicroToolManifest): string | undefined {
  try {
    const m = manifest ?? readMicroToolManifest(packageDir);
    const candidates = m.icon ? [m.icon] : ["icon.png", "icon.svg", "icon.webp"];
    for (const rel of candidates) {
      if (!safeRelativePath(rel)) continue;
      const full = join(packageDir, rel);
      if (!existsSync(full)) continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_ICON_BYTES) continue;
      const ext = extname(rel).toLowerCase();
      const mime = ext === ".svg"
        ? "image/svg+xml"
        : ext === ".webp"
          ? "image/webp"
          : ext === ".jpg" || ext === ".jpeg"
            ? "image/jpeg"
            : "image/png";
      return `data:${mime};base64,${readFileSync(full).toString("base64")}`;
    }
  } catch {
    // ignore invalid/missing icon
  }
  return undefined;
}

/* ============================================================================
 * Host-Managed Custom Tool Source Directory (<keylineDataDir>/micro-tool-sources/<slug>)
 * ============================================================================ */

export function ensureToolSourcesRoot(dataDir: string): string {
  const root = join(dataDir, MICRO_TOOL_SOURCES_DIR_NAME);
  mkdirSync(root, { recursive: true });
  return realpathSync(root);
}

export function resolveToolSourceDir(rootSourcesDir: string, slug: string): string {
  const cleanSlug = String(slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(cleanSlug)) {
    throw new Error(`无效的小工具源码目录标识：${slug}`);
  }
  mkdirSync(rootSourcesDir, { recursive: true });
  const resolvedRoot = realpathSync(rootSourcesDir);
  const target = resolve(resolvedRoot, cleanSlug);
  if (!target.startsWith(resolvedRoot + sep)) {
    throw new Error("小工具源码路径越界。");
  }
  return target;
}

export function ensureToolSourceDir(rootSourcesDir: string, slug: string): string {
  const target = resolveToolSourceDir(rootSourcesDir, slug);
  mkdirSync(target, { recursive: true });
  return realpathSync(target);
}

/* ============================================================================
 * Host-Managed Persistent Data Container (<keylineDataDir>/micro-tools-data/<slug>)
 * ============================================================================ */

function safeProjectScopeKey(projectScopeId?: string | null): string | undefined {
  const raw = typeof projectScopeId === "string" ? projectScopeId.trim() : "";
  if (!raw) return undefined;
  const key = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "").slice(0, 80);
  if (!key || key === "." || key === "..") {
    throw new Error(`无效的项目数据隔离标识：${projectScopeId}`);
  }
  return key;
}

export function resolveToolDataDir(rootDataDir: string, slug: string, projectScopeId?: string | null): string {
  const cleanSlug = String(slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(cleanSlug)) {
    throw new Error(`无效的小工具数据目录标识：${slug}`);
  }
  mkdirSync(rootDataDir, { recursive: true });
  const resolvedRoot = realpathSync(rootDataDir);
  const baseTarget = resolve(resolvedRoot, cleanSlug);
  if (!baseTarget.startsWith(resolvedRoot + sep)) {
    throw new Error("小工具持久化数据路径越界。");
  }
  const scopeKey = safeProjectScopeKey(projectScopeId);
  if (!scopeKey) return baseTarget;
  const scopedTarget = resolve(baseTarget, "projects", scopeKey);
  if (!scopedTarget.startsWith(baseTarget + sep)) {
    throw new Error("项目隔离数据路径越界。");
  }
  return scopedTarget;
}

export function ensureToolDataDir(rootDataDir: string, slug: string, projectScopeId?: string | null): string {
  const target = resolveToolDataDir(rootDataDir, slug, projectScopeId);
  mkdirSync(target, { recursive: true });
  return realpathSync(target);
}

export function inspectToolDataDir(
  rootDataDir: string,
  toolId: string,
  slug: string,
  projectScopeId?: string | null,
): ToolDataInfo {
  const dataDir = resolveToolDataDir(rootDataDir, slug, projectScopeId);
  if (!existsSync(dataDir)) {
    return {
      toolId,
      slug,
      dataDir,
      exists: false,
      bytes: 0,
      fileCount: 0,
      quotaBytes: DEFAULT_TOOL_DATA_QUOTA_BYTES,
    };
  }
  let bytes = 0;
  let fileCount = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 16) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile()) {
        fileCount += 1;
        bytes += st.size;
      }
    }
  };
  walk(dataDir, 0);
  return {
    toolId,
    slug,
    dataDir,
    exists: true,
    bytes,
    fileCount,
    quotaBytes: DEFAULT_TOOL_DATA_QUOTA_BYTES,
  };
}

export function clearToolDataDir(
  rootDataDir: string,
  toolId: string,
  slug: string,
  projectScopeId?: string | null,
): ToolDataInfo {
  const dataDir = resolveToolDataDir(rootDataDir, slug, projectScopeId);
  if (existsSync(dataDir)) {
    rmSync(dataDir, { recursive: true, force: true });
  }
  return {
    toolId,
    slug,
    dataDir,
    exists: false,
    bytes: 0,
    fileCount: 0,
    quotaBytes: DEFAULT_TOOL_DATA_QUOTA_BYTES,
  };
}

export function removeToolPackageDir(rootToolsDir: string, slug: string): boolean {
  const cleanSlug = String(slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(cleanSlug) || !existsSync(rootToolsDir)) return false;
  const resolvedRoot = realpathSync(rootToolsDir);
  const target = resolve(resolvedRoot, cleanSlug);
  if (!target.startsWith(resolvedRoot + sep) || !existsSync(target)) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

/* ============================================================================
 * Package Import / Export / Pre-install Inspection (.ktool ZIP v2 + JSON v1)
 * ============================================================================ */

const ASYNC_A2UI_INIT_RE = /^\s*export\s+async\s+function\s+(?:init|onInit|render)\b|^\s*export\s+const\s+(?:init|onInit|render)\s*=\s*async\b/m;

function assertSyncA2UIEntrySource(packageDir: string, manifest: MicroToolManifest): void {
  if (manifest.ui !== "a2ui") return;
  const entryPath = join(packageDir, manifest.entry);
  if (!existsSync(entryPath)) return;
  const code = readFileSync(entryPath, "utf8");
  if (ASYNC_A2UI_INIT_RE.test(code)) {
    throw new Error("A2UI 小工具的 init / render 必须是同步函数（禁止使用 async）：请先同步返回缓存或首屏占位，再在后台异步加载数据并通过 ctx.update() 推送更新。");
  }
}

export function importMicroToolPackage(
  sourceDir: string,
  rootToolsDir: string,
  sourceKind: "community_package" | "agent_authored" = "community_package",
  authorAgentId?: string,
  options?: { sourceRef?: string | null },
): ToolRegistryInput {
  const trimmed = sourceDir.trim();
  if (!trimmed || !existsSync(trimmed)) {
    throw new Error("所选小工具文件夹不存在。");
  }
  const rootStat = lstatSync(trimmed);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("请选择普通本地文件夹（不支持符号链接）。");
  }
  const resolvedSource = realpathSync(trimmed);
  inspectPackageDirectory(resolvedSource);
  const manifest = readMicroToolManifest(resolvedSource);
  assertSyncA2UIEntrySource(resolvedSource, manifest);

  if (manifest.os && manifest.os.length > 0 && !manifest.os.includes(currentPlatformTag())) {
    throw new Error(`该插件仅支持 ${manifest.os.join(" / ")}，与当前系统不兼容。`);
  }

  mkdirSync(rootToolsDir, { recursive: true });
  const resolvedRoot = realpathSync(rootToolsDir);
  const destDir = resolve(resolvedRoot, manifest.slug);
  if (!destDir.startsWith(resolvedRoot + sep)) {
    throw new Error("小工具目标路径校验失败。");
  }

  // Atomically replace code slot ONLY — host-managed micro-tools-data/<slug> stays untouched across upgrades.
  if (destDir !== resolvedSource) {
    rmSync(destDir, { recursive: true, force: true });
    cpSync(resolvedSource, destDir, {
      recursive: true,
      dereference: false,
      filter: (src) => shouldCopyPackageEntry(resolvedSource, src),
    });
  }

  const resolvedSourceRef = options && "sourceRef" in options
    ? (options.sourceRef ?? undefined)
    : resolvedSource;

  return {
    id: manifest.id,
    slug: manifest.slug,
    title: manifest.title,
    description: manifest.description,
    sourceKind,
    version: manifest.version,
    ...(authorAgentId ? { authorAgentId } : {}),
    ...(resolvedSourceRef ? { sourceRef: resolvedSourceRef } : {}),
    packageDir: destDir,
    hasCustomView: Boolean(manifest.ui === "a2ui" || manifest.view),
    ...(manifest.ui ? { uiKind: manifest.ui } : {}),
    ...(manifest.keywords ? { keywords: manifest.keywords } : {}),
    ...(manifest.triggers ? { triggers: manifest.triggers } : {}),
    materialInput: manifest.materialInput,
    recommendation: manifest.recommendation,
    ...(manifest.defaultWindowSize ? { defaultWindowSize: manifest.defaultWindowSize } : {}),
    inputSchema: manifest.inputSchema,
    outputSchema: manifest.outputSchema,
    permissions: manifest.permissions,
    showInLauncher: manifest.showInLauncher ?? true,
    enabled: true,
  };
}

function unwrapSingleRootFolder(entries: ZipReadEntry[]): ZipReadEntry[] {
  if (entries.some((e) => e.name === MICRO_TOOL_MANIFEST_FILE)) {
    return entries;
  }
  if (entries.length === 0) return entries;
  const firstSlash = entries[0]!.name.indexOf("/");
  if (firstSlash <= 0) return entries;
  const prefix = entries[0]!.name.slice(0, firstSlash + 1);
  if (!entries.every((e) => e.name.startsWith(prefix) && e.name.length > prefix.length)) {
    return entries;
  }
  const stripped = entries.map((e) => ({
    ...e,
    name: e.name.slice(prefix.length),
  }));
  return stripped.some((e) => e.name === MICRO_TOOL_MANIFEST_FILE) ? stripped : entries;
}

function stageZipEntriesToDir(rawBuffer: Buffer): {
  stagingDir: string;
  manifest: MicroToolManifest;
  fileCount: number;
  totalBytes: number;
  hasChecksums: boolean;
  checksumVerified: boolean;
} {
  if (rawBuffer.length === 0 || rawBuffer.length > MAX_PACKAGE_BYTES) {
    throw new Error("导入的 .ktool 文件为空或超出 32 MiB 大小限制。");
  }
  const rawEntries = extractZipArchive(rawBuffer, {
    maxFiles: MAX_PACKAGE_FILES,
    maxTotalBytes: MAX_PACKAGE_BYTES,
    maxSingleFileBytes: MAX_SINGLE_FILE_BYTES,
  });
  const entries = unwrapSingleRootFolder(rawEntries);
  if (entries.length === 0) {
    throw new Error(".ktool 压缩包为空。");
  }

  for (const entry of entries) {
    if (!safeRelativePath(entry.name)) {
      throw new Error(`安全校验失败：.ktool 包内包含非法文件路径 ${entry.name}`);
    }
    const segs = entry.name.split("/");
    if (segs.includes("node_modules") || segs.includes(".git")) {
      throw new Error(`小工具包不允许包含 ${segs.includes("node_modules") ? "node_modules" : ".git"} 目录。`);
    }
  }

  const checksumResult = verifyArchiveChecksums(entries);

  const stagingDir = mkdtempSync(join(tmpdir(), "keyline-ktool-zip-"));
  let totalBytes = 0;
  try {
    for (const entry of entries) {
      if (entry.name === KTOOL_CHECKSUMS_FILE) continue;
      const targetPath = resolve(stagingDir, entry.name);
      if (!targetPath.startsWith(resolve(stagingDir) + sep)) {
        throw new Error(`安全校验失败：路径越界 ${entry.name}`);
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, entry.data);
      if (entry.executable && process.platform !== "win32") {
        try { chmodSync(targetPath, 0o755); } catch { /* ignore */ }
      }
      totalBytes += entry.data.length;
    }
    const manifest = readMicroToolManifest(stagingDir);
    const fileCount = entries.filter((e) => e.name !== KTOOL_CHECKSUMS_FILE).length;
    return {
      stagingDir,
      manifest,
      fileCount,
      totalBytes,
      hasChecksums: checksumResult.hasChecksums,
      checksumVerified: checksumResult.verified,
    };
  } catch (err) {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function stageLegacyJsonBundleToDir(rawJson: string): {
  stagingDir: string;
  manifest: MicroToolManifest;
  fileCount: number;
  totalBytes: number;
} {
  if (!rawJson || Buffer.byteLength(rawJson, "utf8") > MAX_PACKAGE_BYTES) {
    throw new Error("导入的 .ktool 文件为空或超出大小限制。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("导入内容既不是有效的 .ktool (ZIP) 压缩包，也不是合法的 JSON 格式。");
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.manifest) || !isPlainObject(parsed.files)) {
    throw new Error(".ktool 包格式无效：缺少 manifest 或 files 字段。");
  }
  const manifest = validateMicroToolManifest(parsed.manifest);
  const rawFiles = parsed.files as Record<string, unknown>;
  const fileEntries = Object.entries(rawFiles);
  if (fileEntries.length === 0 || fileEntries.length > MAX_PACKAGE_FILES) {
    throw new Error(".ktool 包文件数量无效。");
  }
  if (typeof rawFiles[manifest.entry] !== "string") {
    throw new Error(`.ktool 包缺少入口脚本：${manifest.entry}`);
  }

  const stagingDir = mkdtempSync(join(tmpdir(), "keyline-ktool-json-"));
  try {
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
    writeFileSync(join(stagingDir, MICRO_TOOL_MANIFEST_FILE), manifestBytes);
    let totalBytes = manifestBytes.length;
    for (const [relPath, content] of fileEntries) {
      if (!safeRelativePath(relPath) || typeof content !== "string") {
        throw new Error(`安全校验失败：非法包内文件路径 ${relPath}`);
      }
      const buf = Buffer.from(content, "utf8");
      totalBytes += buf.length;
      if (totalBytes > MAX_PACKAGE_BYTES) {
        throw new Error(".ktool 包内容超出 32 MiB 上限。");
      }
      const targetPath = resolve(stagingDir, relPath);
      if (!targetPath.startsWith(resolve(stagingDir) + sep)) {
        throw new Error(`安全校验失败：路径越界 ${relPath}`);
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, buf);
    }
    const verifiedManifest = readMicroToolManifest(stagingDir);
    return {
      stagingDir,
      manifest: verifiedManifest,
      fileCount: fileEntries.length + 1,
      totalBytes,
    };
  } catch (err) {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export interface KtoolBundleV1 {
  format: "keyline.ktool.v1";
  exportedAt: string;
  manifest: MicroToolManifest;
  files: Record<string, string>;
}

export interface ExportedKtoolPackage {
  format: "keyline.ktool.v2";
  filename: string;
  archiveBuffer: Buffer;
  archiveBase64: string;
  manifest: MicroToolManifest;
  checksums: KtoolChecksumsV1;
  fileCount: number;
  sizeBytes: number;
}

/**
 * Export a micro-tool's code package directory into a standard `.ktool` ZIP archive
 * containing `manifest.json`, all package files (including binary icons/assets and
 * executable script modes), and a generated SHA-256 `checksums.json`.
 * Never includes host-managed persistent data (`micro-tools-data/<slug>`).
 */
export function exportMicroToolPackage(tool: ToolRegistryRecord): ExportedKtoolPackage {
  if (!tool.packageDir || !existsSync(tool.packageDir)) {
    throw new Error(`小工具「${tool.title}」没有可导出的本地包目录。`);
  }
  const resolvedDir = realpathSync(tool.packageDir);
  inspectPackageDirectory(resolvedDir);
  const manifest = readMicroToolManifest(resolvedDir);

  const zipEntries: ZipWriteEntry[] = [];
  const collect = (dir: string, prefix: string, depth: number) => {
    if (depth > MAX_PACKAGE_DEPTH) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (LOCAL_IGNORED_PACKAGE_ENTRIES.has(entry.name) || entry.name === KTOOL_CHECKSUMS_FILE) continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (st.isDirectory()) {
        if (entry.name === "node_modules") continue;
        collect(full, rel, depth + 1);
      } else if (st.isFile() && safeRelativePath(rel) && st.size <= MAX_SINGLE_FILE_BYTES) {
        zipEntries.push({
          name: rel,
          data: readFileSync(full),
          mode: st.mode & 0o777,
          mtime: st.mtime,
        });
      }
    }
  };
  collect(resolvedDir, "", 0);

  const checksums = buildChecksumsDocument(zipEntries);
  zipEntries.push({
    name: KTOOL_CHECKSUMS_FILE,
    data: Buffer.from(`${JSON.stringify(checksums, null, 2)}\n`, "utf8"),
    mode: 0o644,
  });

  const archiveBuffer = createZipArchive(zipEntries);
  return {
    format: "keyline.ktool.v2",
    filename: `${manifest.slug}.ktool`,
    archiveBuffer,
    archiveBase64: archiveBuffer.toString("base64"),
    manifest,
    checksums,
    fileCount: zipEntries.length - 1, // excluding checksums.json
    sizeBytes: archiveBuffer.length,
  };
}

export function importMicroToolBundleJson(
  rawJson: string,
  rootToolsDir: string,
  sourceKind: "community_package" | "agent_authored" = "community_package",
  authorAgentId?: string,
): ToolRegistryInput {
  const staged = stageLegacyJsonBundleToDir(rawJson);
  try {
    return importMicroToolPackage(staged.stagingDir, rootToolsDir, sourceKind, authorAgentId, { sourceRef: null });
  } finally {
    try { rmSync(staged.stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function importMicroToolArchive(
  raw: Buffer | string,
  rootToolsDir: string,
  sourceKind: "community_package" | "agent_authored" = "community_package",
  authorAgentId?: string,
): ToolRegistryInput {
  const buffer = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  if (isZipBuffer(buffer)) {
    const staged = stageZipEntriesToDir(buffer);
    try {
      return importMicroToolPackage(staged.stagingDir, rootToolsDir, sourceKind, authorAgentId, { sourceRef: null });
    } finally {
      try { rmSync(staged.stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  return importMicroToolBundleJson(text, rootToolsDir, sourceKind, authorAgentId);
}

function buildImportPreview(params: {
  format: "ktool-zip-v2" | "ktool-json-v1" | "directory";
  manifest: MicroToolManifest;
  packageDir: string;
  fileCount: number;
  totalBytes: number;
  hasChecksums: boolean;
  checksumVerified: boolean;
  existingTools?: ToolRegistryRecord[];
}): KtoolImportPreview {
  const { manifest, existingTools = [] } = params;
  assertSyncA2UIEntrySource(params.packageDir, manifest);
  if (manifest.os && manifest.os.length > 0 && !manifest.os.includes(currentPlatformTag())) {
    throw new Error(`该插件仅支持 ${manifest.os.join(" / ")}，与当前系统不兼容。`);
  }
  const existing = existingTools.find(
    (t) => t.id === (manifest.id ?? `tool:${manifest.slug}`) || t.slug === manifest.slug,
  );
  if (existing && existing.sourceKind === "builtin") {
    throw new Error(`标识「${manifest.slug}」与 Keyline 内置工具冲突，无法覆盖。`);
  }
  const perms = new Set(manifest.permissions);
  const riskLevel: "standard" | "elevated" = hasElevatedMicroToolPermissions(perms)
    ? "elevated"
    : "standard";
  const iconDataUrl = readMicroToolIconDataUrl(params.packageDir, manifest);
  return {
    format: params.format,
    id: manifest.id ?? `tool:${manifest.slug}`,
    slug: manifest.slug,
    title: manifest.title,
    description: manifest.description,
    version: manifest.version,
    ...(manifest.author ? { author: manifest.author } : {}),
    ...(manifest.ui ? { ui: manifest.ui } : {}),
    ...(manifest.materialInput ? { materialInput: manifest.materialInput } : {}),
    ...(manifest.recommendation ? { recommendation: manifest.recommendation } : {}),
    ...(manifest.headless === false ? { headless:false } : {}),
    entry: manifest.entry,
    permissions: manifest.permissions,
    ...(manifest.exec ? { exec: manifest.exec } : {}),
    ...(manifest.os ? { os: manifest.os } : {}),
    ...(manifest.keywords ? { keywords: manifest.keywords } : {}),
    fileCount: params.fileCount,
    totalBytes: params.totalBytes,
    hasChecksums: params.hasChecksums,
    checksumVerified: params.checksumVerified,
    ...(iconDataUrl ? { iconDataUrl } : {}),
    isUpgrade: Boolean(existing),
    ...(existing ? { existingVersion: existing.version } : {}),
    riskLevel,
  };
}

export function inspectMicroToolImport(
  source: { kind: "archive"; data: Buffer } | { kind: "directory"; sourceDir: string },
  existingTools: ToolRegistryRecord[] = [],
): KtoolImportPreview {
  if (source.kind === "directory") {
    const trimmed = source.sourceDir.trim();
    if (!trimmed || !existsSync(trimmed)) {
      throw new Error("所选小工具文件夹不存在。");
    }
    const rootStat = lstatSync(trimmed);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error("请选择普通本地文件夹（不支持符号链接）。");
    }
    const resolved = realpathSync(trimmed);
    const stats = inspectPackageDirectory(resolved);
    const manifest = readMicroToolManifest(resolved);
    return buildImportPreview({
      format: "directory",
      manifest,
      packageDir: resolved,
      fileCount: stats.files,
      totalBytes: stats.bytes,
      hasChecksums: false,
      checksumVerified: false,
      existingTools,
    });
  }

  const buffer = source.data;
  if (isZipBuffer(buffer)) {
    const staged = stageZipEntriesToDir(buffer);
    try {
      return buildImportPreview({
        format: "ktool-zip-v2",
        manifest: staged.manifest,
        packageDir: staged.stagingDir,
        fileCount: staged.fileCount,
        totalBytes: staged.totalBytes,
        hasChecksums: staged.hasChecksums,
        checksumVerified: staged.checksumVerified,
        existingTools,
      });
    } finally {
      try { rmSync(staged.stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const staged = stageLegacyJsonBundleToDir(buffer.toString("utf8"));
  try {
    return buildImportPreview({
      format: "ktool-json-v1",
      manifest: staged.manifest,
      packageDir: staged.stagingDir,
      fileCount: staged.fileCount,
      totalBytes: staged.totalBytes,
      hasChecksums: false,
      checksumVerified: false,
      existingTools,
    });
  } finally {
    try { rmSync(staged.stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/* ============================================================================
 * Sandbox Permission Probes, Sensitive Path Guards & Host-Brokered ctx.exec
 * ============================================================================ */

let cachedSupportsPermission: boolean | null = null;

function supportsNodePermission(nodePath: string): Promise<boolean> {
  if (cachedSupportsPermission !== null && nodePath === process.execPath) {
    return Promise.resolve(cachedSupportsPermission);
  }
  return new Promise((resolveSupport) => {
    const probe = spawn(nodePath, ["--permission", "-e", "process.exit(0)"], {
      env: { NODE_NO_WARNINGS: "1" },
      stdio: "ignore",
      windowsHide: true,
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
  if (!Array.isArray(raw)) throw new Error("小工具返回的 artifacts 必须是数组。");
  if (raw.length > 4) throw new Error("小工具单次最多返回 4 个产物。");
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
      throw new Error("小工具返回的产物总大小超过 8 MiB 上限。");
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
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 24)) {
      // User-selected material and the original question are content, not path grants.
      if (key !== "keylineMaterials" && key !== "keylineQuestion") collectInputPaths(item, out, depth + 1);
    }
  }
}

function buildSanitizedChildEnv(
  declaredPermissions: Set<string>,
  extras: Record<string, string | undefined> = {},
  includePath = false,
): Record<string, string> {
  const childEnv: Record<string, string> = { NODE_NO_WARNINGS: "1" };
  if (declaredPermissions.has("env:read")) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !SECRET_ENV_KEY_RE.test(k)) {
        childEnv[k] = v;
      }
    }
  } else {
    const basicKeys = includePath
      ? ["PATH", "HOME", "USERPROFILE", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "SystemRoot"]
      : ["HOME", "USERPROFILE", "LANG", "TZ"];
    for (const key of basicKeys) {
      if (process.env[key]) childEnv[key] = process.env[key]!;
    }
  }
  for (const [k, v] of Object.entries(extras)) {
    if (v !== undefined) childEnv[k] = v;
  }
  return childEnv;
}

function buildProjectEnvVars(projectContext?: MicroToolProjectContext): Record<string, string | undefined> {
  if (!projectContext) return {};
  return {
    KEYLINE_PROJECT_ID: projectContext.id,
    KEYLINE_PROJECT_NAME: projectContext.name,
    ...(projectContext.defaultCwd ? { KEYLINE_PROJECT_CWD: projectContext.defaultCwd } : {}),
    ...(projectContext.wikiDir ? { KEYLINE_PROJECT_WIKI_DIR: projectContext.wikiDir } : {}),
  };
}

function collectProjectReadDirs(projectContext?: MicroToolProjectContext): string[] {
  if (!projectContext) return [];
  const dirs: string[] = [];
  if (projectContext.defaultCwd?.trim()) dirs.push(projectContext.defaultCwd.trim());
  if (projectContext.wikiDir?.trim()) dirs.push(projectContext.wikiDir.trim());
  for (const ref of projectContext.referencePaths ?? []) {
    if (typeof ref === "string" && ref.trim()) dirs.push(ref.trim());
  }
  return dirs;
}

function collectProjectWriteDirs(projectContext?: MicroToolProjectContext): string[] {
  if (!projectContext?.defaultCwd?.trim()) return [];
  return [projectContext.defaultCwd.trim()];
}

/**
 * Host-brokered execution for `ctx.exec(...)`.
 * Sandboxed JS NEVER gets `--allow-child-process`; all script/CLI invocations are
 * validated against `manifest.permissions` (`process:exec`) and `manifest.exec` whitelist here.
 */
async function executeWhitelistedToolCommand(params: {
  manifest: MicroToolManifest;
  declaredPermissions: Set<string>;
  resolvedPackageDir: string;
  toolDataDir?: string;
  nodePath: string;
  projectContext?: MicroToolProjectContext;
  request: {
    target?: unknown;
    args?: unknown;
    stdin?: unknown;
    cwd?: unknown;
    timeoutMs?: unknown;
  };
}): Promise<MicroToolExecResult> {
  const { manifest, declaredPermissions, resolvedPackageDir, toolDataDir, nodePath, projectContext, request } = params;
  if (!declaredPermissions.has("process:exec")) {
    throw new Error("此插件未声明 process:exec 权限，禁止执行脚本或外部命令。");
  }
  const policy = manifest.exec;
  if (!policy || ((policy.scripts?.length ?? 0) === 0 && (policy.commands?.length ?? 0) === 0)) {
    throw new Error("此插件未在 manifest.json 的 exec 字段中声明允许的脚本或命令白名单。");
  }

  const target = String(request.target ?? "").trim();
  if (!target) {
    throw new Error("ctx.exec 缺少目标脚本或命令名（target）。");
  }

  const rawArgs = request.args === undefined ? [] : request.args;
  if (!Array.isArray(rawArgs) || rawArgs.length > MAX_EXEC_ARGS) {
    throw new Error(`ctx.exec 参数必须是数组且最多 ${MAX_EXEC_ARGS} 项。`);
  }
  const argvTail: string[] = [];
  for (const arg of rawArgs) {
    const str = String(arg ?? "");
    if (str.length > MAX_EXEC_ARG_CHARS || str.includes("\0")) {
      throw new Error("ctx.exec 参数超出长度限制或包含非法空字符。");
    }
    argvTail.push(str);
  }

  let stdinText: string | undefined;
  if (request.stdin !== undefined && request.stdin !== null) {
    stdinText = String(request.stdin);
    if (Buffer.byteLength(stdinText, "utf8") > MAX_EXEC_STDIN_BYTES) {
      throw new Error("ctx.exec stdin 输入超出 2 MiB 上限。");
    }
  }

  let spawnCommand: string;
  let spawnArgs: string[];

  if (policy.scripts?.includes(target)) {
    if (!safeRelativePath(target)) {
      throw new Error(`非法的包内脚本路径：${target}`);
    }
    const candidatePath = join(resolvedPackageDir, target);
    if (!existsSync(candidatePath) || lstatSync(candidatePath).isSymbolicLink()) {
      throw new Error(`包内脚本不存在或为符号链接：${target}`);
    }
    const scriptFull = realpathSync(candidatePath);
    if (!scriptFull.startsWith(resolvedPackageDir + sep) || !lstatSync(scriptFull).isFile()) {
      throw new Error(`包内脚本路径越界：${target}`);
    }
    const ext = extname(scriptFull).toLowerCase();
    if (ext === ".mjs" || ext === ".js" || ext === ".cjs") {
      spawnCommand = nodePath;
      spawnArgs = [scriptFull, ...argvTail];
    } else if (ext === ".py") {
      spawnCommand = process.platform === "win32" ? "python" : "python3";
      spawnArgs = [scriptFull, ...argvTail];
    } else if (ext === ".sh") {
      if (process.platform === "win32") {
        throw new Error("当前 Windows 环境不支持直接执行 .sh 脚本。");
      }
      spawnCommand = "/bin/sh";
      spawnArgs = [scriptFull, ...argvTail];
    } else {
      const mode = lstatSync(scriptFull).mode;
      if (process.platform !== "win32" && (mode & 0o111) === 0) {
        throw new Error(`脚本 ${target} 缺少可执行权限且不是已知脚本类型（.mjs/.js/.py/.sh）。`);
      }
      spawnCommand = scriptFull;
      spawnArgs = argvTail;
    }
  } else if (policy.commands?.includes(target)) {
    if (!SAFE_COMMAND_NAME_RE.test(target) || FORBIDDEN_EXEC_COMMANDS.has(normalizeExecCommandName(target))) {
      throw new Error(`安全策略拒绝执行命令：${target}`);
    }
    spawnCommand = process.platform === "win32" ? (resolveExecutable(target) ?? target) : target;
    spawnArgs = argvTail;
  } else {
    throw new Error(`执行被拒绝：「${target}」未在 manifest.json 的 exec 白名单中声明。`);
  }

  // Host-controlled CWD: defaults to plugin's managed dataDir; allows dataDir (or subdirs), packageDir, or bound project's defaultCwd
  let execCwd = toolDataDir ?? resolvedPackageDir;
  if (typeof request.cwd === "string" && request.cwd.trim()) {
    const requestedCwd = request.cwd.trim();
    if (requestedCwd === "package") {
      execCwd = resolvedPackageDir;
    } else if (requestedCwd === "data") {
      execCwd = toolDataDir ?? resolvedPackageDir;
    } else if (requestedCwd === "project") {
      const rawProjectCwd = projectContext?.defaultCwd?.trim();
      if (!rawProjectCwd) {
        throw new Error("当前小工具未绑定带有本地工作目录的项目，无法使用 cwd: \"project\"。");
      }
      const resolvedProj = resolve(rawProjectCwd);
      if (isSensitiveHostPath(resolvedProj) || !existsSync(resolvedProj)) {
        throw new Error("所属项目的工作目录不存在或不允许直接访问。");
      }
      execCwd = realpathSync(resolvedProj);
    } else if (toolDataDir && safeRelativePath(requestedCwd)) {
      const subDir = resolve(toolDataDir, requestedCwd);
      if (!subDir.startsWith(toolDataDir + sep)) {
        throw new Error("ctx.exec 的 cwd 越界。");
      }
      mkdirSync(subDir, { recursive: true });
      execCwd = realpathSync(subDir);
    } else {
      throw new Error("ctx.exec 的 cwd 只能为 \"data\"、\"package\"、\"project\" 或数据目录内的相对路径。");
    }
  }

  const rawTimeout = Number(request.timeoutMs);
  const timeoutMs = Math.max(
    1_000,
    Math.min(
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : (policy.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      60_000,
    ),
  );

  const env = buildSanitizedChildEnv(
    declaredPermissions,
    {
      KEYLINE_TOOL_ID: manifest.id ?? `tool:${manifest.slug}`,
      KEYLINE_TOOL_SLUG: manifest.slug,
      KEYLINE_TOOL_DIR: resolvedPackageDir,
      ...(toolDataDir ? { KEYLINE_TOOL_DATA_DIR: toolDataDir } : {}),
      ...buildProjectEnvVars(projectContext),
    },
    true,
  );

  const startedAt = Date.now();
  const sandbox = wrapCommandWithOsSandbox(spawnCommand, spawnArgs, {
    enabled: process.env.KEYLINE_DISABLE_OS_SANDBOX !== "1",
    safetyMode: declaredPermissions.has("fs:write") ? "workspace_write" : "readonly",
    protectSensitivePaths: true,
    allowedWriteDirs: [
      ...(toolDataDir ? [toolDataDir] : []),
      ...(declaredPermissions.has("fs:write") ? [execCwd] : []),
    ],
    networkPolicy: declaredPermissions.has("net:read") || declaredPermissions.has("net:write")
      ? "allow"
      : "localhost_only",
  });
  return new Promise<MicroToolExecResult>((resolveExec, rejectExec) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnRuntime(sandbox.command, sandbox.args, {
        cwd: execCwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      sandbox.cleanup();
      rejectExec(new Error(`无法执行命令「${target}」：${err instanceof Error ? err.message : String(err)}`));
      return;
    }

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;

    const finish = (err: Error | null, res?: MicroToolExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sandbox.cleanup();
      if (err) rejectExec(err);
      else resolveExec(res!);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_EXEC_OUTPUT_BYTES) {
        const remaining = MAX_EXEC_OUTPUT_BYTES - outBytes;
        outChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        outBytes += Math.min(chunk.length, remaining);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_EXEC_OUTPUT_BYTES) {
        const remaining = MAX_EXEC_OUTPUT_BYTES - errBytes;
        errChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        errBytes += Math.min(chunk.length, remaining);
      }
    });
    child.on("error", (err) => {
      finish(new Error(`无法执行命令「${target}」：${err.message}`));
    });
    child.on("close", (code) => {
      finish(null, {
        exitCode: typeof code === "number" ? code : -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
        durationMs: Math.max(1, Date.now() - startedAt),
      });
    });

    if (stdinText !== undefined) {
      child.stdin.end(stdinText, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

/* ============================================================================
 * Shared Sandbox Harness Preamble (Host-Managed Storage + ctx.exec RPC + Net Guards)
 * ============================================================================ */

const SHARED_HARNESS_PREAMBLE = `
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Redirect user console output to stderr so JSONL stdout protocol stays clean
const __stderrLog = (...args) => {
  try {
    process.stderr.write(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") + "\\n");
  } catch {}
};
console.log = __stderrLog;
console.info = __stderrLog;
console.warn = __stderrLog;
console.debug = __stderrLog;

function __installNetGuard(perms) {
  if (!perms.has("net:read") && !perms.has("net:write")) {
    const blocked = async () => {
      throw new Error("此小工具未声明 net:read 权限（或 net:write），禁止发起网络请求。");
    };
    try {
      Object.defineProperty(globalThis, "fetch", { value: blocked, configurable: false, writable: false });
    } catch {
      globalThis.fetch = blocked;
    }
  } else if (!perms.has("net:write")) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const method = String((init && init.method) || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        throw new Error("net:read 权限仅允许 GET/HEAD 只读请求（写入请声明 net:write）。");
      }
      return realFetch(input, init);
    };
  }
}

const MAX_KV_BYTES = 8 * 1024 * 1024;
function __createManagedStorage(dataDir) {
  const ensureDir = () => {
    if (!dataDir) throw new Error("当前试跑环境未挂载持久化数据目录。");
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
    return join(dataDir, "_kv.json");
  };
  const readMap = () => {
    const file = ensureDir();
    if (!existsSync(file)) return {};
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const writeMap = (map) => {
    const file = ensureDir();
    const serialized = JSON.stringify(map, null, 2);
    if (Buffer.byteLength(serialized, "utf8") > MAX_KV_BYTES) {
      throw new Error("ctx.storage 键值存储超出 8 MiB 上限，请改用 ctx.dataDir 下的独立文件或 SQLite。");
    }
    const tmpFile = join(dataDir, "._kv." + process.pid + "." + Date.now() + ".tmp");
    writeFileSync(tmpFile, serialized, "utf8");
    renameSync(tmpFile, file);
  };
  return Object.freeze({
    get(key, fallback) {
      const k = String(key ?? "");
      if (!k || k.length > 256) throw new Error("storage key 不能为空且不超过 256 字符。");
      const map = readMap();
      return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : fallback;
    },
    set(key, value) {
      const k = String(key ?? "");
      if (!k || k.length > 256) throw new Error("storage key 不能为空且不超过 256 字符。");
      const map = readMap();
      map[k] = value;
      writeMap(map);
    },
    delete(key) {
      const k = String(key ?? "");
      const map = readMap();
      const existed = Object.prototype.hasOwnProperty.call(map, k);
      if (existed) {
        delete map[k];
        writeMap(map);
      }
      return existed;
    },
    keys() {
      return Object.keys(readMap());
    },
    getAll() {
      return readMap();
    },
    clear() {
      writeMap({});
    },
  });
}

const __hostPending = new Map();
let __hostSeq = 0;
function __handleHostRes(msg) {
  const waiter = __hostPending.get(msg.callId);
  if (!waiter) return;
  __hostPending.delete(msg.callId);
  if (msg.ok) waiter.resolve(msg.result);
  else waiter.reject(new Error(msg.error || "宿主代理调用失败。"));
}
function __callHost(method, params) {
  const callId = "h-" + (++__hostSeq);
  return new Promise((resolveCall, rejectCall) => {
    __hostPending.set(callId, { resolve: resolveCall, reject: rejectCall });
    process.stdout.write(JSON.stringify({ __hostReq: true, callId, method, params }) + "\\n");
  });
}
function __createHostExec(perms) {
  return async (target, args = [], opts = {}) => {
    if (!perms.has("process:exec")) {
      throw new Error("此插件未声明 process:exec 权限，禁止执行脚本或外部命令。");
    }
    return await __callHost("exec", {
      target,
      args,
      stdin: opts && opts.stdin !== undefined ? opts.stdin : undefined,
      cwd: opts && opts.cwd !== undefined ? opts.cwd : undefined,
      timeoutMs: opts && opts.timeoutMs !== undefined ? opts.timeoutMs : undefined,
    });
  };
}
function __createHostSecrets(perms) {
  const ensurePerm = () => {
    if (!perms.has("secrets")) {
      throw new Error("此小工具未声明 secrets 权限，禁止访问安全密钥库。");
    }
  };
  return Object.freeze({
    async get(key) {
      ensurePerm();
      const res = await __callHost("secrets.get", { key: String(key ?? "") });
      return res && typeof res.value === "string" ? res.value : null;
    },
    async has(key) {
      ensurePerm();
      const res = await __callHost("secrets.has", { key: String(key ?? "") });
      return Boolean(res && res.exists);
    },
    async keys() {
      ensurePerm();
      const res = await __callHost("secrets.keys", {});
      return Array.isArray(res && res.keys) ? res.keys : [];
    },
    async delete(key) {
      ensurePerm();
      const res = await __callHost("secrets.delete", { key: String(key ?? "") });
      return Boolean(res && res.deleted);
    },
  });
}
function __createHostKeyline(methods) {
  const invoke = (method, params) => {
    const raw = String(method ?? "").trim();
    const full = raw.startsWith("keyline.") ? raw : "keyline." + raw;
    return __callHost(full, params && typeof params === "object" && !Array.isArray(params) ? params : {});
  };
  const wrapId = (arg, key) => (
    typeof arg === "string" ? { [key]: arg } : (arg && typeof arg === "object" ? arg : {})
  );
  const plugins = Object.create(null);
  for (const {method, keys} of methods || []) {
    const [prefix, group, name] = method.split(".");
    if (prefix !== "keyline" || !group || !name) continue;
    const api = plugins[group] ||= Object.create(null);
    api[name] = (...args) => invoke(method,
      keys.length && typeof args[0] === "string"
        ? Object.fromEntries(keys.map((k, i) => [k, args[i]]))
        : args[0]);
  }
  for (const api of Object.values(plugins)) Object.freeze(api);
  return Object.freeze({
    ...plugins,
    call: invoke,
    capabilities: () => invoke("keyline.capabilities", {}),
    sources: Object.freeze({
      read: (opts) => invoke("keyline.sources.read", wrapId(opts, "id")),
      keep: (opts) => invoke("keyline.sources.keep", wrapId(opts, "id")),
      revoke: (opts) => invoke("keyline.sources.revoke", wrapId(opts, "id")),
    }),
    search: (queryOrOpts) => invoke("keyline.search", typeof queryOrOpts === "string" ? { query: queryOrOpts } : queryOrOpts),
    tasks: Object.freeze({
      list: (opts) => invoke("keyline.tasks.list", opts),
      get: (taskIdOrOpts) => invoke("keyline.tasks.get", wrapId(taskIdOrOpts, "taskId")),
      inbox: (opts) => invoke("keyline.tasks.inbox", opts),
      activity: (opts) => invoke("keyline.tasks.activity", opts),
      instruct: (taskIdOrOpts, instruction, opts) => invoke(
        "keyline.tasks.instruct",
        typeof taskIdOrOpts === "string"
          ? { ...(opts && typeof opts === "object" ? opts : {}), taskId: taskIdOrOpts, instruction }
          : taskIdOrOpts,
      ),
      rename: (taskIdOrOpts, title) => invoke(
        "keyline.tasks.rename",
        typeof taskIdOrOpts === "string" ? { taskId: taskIdOrOpts, title } : taskIdOrOpts,
      ),
      setDisposition: (taskIdOrOpts, disposition, waitingMeta) => invoke(
        "keyline.tasks.setDisposition",
        typeof taskIdOrOpts === "string"
          ? { taskId: taskIdOrOpts, disposition, ...(waitingMeta ? { waitingMeta } : {}) }
          : taskIdOrOpts,
      ),
      setProject: (taskIdOrOpts, projectId) => invoke(
        "keyline.tasks.setProject",
        typeof taskIdOrOpts === "string" ? { taskId: taskIdOrOpts, projectId } : taskIdOrOpts,
      ),
      patchLedger: (taskIdOrOpts, patch) => invoke(
        "keyline.tasks.patchLedger",
        typeof taskIdOrOpts === "string" ? { taskId: taskIdOrOpts, patch } : taskIdOrOpts,
      ),
      markViewed: (taskIdOrOpts) => invoke("keyline.tasks.markViewed", wrapId(taskIdOrOpts, "taskId")),
    }),
    projects: Object.freeze({
      list: (opts) => invoke("keyline.projects.list", opts),
      get: (projectIdOrOpts) => invoke("keyline.projects.get", wrapId(projectIdOrOpts, "projectId")),
    }),
    wiki: Object.freeze({
      tree: (opts) => invoke("keyline.wiki.tree", typeof opts === "string" ? { projectId: opts } : opts),
      read: (pathOrOpts) => invoke("keyline.wiki.read", wrapId(pathOrOpts, "relativePath")),
      search: (queryOrOpts) => invoke("keyline.wiki.search", typeof queryOrOpts === "string" ? { query: queryOrOpts } : queryOrOpts),
      write: (pathOrOpts, content, opts) => invoke(
        "keyline.wiki.write",
        typeof pathOrOpts === "string"
          ? { ...(opts && typeof opts === "object" ? opts : {}), relativePath: pathOrOpts, content }
          : pathOrOpts,
      ),
      mkdir: (pathOrOpts, opts) => invoke(
        "keyline.wiki.mkdir",
        typeof pathOrOpts === "string"
          ? { ...(opts && typeof opts === "object" ? opts : {}), relativePath: pathOrOpts }
          : pathOrOpts,
      ),
    }),
    docs: Object.freeze({
      list: (opts) => invoke("keyline.docs.list", opts),
      get: (idOrOpts) => invoke("keyline.docs.get", wrapId(idOrOpts, "id")),
      revisions: (idOrOpts) => invoke("keyline.docs.revisions", wrapId(idOrOpts, "documentId")),
      upsert: (opts) => invoke("keyline.docs.upsert", opts),
      setStatus: (idOrOpts, status, note) => invoke(
        "keyline.docs.setStatus",
        typeof idOrOpts === "string"
          ? { documentId: idOrOpts, status, ...(note ? { note } : {}) }
          : idOrOpts,
      ),
    }),
    artifacts: Object.freeze({
      list: (taskIdOrOpts) => invoke("keyline.artifacts.list", wrapId(taskIdOrOpts, "taskId")),
      get: (idOrOpts) => invoke("keyline.artifacts.get", wrapId(idOrOpts, "id")),
      read: (idOrOpts, opts) => invoke(
        "keyline.artifacts.read",
        typeof idOrOpts === "string"
          ? { ...(opts && typeof opts === "object" ? opts : {}), id: idOrOpts }
          : idOrOpts,
      ),
    }),
    agents: Object.freeze({
      list: (opts) => invoke("keyline.agents.list", opts),
      get: (agentIdOrOpts) => invoke("keyline.agents.get", wrapId(agentIdOrOpts, "agentId")),
    }),
    tools: Object.freeze({
      list: (opts) => invoke("keyline.tools.list", opts),
      run: (toolIdOrOpts, input, opts) => invoke(
        "keyline.tools.run",
        typeof toolIdOrOpts === "string"
          ? { ...(opts && typeof opts === "object" ? opts : {}), toolId: toolIdOrOpts, input: input ?? {} }
          : toolIdOrOpts,
      ),
    }),
    skills: Object.freeze({
      list: (opts) => invoke("keyline.skills.list", opts),
    }),
    quickActions: Object.freeze({
      list: (opts) => invoke("keyline.quickActions.list", opts),
    }),
    memory: Object.freeze({
      list: (opts) => invoke("keyline.memory.list", opts),
      search: (queryOrOpts) => invoke("keyline.memory.search", typeof queryOrOpts === "string" ? { query: queryOrOpts } : queryOrOpts),
      update: (opts) => invoke("keyline.memory.update", opts),
      delete: (opts) => invoke("keyline.memory.delete", opts),
    }),
    schedules: Object.freeze({
      list: (opts) => invoke("keyline.schedules.list", opts),
      history: (idOrOpts) => invoke("keyline.schedules.history", wrapId(idOrOpts, "scheduleId")),
      create: (opts) => invoke("keyline.schedules.create", opts),
      update: (opts) => invoke("keyline.schedules.update", opts),
      setEnabled: (idOrOpts, enabled) => invoke(
        "keyline.schedules.setEnabled",
        typeof idOrOpts === "string" ? { scheduleId: idOrOpts, enabled } : idOrOpts,
      ),
      runNow: (idOrOpts) => invoke("keyline.schedules.runNow", wrapId(idOrOpts, "scheduleId")),
    }),
    watchers: Object.freeze({
      list: (opts) => invoke("keyline.watchers.list", opts),
      create: (opts) => invoke("keyline.watchers.create", opts),
      update: (opts) => invoke("keyline.watchers.update", opts),
      setEnabled: (idOrOpts, enabled) => invoke(
        "keyline.watchers.setEnabled",
        typeof idOrOpts === "string" ? { watcherId: idOrOpts, enabled } : idOrOpts,
      ),
      scanNow: (idOrOpts) => invoke("keyline.watchers.scanNow", wrapId(idOrOpts, "watcherId")),
    }),
    webWatchers: Object.freeze({
      list: (opts) => invoke("keyline.webWatchers.list", opts),
      setEnabled: (idOrOpts, enabled) => invoke(
        "keyline.webWatchers.setEnabled",
        typeof idOrOpts === "string" ? { id: idOrOpts, enabled } : idOrOpts,
      ),
      pollNow: (idOrOpts) => invoke("keyline.webWatchers.pollNow", wrapId(idOrOpts, "id")),
    }),
    automations: Object.freeze({
      tasks: (opts) => invoke("keyline.automations.tasks", opts),
    }),
    connectors: Object.freeze({
      list: (opts) => invoke("keyline.connectors.list", opts),
      listChats: (opts) => invoke("keyline.connectors.listChats", opts),
      searchHistory: (opts) => invoke("keyline.connectors.searchHistory", opts),
      sendToChannel: (opts) => invoke("keyline.connectors.sendToChannel", opts),
    }),
    apple: Object.freeze({
      status: (opts) => invoke("keyline.apple.status", opts),
      calendarEvents: (opts) => invoke("keyline.apple.calendarEvents", opts),
      calendarCreate: (opts) => invoke("keyline.apple.calendarCreate", opts),
      remindersList: (opts) => invoke("keyline.apple.remindersList", opts),
      remindersCreate: (opts) => invoke("keyline.apple.remindersCreate", opts),
      mailSearch: (queryOrOpts) => invoke("keyline.apple.mailSearch", typeof queryOrOpts === "string" ? { query: queryOrOpts } : queryOrOpts),
    }),
  });
}
`;

const HARNESS_CODE = `
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
${SHARED_HARNESS_PREAMBLE}

const rl = createInterface({ input: process.stdin });
let started = false;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.__hostRes) {
    __handleHostRes(msg);
    return;
  }
  if (msg.type === "run" && !started) {
    started = true;
    void (async () => {
      try {
        const payload = msg.payload || {};
        const perms = new Set(Array.isArray(payload.permissions) ? payload.permissions : []);
        __installNetGuard(perms);

        let clipboardText;
        const ctx = Object.freeze({
          toolId: payload.toolId,
          slug: payload.slug,
          actor: payload.actor,
          permissions: [...perms],
          packageDir: payload.packageDir,
          dataDir: payload.dataDir,
          project: payload.project ? Object.freeze({ ...payload.project }) : null,
          storage: __createManagedStorage(payload.dataDir),
          secrets: __createHostSecrets(perms),
          exec: __createHostExec(perms),
          keyline: __createHostKeyline(payload.providerMethods),
          clipboard: {
            writeText: async (text) => {
              if (!perms.has("clipboard:write")) {
                throw new Error("此小工具未声明 clipboard:write 权限，禁止写入剪贴板。");
              }
              clipboardText = String(text ?? "").slice(0, 262_144);
            },
          },
        });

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
        process.stdout.write(JSON.stringify({
          __final: true,
          ok: true,
          output,
          artifacts,
          ...(clipboardText !== undefined ? { clipboardText } : {}),
        }) + "\\n");
        rl.close();
        process.exit(0);
      } catch (err) {
        const code = err && typeof err.code === "string" ? err.code : "";
        const msgText = err && err.message ? String(err.message) : String(err);
        process.stdout.write(JSON.stringify({
          __final: true,
          ok: false,
          error: code && !msgText.includes(code) ? "[" + code + "] " + msgText : msgText,
        }) + "\\n");
        rl.close();
        process.exit(0);
      }
    })();
  }
});
`;

export async function runMicroToolSandbox(
  tool: ToolRegistryRecord,
  input: Record<string, unknown>,
  options: {
    actor?: "human" | "agent";
    timeoutMs?: number;
    nodePath?: string;
    rootDataDir?: string;
    allowReadDirs?: string[];
    allowWriteDirs?: string[];
    projectContext?: MicroToolProjectContext;
    secretStore?: MicroToolSecretStore;
    hostApiBridge?: MicroToolHostApiBridge;
    callStack?: string[];
    manifestOverride?: MicroToolManifest;
  } = {},
): Promise<MicroToolExecutionOutput> {
  if (!tool.packageDir) {
    throw new Error(`工具「${tool.title}」没有关联的可执行小工具包目录。`);
  }
  if (!existsSync(tool.packageDir)) {
    throw new Error(`工具「${tool.title}」的包目录已不存在，请重新导入。`);
  }
  const resolvedDir = realpathSync(tool.packageDir);
  const manifest = options.manifestOverride ?? readMicroToolManifest(resolvedDir);
  if (manifest.headless === false) throw new Error("此小工具只提供交互面板，请使用 keyline_render_tool 打开。");
  const entryPath = realpathSync(join(resolvedDir, manifest.entry));
  if (!entryPath.startsWith(resolvedDir + sep)) {
    throw new Error("小工具入口脚本越界。");
  }

  const declaredPermissions = new Set<string>(manifest.permissions.filter((p) => MICRO_TOOL_ALLOWED_PERMISSIONS.has(p)));
  const nodePath = options.nodePath ?? process.execPath;
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
  const usePermission = await supportsNodePermission(nodePath);
  if (!usePermission) {
    throw new Error("当前 Node 运行时不支持 --permission 权限沙盒，已拒绝非隔离执行小工具。");
  }

  // Host-controlled persistent data container:
  // - global / single-project tools: <rootDataDir>/<slug>
  // - project_bound tools with active projectContext: <rootDataDir>/<slug>/projects/<projectKey>
  const dataProjectScopeId = tool.scopeMode === "project_bound" ? options.projectContext?.id : undefined;
  const toolDataDir = options.rootDataDir
    ? ensureToolDataDir(options.rootDataDir, tool.slug, dataProjectScopeId)
    : undefined;

  const readPaths = new Set<string>([resolvedDir]);
  const writePaths = new Set<string>();
  if (toolDataDir) {
    readPaths.add(toolDataDir);
    writePaths.add(toolDataDir);
  }
  if (declaredPermissions.has("fs:read")) {
    collectInputPaths(input, readPaths);
    for (const dir of [...(options.allowReadDirs ?? []), ...collectProjectReadDirs(options.projectContext)]) {
      const resolved = resolve(dir);
      if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
        readPaths.add(resolved);
        try { readPaths.add(realpathSync(resolved)); } catch { /* ignore */ }
      }
    }
  }
  if (declaredPermissions.has("fs:write")) {
    collectInputPaths(input, writePaths);
    for (const dir of [...(options.allowWriteDirs ?? []), ...collectProjectWriteDirs(options.projectContext)]) {
      const resolved = resolve(dir);
      if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
        writePaths.add(resolved);
        try { writePaths.add(realpathSync(resolved)); } catch { /* ignore */ }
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

  const childEnv = buildSanitizedChildEnv(declaredPermissions, {
    KEYLINE_TOOL_ID: tool.id,
    KEYLINE_TOOL_SLUG: tool.slug,
    KEYLINE_TOOL_DIR: resolvedDir,
    ...(toolDataDir ? { KEYLINE_TOOL_DATA_DIR: toolDataDir } : {}),
    ...buildProjectEnvVars(options.projectContext),
  });

  const startedAt = Date.now();
  const payload = {
    entryPath,
    packageDir: resolvedDir,
    ...(toolDataDir ? { dataDir: toolDataDir } : {}),
    ...(options.projectContext ? { project: options.projectContext } : {}),
    input,
    toolId: tool.id,
    slug: tool.slug,
    actor: options.actor ?? "human",
    permissions: [...declaredPermissions],
    providerMethods: providerMethods(),
  };

  return new Promise<MicroToolExecutionOutput>((resolveRun, rejectRun) => {
    const child = spawn(nodePath, nodeArgs, {
      cwd: toolDataDir ?? resolvedDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    const loadedSecrets = new Set<string>();
    let outcome: MicroToolExecutionOutput | Error | undefined;
    let terminationError: Error | undefined;
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;

    const terminate = (error: Error) => {
      if (closeDeadline) return;
      terminationError = error;
      clearTimeout(timer);
      closeDeadline = setTimeout(() => {
        rejectRun(new Error(`${error.message} 沙盒进程尚未确认退出。`, { cause: error }));
      }, 3_000);
      try { child.kill("SIGKILL"); } catch { /* The child may already be closing. */ }
    };

    const timer = setTimeout(() => {
      terminate(new Error(`小工具「${tool.title}」执行超时（>${Math.round(timeoutMs / 1000)}s）。`));
    }, timeoutMs);

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (outcome || terminationError) return;
      if (line.length > MAX_STDOUT_BYTES) {
        terminate(new Error("小工具输出超过 4 MiB 上限。"));
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.__hostReq === true && typeof msg.callId === "string") {
        const callId = msg.callId;
        const methodName = typeof msg.method === "string" ? msg.method : "";
        void (async () => {
          try {
            let res: unknown;
            if (methodName === "exec") {
              res = await executeWhitelistedToolCommand({
                manifest,
                declaredPermissions,
                resolvedPackageDir: resolvedDir,
                toolDataDir,
                nodePath,
                projectContext: options.projectContext,
                request: isPlainObject(msg.params) ? msg.params : {},
              });
            } else if (methodName.startsWith("secrets.")) {
              res = await handleToolSecretHostRpc({
                method: methodName,
                request: isPlainObject(msg.params) ? msg.params : {},
                declaredPermissions,
                slug: tool.slug,
                projectScope: dataProjectScopeId,
                secretStore: options.secretStore,
                loadedSecrets,
              });
            } else if (methodName.startsWith("keyline.")) {
              if (!options.hostApiBridge) {
                throw new Error("当前运行环境未挂载 Keyline 本体宿主接口。");
              }
              res = await options.hostApiBridge({
                method: methodName,
                params: isPlainObject(msg.params) ? msg.params : {},
                tool,
                declaredPermissions,
                projectContext: options.projectContext,
                callStack: options.callStack,
              });
            } else {
              throw new Error(`不支持的宿主代理方法：${methodName}`);
            }
            if (!outcome && !terminationError && child.stdin.writable) {
              child.stdin.write(`${JSON.stringify({ __hostRes: true, callId, ok: true, result: res })}\n`);
            }
          } catch (err) {
            if (!outcome && !terminationError && child.stdin.writable) {
              child.stdin.write(`${JSON.stringify({
                __hostRes: true,
                callId,
                ok: false,
                error: redactSecretText(err instanceof Error ? err.message : String(err), loadedSecrets),
              })}\n`);
            }
          }
        })();
        return;
      }

      if (msg.__final === true) {
        // The result can arrive while the child still owns its working directory.
        // Settle the operation only after the child and its stdio have closed.
        const durationMs = Math.max(1, Date.now() - startedAt);
        if (!msg.ok || typeof msg.error === "string") {
          const rawErr = redactSecretText(
            typeof msg.error === "string" && msg.error.trim() ? msg.error.trim() : "未知错误",
            loadedSecrets,
          );
          const formatted = rawErr.startsWith("小工具执行失败") ? rawErr : `小工具执行失败：${rawErr}`;
          outcome = new Error(formatted);
          return;
        }
        try {
          const artifacts = validateArtifacts(msg.artifacts).map((art) => ({
            ...art,
            name: redactSecretText(art.name, loadedSecrets),
            ...(art.text !== undefined ? { text: redactSecretText(art.text, loadedSecrets) } : {}),
          }));
          outcome = {
            output: redactSecretValues(msg.output ?? null, loadedSecrets),
            artifacts,
            ...(typeof msg.clipboardText === "string"
              ? { clipboardText: redactSecretText(msg.clipboardText, loadedSecrets) }
              : {}),
            durationMs,
          };
        } catch (err) {
          outcome = new Error(`小工具返回结果解析失败：${redactSecretText(err instanceof Error ? err.message : String(err), loadedSecrets)}`);
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < 32 * 1024) {
        stderrBytes += chunk.length;
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (error) => {
      terminate(new Error(`无法启动小工具沙盒：${error.message}`));
    });

    child.stdin.on("error", (error) => {
      if (!outcome) terminate(new Error(`无法连接小工具沙盒：${error.message}`));
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(closeDeadline);
      if (terminationError) {
        rejectRun(terminationError);
        return;
      }
      if (outcome) {
        if (outcome instanceof Error) rejectRun(outcome);
        else resolveRun(outcome);
        return;
      }
      const durationMs = Math.max(1, Date.now() - startedAt);
      const stderrText = redactSecretText(Buffer.concat(stderrChunks).toString("utf8").trim(), loadedSecrets);
      if (code !== 0) {
        const detail = stderrText ? boundText(stderrText, 600) : `进程退出码 ${code ?? "unknown"}`;
        rejectRun(new Error(`小工具执行失败：${detail}`));
        return;
      }
      resolveRun({ output: null, artifacts: [], durationMs });
    });

    child.stdin.write(`${JSON.stringify({ type: "run", payload })}\n`);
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
  waitForUpdateMs?: number;
  projectContext?: MicroToolProjectContext;
  hostApiBridge?: MicroToolHostApiBridge;
}): Promise<MicroToolExecutionOutput & { a2ui?: A2UIResponse; actionResult?: A2UIResponse; pushedUpdates?: A2UIResponse[]; validation?: A2UIValidationReport }> {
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
  const stagingRoot = mkdtempSync(join(tmpdir(), "keyline-vibe-test-"));
  const stagingDir = join(stagingRoot, "pkg");
  const stagingDataRoot = join(stagingRoot, "data");
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(stagingDataRoot, { recursive: true });
  try {
    writeFileSync(join(stagingDir, MICRO_TOOL_MANIFEST_FILE), JSON.stringify(manifest, null, 2), "utf8");
    writeFileSync(join(stagingDir, "command.mjs"), options.code, "utf8");
    const mockTool: ToolRegistryRecord = {
      id: manifest.id ?? `tool:${manifest.slug}`,
      slug: manifest.slug,
      title: manifest.title,
      description: manifest.description,
      sourceKind: "agent_authored",
      version: manifest.version,
      packageDir: stagingDir,
      hasCustomView: isA2UI,
      inputSchema: manifest.inputSchema,
      outputSchema: manifest.outputSchema,
      permissions: manifest.permissions,
      showInLauncher: false,
      enabled: true,
      humanRunCount: 0,
      agentRunCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const mockSecrets = createInMemoryToolSecretStore();
    if (isA2UI) {
      const started = Date.now();
      const pushedUpdates: A2UIResponse[] = [];
      const sessions = new MicroToolA2UISessionManager(
        process.execPath,
        stagingDataRoot,
        mockSecrets,
        ({ update }) => { pushedUpdates.push(update); },
        options.hostApiBridge,
      );
      try {
        const initRes = await sessions.initSession(mockTool, options.input, {
          ...(options.projectContext ? { projectContext: options.projectContext } : {}),
        });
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
        const waitMs = typeof options.waitForUpdateMs === "number" && Number.isFinite(options.waitForUpdateMs)
          ? Math.max(0, Math.min(Math.round(options.waitForUpdateMs), 10_000))
          : 0;
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        const validation = validateA2UITestRun(
          initRes,
          actionResult,
          pushedUpdates,
          new Set(manifest.permissions),
        );
        return {
          output: {
            ok: true,
            ui: "a2ui",
            initMessages: initRes.messages.length,
            ...(actionResult ? { actionMessages: actionResult.messages.length } : {}),
            ...(pushedUpdates.length > 0 ? { pushedUpdateCount: pushedUpdates.length } : {}),
            ...(validation.errors.length > 0 ? { validationErrors: validation.errors.length } : {}),
            ...(validation.warnings.length > 0 ? { validationWarnings: validation.warnings.length } : {}),
          },
          artifacts: [],
          a2ui: initRes,
          ...(actionResult ? { actionResult } : {}),
          ...(pushedUpdates.length > 0 ? { pushedUpdates } : {}),
          validation,
          durationMs: Date.now() - started,
        };
      } finally {
        await sessions.closeAll();
      }
    }
    return await runMicroToolSandbox(mockTool, options.input, {
      actor: "human",
      rootDataDir: stagingDataRoot,
      timeoutMs: options.timeoutMs ?? 8_000,
      secretStore: mockSecrets,
      ...(options.projectContext ? { projectContext: options.projectContext } : {}),
      ...(options.hostApiBridge ? { hostApiBridge: options.hostApiBridge } : {}),
    });
  } finally {
    try { rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function testMicroToolPackageDir(options: {
  sourceDir: string;
  input?: Record<string, unknown>;
  mode?: "auto" | "schema" | "a2ui";
  testAction?: {
    actionName: string;
    sourceComponentId?: string;
    context?: Record<string, unknown>;
    dataModel?: Record<string, unknown>;
  };
  timeoutMs?: number;
  waitForUpdateMs?: number;
  projectContext?: MicroToolProjectContext;
  hostApiBridge?: MicroToolHostApiBridge;
}): Promise<MicroToolExecutionOutput & {
  manifest: MicroToolManifest;
  testedMode: "schema" | "a2ui";
  a2ui?: A2UIResponse;
  actionResult?: A2UIResponse;
  pushedUpdates?: A2UIResponse[];
  validation?: A2UIValidationReport;
}> {
  const trimmed = options.sourceDir.trim();
  if (!trimmed || !existsSync(trimmed)) {
    throw new Error("所选小工具文件夹不存在。");
  }
  const rootStat = lstatSync(trimmed);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("请选择普通本地文件夹（不支持符号链接）。");
  }
  const resolvedSource = realpathSync(trimmed);
  inspectPackageDirectory(resolvedSource);
  const manifest = readMicroToolManifest(resolvedSource);
  assertSyncA2UIEntrySource(resolvedSource, manifest);
  if (manifest.os && manifest.os.length > 0 && !manifest.os.includes(currentPlatformTag())) {
    throw new Error(`该插件仅支持 ${manifest.os.join(" / ")}，与当前系统不兼容。`);
  }

  const testedMode: "schema" | "a2ui" = options.mode === "a2ui"
    ? "a2ui"
    : options.mode === "schema"
      ? "schema"
      : (manifest.ui === "a2ui" ? "a2ui" : "schema");

  const stagingRoot = mkdtempSync(join(tmpdir(), "keyline-pkg-test-"));
  const stagingDir = join(stagingRoot, "pkg");
  const stagingDataRoot = join(stagingRoot, "data");
  mkdirSync(stagingDataRoot, { recursive: true });
  try {
    cpSync(resolvedSource, stagingDir, {
      recursive: true,
      dereference: false,
      filter: (src) => shouldCopyPackageEntry(resolvedSource, src),
    });
    const mockTool: ToolRegistryRecord = {
      id: manifest.id ?? `tool:${manifest.slug}`,
      slug: manifest.slug,
      title: manifest.title,
      description: manifest.description,
      sourceKind: "agent_authored",
      version: manifest.version,
      sourceRef: resolvedSource,
      packageDir: stagingDir,
      hasCustomView: testedMode === "a2ui",
      inputSchema: manifest.inputSchema,
      outputSchema: manifest.outputSchema,
      permissions: manifest.permissions,
      showInLauncher: manifest.showInLauncher ?? true,
      enabled: true,
      humanRunCount: 0,
      agentRunCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const sampleInput = options.input ?? {};
    const mockSecrets = createInMemoryToolSecretStore();
    if (testedMode === "a2ui") {
      const started = Date.now();
      const pushedUpdates: A2UIResponse[] = [];
      const sessions = new MicroToolA2UISessionManager(
        process.execPath,
        stagingDataRoot,
        mockSecrets,
        ({ update }) => { pushedUpdates.push(update); },
        options.hostApiBridge,
      );
      try {
        const initRes = await sessions.initSession(mockTool, sampleInput, {
          ...(options.projectContext ? { projectContext: options.projectContext } : {}),
        });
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
        const waitMs = typeof options.waitForUpdateMs === "number" && Number.isFinite(options.waitForUpdateMs)
          ? Math.max(0, Math.min(Math.round(options.waitForUpdateMs), 10_000))
          : 0;
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        const validation = validateA2UITestRun(
          initRes,
          actionResult,
          pushedUpdates,
          new Set(manifest.permissions),
        );
        return {
          output: {
            ok: true,
            ui: "a2ui",
            initMessages: initRes.messages.length,
            ...(actionResult ? { actionMessages: actionResult.messages.length } : {}),
            ...(pushedUpdates.length > 0 ? { pushedUpdateCount: pushedUpdates.length } : {}),
            ...(validation.errors.length > 0 ? { validationErrors: validation.errors.length } : {}),
            ...(validation.warnings.length > 0 ? { validationWarnings: validation.warnings.length } : {}),
          },
          artifacts: [],
          manifest,
          testedMode,
          a2ui: initRes,
          ...(actionResult ? { actionResult } : {}),
          ...(pushedUpdates.length > 0 ? { pushedUpdates } : {}),
          validation,
          durationMs: Date.now() - started,
        };
      } finally {
        await sessions.closeAll();
      }
    }
    const res = await runMicroToolSandbox(mockTool, sampleInput, {
      actor: "human",
      rootDataDir: stagingDataRoot,
      timeoutMs: options.timeoutMs ?? 15_000,
      secretStore: mockSecrets,
      ...(options.projectContext ? { projectContext: options.projectContext } : {}),
      ...(options.hostApiBridge ? { hostApiBridge: options.hostApiBridge } : {}),
    });
    return {
      ...res,
      manifest,
      testedMode,
    };
  } finally {
    try { rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function buildMicroToolPreviewUrl(packageDir: string, viewRelativePath: string): string {
  return pathToFileURL(join(packageDir, viewRelativePath)).href;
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

/* ============================================================================
 * Interactive A2UI Session Sandbox (Long-Lived Stateful Session + Storage + ctx.exec)
 * ============================================================================ */

const A2UI_SESSION_HARNESS = `
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
${SHARED_HARNESS_PREAMBLE}

process.on("unhandledRejection", (reason) => {
  __stderrLog("[a2ui-unhandled-rejection]", reason && reason.stack ? reason.stack : String(reason));
});

const rl = createInterface({ input: process.stdin });
let booted = false;
let initFlushed = false;
const pendingPushes = [];
let renderFn = null;
let actionFn = null;
let ctx = null;
let sessionState = {};

function __isThenable(val) {
  return val !== null && val !== undefined && (typeof val === "object" || typeof val === "function") && typeof val.then === "function";
}

function __unwrapA2UI(raw) {
  let response = raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if ("__a2ui" in raw) response = raw.__a2ui;
    else if (raw.output && typeof raw.output === "object" && "__a2ui" in raw.output) response = raw.output.__a2ui;
  }
  return response;
}

function __syncSessionStateFromResponse(response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) return;
  if (response.dataModel && typeof response.dataModel === "object" && !Array.isArray(response.dataModel)) {
    sessionState = { ...sessionState, ...response.dataModel };
  }
  if (Array.isArray(response.messages)) {
    for (const m of response.messages) {
      if (m && typeof m === "object" && m.updateDataModel && typeof m.updateDataModel === "object") {
        const dm = m.updateDataModel;
        if ((!dm.path || dm.path === "/") && dm.value && typeof dm.value === "object" && !Array.isArray(dm.value)) {
          sessionState = { ...sessionState, ...dm.value };
        }
      }
    }
  }
}

function __writePush(response) {
  __syncSessionStateFromResponse(response);
  process.stdout.write(JSON.stringify({ __a2uiPush: true, response }) + "\\n");
}

function __pushUpdate(raw) {
  const response = __unwrapA2UI(raw);
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return false;
  }
  if (!initFlushed) {
    pendingPushes.push(response);
    return true;
  }
  __writePush(response);
  return true;
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.__hostRes) {
    __handleHostRes(req);
    return;
  }
  if (!booted) {
    booted = true;
    void (async () => {
      try {
        const perms = new Set(Array.isArray(req.permissions) ? req.permissions : []);
        __installNetGuard(perms);
        const mod = await import(pathToFileURL(req.entryPath).href);
        renderFn = typeof mod.render === "function"
          ? mod.render
          : (typeof mod.init === "function"
            ? mod.init
            : (typeof mod.onInit === "function"
              ? mod.onInit
              : (typeof mod.default === "function" ? mod.default : null)));
        actionFn = typeof mod.onAction === "function" ? mod.onAction : null;
        if (!renderFn) {
          throw new Error("A2UI 小工具必须导出同步的 init / render 函数。");
        }
        if (renderFn.constructor && renderFn.constructor.name === "AsyncFunction") {
          throw new Error("A2UI 小工具的 init / render 必须是同步函数（禁止使用 async function）：请先同步返回缓存或首屏占位，再在后台异步加载数据并通过 ctx.update() 推送更新。");
        }
        ctx = Object.freeze({
          toolId: req.toolId,
          slug: req.slug,
          actor: "human",
          presentation: req.presentation === "inline" ? "inline" : "panel",
          permissions: [...perms],
          packageDir: req.packageDir,
          dataDir: req.dataDir,
          project: req.project ? Object.freeze({ ...req.project }) : null,
          storage: __createManagedStorage(req.dataDir),
          secrets: __createHostSecrets(perms),
          exec: __createHostExec(perms),
          keyline: __createHostKeyline(req.providerMethods),
          update: __pushUpdate,
        });
        process.stdout.write(JSON.stringify({ id: "__boot__", ok: true }) + "\\n");
      } catch (err) {
        process.stdout.write(JSON.stringify({
          id: "__boot__",
          ok: false,
          error: err && err.message ? err.message : String(err),
        }) + "\\n");
        process.exit(1);
      }
    })();
    return;
  }

  const reqId = req.id;
  void (async () => {
    try {
      let raw;
      if (req.type === "init") {
        raw = renderFn(req.input ?? {}, ctx);
        if (__isThenable(raw)) {
          throw new Error("A2UI 小工具的 init / render 必须同步返回界面描述（禁止返回 Promise）：请先同步返回缓存或首屏占位，再在后台异步加载数据并通过 ctx.update() 推送更新。");
        }
      } else if (req.type === "action") {
        const action = req.action ?? {};
        sessionState = { ...sessionState, ...(action.dataModel ?? {}) };
        if (actionFn) {
          raw = await actionFn(action, sessionState, ctx);
        } else {
          raw = renderFn(sessionState, ctx);
          if (__isThenable(raw)) {
            throw new Error("A2UI 小工具的 init / render 必须同步返回界面描述（禁止返回 Promise）。");
          }
        }
      } else if (req.type === "close") {
        process.stdout.write(JSON.stringify({ id: reqId, ok: true }) + "\\n");
        rl.close();
        process.exit(0);
      } else {
        throw new Error("Unsupported A2UI session command");
      }
      const response = __unwrapA2UI(raw);
      __syncSessionStateFromResponse(response);
      process.stdout.write(JSON.stringify({ id: reqId, ok: true, response }) + "\\n");
      if (req.type === "init") {
        initFlushed = true;
        while (pendingPushes.length > 0) {
          __writePush(pendingPushes.shift());
        }
      }
    } catch (err) {
      if (req.type === "init") pendingPushes.length = 0;
      process.stdout.write(JSON.stringify({
        id: reqId,
        ok: false,
        error: err && err.message ? String(err.message) : String(err),
      }) + "\\n");
    }
  })();
});
`;

export interface A2UISessionUpdateEvent {
  sessionId: string;
  toolId: string;
  update: A2UIResponse;
}

interface LiveA2UISession {
  id: string;
  sourceOrgId?: string | null;
  toolId: string;
  slug: string;
  declaredPermissions: Set<string>;
  child: ChildProcessWithoutNullStreams;
  pending: Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  loadedSecrets: Set<string>;
  lastUsedAt: number;
  closed: boolean;
  onUpdate?: (event: A2UISessionUpdateEvent) => void;
}

const MAX_A2UI_SESSIONS = 12;
const A2UI_SESSION_IDLE_MS = 10 * 60 * 1000;
const A2UI_ACTION_TIMEOUT_MS = 30_000;

export class MicroToolA2UISessionManager {
  private readonly sessions = new Map<string, LiveA2UISession>();
  private readonly childClosures = new Map<string, Promise<void>>();
  private readonly nodePath: string;
  private readonly rootDataDir?: string;
  private readonly secretStore?: MicroToolSecretStore;
  private readonly onSessionUpdate?: (event: A2UISessionUpdateEvent) => void;
  private readonly hostApiBridge?: MicroToolHostApiBridge;
  private readonly onSessionClose?: (sessionId: string) => void;
  private reqCounter = 0;

  constructor(
    nodePath = process.execPath,
    rootDataDir?: string,
    secretStore?: MicroToolSecretStore,
    onSessionUpdate?: (event: A2UISessionUpdateEvent) => void,
    hostApiBridge?: MicroToolHostApiBridge,
    onSessionClose?: (sessionId: string) => void,
  ) {
    this.nodePath = nodePath;
    this.rootDataDir = rootDataDir;
    this.secretStore = secretStore;
    this.onSessionUpdate = onSessionUpdate;
    this.hostApiBridge = hostApiBridge;
    this.onSessionClose = onSessionClose;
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
      return Promise.reject(new Error("小工具交互会话已关闭，请重新打开。"));
    }
    const id = `r-${++this.reqCounter}`;
    session.lastUsedAt = Date.now();
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        rejectReq(new Error("小工具交互响应超时。"));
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
    options: {
      rootDataDir?: string;
      allowReadDirs?: string[];
      allowWriteDirs?: string[];
      projectContext?: MicroToolProjectContext;
      presentation?: "panel" | "inline";
      secretStore?: MicroToolSecretStore;
      hostApiBridge?: MicroToolHostApiBridge;
      onUpdate?: (event: A2UISessionUpdateEvent) => void;
      sourceOrgId?: string | null;
      manifestOverride?: MicroToolManifest;
    } = {},
  ): Promise<A2UIResponse> {
    this.pruneIdle();
    if (!tool.packageDir || !existsSync(tool.packageDir)) {
      throw new Error(`小工具「${tool.title}」缺少有效的本地包目录。`);
    }
    const resolvedDir = realpathSync(tool.packageDir);
    const manifest = options.manifestOverride ?? readMicroToolManifest(resolvedDir);
    const entryPath = realpathSync(join(resolvedDir, manifest.entry));
    if (!entryPath.startsWith(resolvedDir + sep)) {
      throw new Error("小工具入口脚本越界。");
    }
    const usePermission = await supportsNodePermission(this.nodePath);
    if (!usePermission) {
      throw new Error("当前 Node 运行时不支持 --permission 权限沙盒，已拒绝启动小工具会话。");
    }
    const declaredPermissions = new Set<string>(manifest.permissions.filter((p) => MICRO_TOOL_ALLOWED_PERMISSIONS.has(p)));

    // Host-managed persistent data directory strictly owned by Keyline
    const effectiveRootDataDir = options.rootDataDir ?? this.rootDataDir;
    const dataProjectScopeId = tool.scopeMode === "project_bound" ? options.projectContext?.id : undefined;
    const toolDataDir = effectiveRootDataDir
      ? ensureToolDataDir(effectiveRootDataDir, tool.slug, dataProjectScopeId)
      : undefined;

    const readPaths = new Set<string>([resolvedDir]);
    const writePaths = new Set<string>();
    if (toolDataDir) {
      readPaths.add(toolDataDir);
      writePaths.add(toolDataDir);
    }
    if (declaredPermissions.has("fs:read")) {
      collectInputPaths(initialInput, readPaths);
      for (const dir of [...(options.allowReadDirs ?? []), ...collectProjectReadDirs(options.projectContext)]) {
        const resolved = resolve(dir);
        if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
          readPaths.add(resolved);
          try { readPaths.add(realpathSync(resolved)); } catch { /* ignore */ }
        }
      }
    }
    if (declaredPermissions.has("fs:write")) {
      collectInputPaths(initialInput, writePaths);
      for (const dir of [...(options.allowWriteDirs ?? []), ...collectProjectWriteDirs(options.projectContext)]) {
        const resolved = resolve(dir);
        if (!isSensitiveHostPath(resolved) && existsSync(resolved)) {
          writePaths.add(resolved);
          try { writePaths.add(realpathSync(resolved)); } catch { /* ignore */ }
        }
      }
    }

    const nodeArgs: string[] = ["--max-old-space-size=64", "--permission"];
    for (const dir of readPaths) nodeArgs.push(`--allow-fs-read=${dir}`);
    for (const dir of writePaths) nodeArgs.push(`--allow-fs-write=${dir}`);
    nodeArgs.push("--input-type=module", "-e", A2UI_SESSION_HARNESS);

    const childEnv = buildSanitizedChildEnv(declaredPermissions, {
      KEYLINE_TOOL_ID: tool.id,
      KEYLINE_TOOL_SLUG: tool.slug,
      KEYLINE_TOOL_DIR: resolvedDir,
      ...(toolDataDir ? { KEYLINE_TOOL_DATA_DIR: toolDataDir } : {}),
      ...buildProjectEnvVars(options.projectContext),
    });

    const startedAt = Date.now();
    const child = spawn(this.nodePath, nodeArgs, {
      cwd: toolDataDir ?? resolvedDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const sessionId = randomUUID();
    this.childClosures.set(sessionId, new Promise<void>((resolveClose) => {
      child.once("close", () => {
        this.childClosures.delete(sessionId);
        resolveClose();
      });
    }));
    const session: LiveA2UISession = {
      id: sessionId,
      sourceOrgId: options.sourceOrgId,
      toolId: tool.id,
      slug: tool.slug,
      declaredPermissions,
      child,
      pending: new Map(),
      loadedSecrets: new Set<string>(),
      lastUsedAt: Date.now(),
      closed: false,
      onUpdate: options.onUpdate,
    };

    const failAll = (reason: string) => {
      if (session.closed) return;
      session.closed = true;
      this.sessions.delete(sessionId);
      this.onSessionClose?.(sessionId);
      for (const entry of session.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      session.pending.clear();
    };

    const bootPromise = new Promise<void>((resolveBoot, rejectBoot) => {
      const timer = setTimeout(() => {
        failAll("小工具交互沙盒启动超时。");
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
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.__hostReq === true && typeof msg.callId === "string") {
        const callId = msg.callId;
        const methodName = typeof msg.method === "string" ? msg.method : "";
        session.lastUsedAt = Date.now();
        void (async () => {
          try {
            let res: unknown;
            if (methodName === "exec") {
              res = await executeWhitelistedToolCommand({
                manifest,
                declaredPermissions,
                resolvedPackageDir: resolvedDir,
                toolDataDir,
                nodePath: this.nodePath,
                projectContext: options.projectContext,
                request: isPlainObject(msg.params) ? msg.params : {},
              });
            } else if (methodName.startsWith("secrets.")) {
              res = await handleToolSecretHostRpc({
                method: methodName,
                request: isPlainObject(msg.params) ? msg.params : {},
                declaredPermissions,
                slug: tool.slug,
                projectScope: dataProjectScopeId,
                secretStore: options.secretStore ?? this.secretStore,
                loadedSecrets: session.loadedSecrets,
              });
            } else if (methodName.startsWith("keyline.")) {
              const bridge = options.hostApiBridge ?? this.hostApiBridge;
              if (!bridge) {
                throw new Error("当前运行环境未挂载 Keyline 本体宿主接口。");
              }
              res = await bridge({
                sourceOrgId: options.sourceOrgId,
                method: methodName,
                params: isPlainObject(msg.params) ? msg.params : {},
                tool,
                declaredPermissions,
                projectContext: options.projectContext,
              });
            } else {
              throw new Error(`不支持的宿主代理方法：${methodName}`);
            }
            if (!session.closed && !child.killed) {
              child.stdin.write(`${JSON.stringify({ __hostRes: true, callId, ok: true, result: res })}\n`);
            }
          } catch (err) {
            if (!session.closed && !child.killed) {
              child.stdin.write(`${JSON.stringify({
                __hostRes: true,
                callId,
                ok: false,
                error: redactSecretText(err instanceof Error ? err.message : String(err), session.loadedSecrets),
              })}\n`);
            }
          }
        })();
        return;
      }

      if (msg.__a2uiPush === true) {
        if (session.closed) return;
        session.lastUsedAt = Date.now();
        const redacted = redactSecretValues(msg.response, session.loadedSecrets);
        const normalized = normalizeA2UIResponse(redacted, session.slug, { allowPatchOnly: true });
        if (!normalized) return;
        const filteredEffects = filterPermittedA2UIEffects(normalized.effects, session.declaredPermissions);
        const event: A2UISessionUpdateEvent = {
          sessionId,
          toolId: session.toolId,
          update: {
            ...normalized,
            ...(filteredEffects ? { effects: filteredEffects } : {}),
            sessionId,
          },
        };
        try {
          session.onUpdate?.(event);
          this.onSessionUpdate?.(event);
        } catch {
          /* ignore listener error */
        }
        return;
      }

      if (typeof msg.id !== "string") return;
      const waiter = session.pending.get(msg.id);
      if (!waiter) return;
      session.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.ok) waiter.resolve(redactSecretValues(msg.response, session.loadedSecrets));
      else waiter.reject(new Error(redactSecretText(typeof msg.error === "string" ? msg.error : "小工具执行失败。", session.loadedSecrets)));
    });

    child.on("error", (err) => failAll(`无法启动小工具沙盒：${err.message}`));
    child.on("exit", (code) => failAll(`小工具交互沙盒已退出（code=${code ?? "null"}）。`));
    child.stdin.on("error", (err) => {
      if (session.closed) return;
      failAll(`无法连接小工具沙盒：${err.message}`);
      try { child.kill("SIGKILL"); } catch { /* The child may already be closing. */ }
    });

    this.sessions.set(sessionId, session);
    child.stdin.write(`${JSON.stringify({
      entryPath,
      packageDir: resolvedDir,
      ...(toolDataDir ? { dataDir: toolDataDir } : {}),
      ...(options.projectContext ? { project: options.projectContext } : {}),
      presentation: options.presentation === "inline" ? "inline" : "panel",
      toolId: tool.id,
      slug: tool.slug,
      permissions: [...declaredPermissions],
      providerMethods: providerMethods(),
    })}\n`);

    try {
      await bootPromise;
      const raw = await this.sendRequest(session, { type: "init", input: initialInput });
      const normalized = normalizeA2UIResponse(raw, tool.slug);
      if (!normalized) {
        throw new Error(`小工具「${tool.title}」未返回有效的 A2UI 界面描述。`);
      }
      const filteredEffects = filterPermittedA2UIEffects(normalized.effects, session.declaredPermissions);
      return {
        ...normalized,
        ...(filteredEffects ? { effects: filteredEffects } : {}),
        sessionId,
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    } catch (error) {
      await this.closeSession(sessionId);
      throw error;
    }
  }

  assertSourcePickerSession(id: string, toolId: string, orgId: string | null) {
    const session = this.sessions.get(id);
    if (!session || session.closed || session.toolId !== toolId || session.sourceOrgId !== orgId ||
        !session.declaredPermissions.has("keyline:sources:read")) {
      throw new Error("当前工具、授权或工作区已变更，请重新打开工具选择。");
    }
  }

  async dispatchAction(sessionId: string, action: A2UIUserAction): Promise<A2UIResponse> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      throw new Error("小工具交互会话已过期，请重新打开。");
    }
    const startedAt = Date.now();
    const raw = await this.sendRequest(session, { type: "action", action });
    const normalized = normalizeA2UIResponse(raw, action.surfaceId || session.slug || "main", { allowPatchOnly: true });
    if (!normalized) {
      throw new Error("小工具未返回有效的 A2UI 更新消息。");
    }
    const filteredEffects = filterPermittedA2UIEffects(normalized.effects, session.declaredPermissions);
    return {
      ...normalized,
      ...(filteredEffects ? { effects: filteredEffects } : {}),
      sessionId,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  closeSession(sessionId: string) {
    const childClosed = this.childClosures.get(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return childClosed;
    session.closed = true;
    this.sessions.delete(sessionId);
    this.onSessionClose?.(sessionId);
    for (const entry of session.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("小工具交互会话已关闭。"));
    }
    session.pending.clear();
    try {
      session.child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    return childClosed;
  }

  closeSessionsForTool(toolId: string) {
    for (const [id, session] of [...this.sessions.entries()]) {
      if (session.toolId === toolId) {
        this.closeSession(id);
      }
    }
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
    return Promise.all(this.childClosures.values()).then(() => undefined);
  }
}
