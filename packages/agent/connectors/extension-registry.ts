import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import {
  buildChecksumsDocument,
  createZipArchive,
  extractZipArchive,
  isZipBuffer,
  KLTOOL_CHECKSUMS_FILE,
  verifyArchiveChecksums,
  type ZipReadEntry,
  type ZipWriteEntry,
} from "../kltool-zip.ts";
import {
  clearLoginShellPathCache,
  extendedEnv,
  resolveExecutable,
} from "../runtime-adapter.ts";
import {
  ExternalConnectorPluginAdapter,
  FORBIDDEN_SIDECAR_COMMANDS,
  resolveSidecarExecutable,
  sidecarManagedToolsDir,
} from "./external-connector-adapter.ts";
import { buildExternalPlatformMeta } from "./platform-catalog.ts";
import type { ConnectorManager } from "./connector-manager.ts";
import type {
  ConnectorExtensionImportPreview,
  ConnectorExtensionManifest,
  ConnectorExtensionPermission,
  ConnectorExtensionRecord,
  ConnectorExtensionSidecarInstallSpec,
  ConnectorFieldSpec,
  ConnectorFieldType,
  ConnectorPlatformRole,
  ConnectorSecretFieldSpec,
  ConnectorSidecarInstallJob,
  ConnectorSidecarInstallManager,
  ConnectorSidecarStatus,
  ExternalConnectorPlatform,
} from "./types.ts";

export const CONNECTOR_EXTENSIONS_DIR_NAME = "connector-extensions";
export const CONNECTOR_EXTENSIONS_DATA_DIR_NAME = "connector-extensions-data";
export const CONNECTOR_EXTENSION_MANIFEST_FILE = "manifest.json";
export const CONNECTOR_EXTENSION_REGISTRY_FILE = "registry.json";

const MAX_PACKAGE_FILES = 512;
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 512 * 1024;
const MAX_DEPTH = 10;

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const SAFE_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_PACKAGE_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]{0,127}$/i;
const ALLOWED_SIDECAR_INSTALL_MANAGERS = new Set<ConnectorSidecarInstallManager>(["npm", "pypi", "homebrew"]);
const SIDECAR_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const SIDECAR_INSTALL_MAX_LOG_LINES = 200;
const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[a-zA-Z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "");
}
const ALLOWED_PERMISSIONS = new Set<ConnectorExtensionPermission>([
  "net:localhost",
  "net:all",
  "fs:data",
  "process:sidecar",
]);
const ALLOWED_ROLES = new Set<ConnectorPlatformRole>(["im_chat", "account_bridge", "feed"]);
const ALLOWED_FIELD_TYPES = new Set<ConnectorFieldType>(["text", "url", "number", "boolean", "select", "textarea"]);
const ALLOWED_OS = new Set(["macos", "windows", "linux"]);

function currentOsTag(): "macos" | "windows" | "linux" {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeRelativePath(raw: string): boolean {
  if (!raw || raw.length > 240 || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    return false;
  }
  const parts = raw.split("/");
  if (parts.length > MAX_DEPTH) return false;
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && /^[a-zA-Z0-9._-]+$/.test(seg));
}

function imageMimeForExt(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return null;
}

function encodeIconDataUrl(fileName: string, bytes: Buffer): string | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ICON_BYTES) return undefined;
  const mime = imageMimeForExt(fileName);
  if (!mime) return undefined;
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function validateConnectorExtensionManifest(raw: unknown): ConnectorExtensionManifest {
  if (!isPlainObject(raw)) {
    throw new Error("manifest.json 必须是合法的 JSON 对象。");
  }
  if (raw.schemaVersion !== 1) {
    throw new Error("不支持的连接器扩展 schemaVersion（当前仅支持 1）。");
  }
  if (raw.kind !== "connector") {
    throw new Error("manifest.json 缺少 kind: \"connector\"，这不是一个连接器扩展包。");
  }
  const slug = typeof raw.slug === "string" ? raw.slug.trim().toLowerCase() : "";
  if (!SLUG_RE.test(slug)) {
    throw new Error("扩展 slug 无效（需 2~48 位小写字母、数字、点、下划线或连字符）。");
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 80) {
    throw new Error("扩展 name 不能为空且不能超过 80 字符。");
  }
  const shortName = typeof raw.shortName === "string" && raw.shortName.trim()
    ? raw.shortName.trim().slice(0, 32)
    : undefined;
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version || version.length > 40) {
    throw new Error("扩展 version 不能为空。");
  }
  const author = typeof raw.author === "string" && raw.author.trim() ? raw.author.trim().slice(0, 80) : undefined;
  const category = typeof raw.category === "string" && raw.category.trim() ? raw.category.trim().slice(0, 40) : "第三方扩展";
  const tagline = typeof raw.tagline === "string" ? raw.tagline.trim().slice(0, 240) : "";
  if (!tagline) {
    throw new Error("扩展 tagline 简介不能为空。");
  }
  const icon = typeof raw.icon === "string" && raw.icon.trim() ? raw.icon.trim() : undefined;
  if (icon && !safeRelativePath(icon)) {
    throw new Error(`扩展 icon 路径非法：${icon}`);
  }
  let osList: ("macos" | "windows" | "linux")[] | undefined;
  if (raw.os !== undefined) {
    if (!Array.isArray(raw.os) || raw.os.length === 0) {
      throw new Error("manifest.os 必须为非空数组。");
    }
    osList = [];
    for (const item of raw.os) {
      const tag = String(item).trim().toLowerCase();
      if (!ALLOWED_OS.has(tag)) throw new Error(`不支持的 os 标识：${tag}`);
      osList.push(tag as "macos" | "windows" | "linux");
    }
  }

  const riskLevel: "standard" | "elevated" = raw.riskLevel === "elevated" ? "elevated" : "standard";
  const riskNotice = typeof raw.riskNotice === "string" && raw.riskNotice.trim()
    ? raw.riskNotice.trim().slice(0, 500)
    : undefined;

  if (!isPlainObject(raw.connector)) {
    throw new Error("manifest.json 缺少 connector 配置块。");
  }
  const conn = raw.connector;
  const role = typeof conn.role === "string" && ALLOWED_ROLES.has(conn.role as ConnectorPlatformRole)
    ? (conn.role as ConnectorPlatformRole)
    : null;
  if (!role) {
    throw new Error("manifest.connector.role 必须是 im_chat、account_bridge 或 feed。");
  }
  if (!isPlainObject(conn.capabilities)) {
    throw new Error("manifest.connector.capabilities 缺失。");
  }
  const rawCaps = conn.capabilities;
  const ingestion = Array.isArray(rawCaps.ingestion)
    ? rawCaps.ingestion.filter((v): v is "push_ws" | "pull_poll" => v === "push_ws" || v === "pull_poll")
    : [];
  if (ingestion.length === 0) {
    throw new Error("manifest.connector.capabilities.ingestion 至少包含 push_ws 或 pull_poll。");
  }
  const identities = Array.isArray(rawCaps.identities)
    ? rawCaps.identities.filter((v): v is "bot" | "user_oauth" | "feed_public" =>
      v === "bot" || v === "user_oauth" || v === "feed_public")
    : ["bot" as const];
  const rawOutbound = isPlainObject(rawCaps.outbound) ? rawCaps.outbound : {};
  const maxTextCharsRaw = Number(rawOutbound.maxTextChars ?? 4_000);
  const maxTextChars = Number.isFinite(maxTextCharsRaw) && maxTextCharsRaw >= 200
    ? Math.min(Math.floor(maxTextCharsRaw), 64_000)
    : 4_000;

  let configFields: ConnectorFieldSpec[] | undefined;
  if (conn.configFields !== undefined) {
    if (!Array.isArray(conn.configFields) || conn.configFields.length > 32) {
      throw new Error("manifest.connector.configFields 必须是长度不超过 32 的数组。");
    }
    configFields = conn.configFields.map((item) => {
      if (!isPlainObject(item)) throw new Error("configFields 条目格式非法。");
      const key = typeof item.key === "string" ? item.key.trim() : "";
      if (!FIELD_KEY_RE.test(key) || FORBIDDEN_FIELD_KEYS.has(key)) {
        throw new Error(`configFields 字段 key 非法：${key}`);
      }
      const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 80) : key;
      const type = typeof item.type === "string" && ALLOWED_FIELD_TYPES.has(item.type as ConnectorFieldType)
        ? (item.type as ConnectorFieldType)
        : "text";
      const spec: ConnectorFieldSpec = {
        key,
        label,
        type,
        ...(item.required === true ? { required: true } : {}),
        ...(typeof item.defaultValue === "string" || typeof item.defaultValue === "number" || typeof item.defaultValue === "boolean"
          ? { defaultValue: item.defaultValue }
          : {}),
        ...(typeof item.placeholder === "string" && item.placeholder.trim() ? { placeholder: item.placeholder.trim().slice(0, 160) } : {}),
        ...(typeof item.help === "string" && item.help.trim() ? { help: item.help.trim().slice(0, 280) } : {}),
      };
      if (type === "select" && Array.isArray(item.options)) {
        spec.options = item.options
          .filter((o): o is Record<string, unknown> => isPlainObject(o))
          .map((o) => ({ value: String(o.value ?? ""), label: String(o.label ?? o.value ?? "") }))
          .filter((o) => o.value.length > 0);
      }
      return spec;
    });
  }

  let secretFields: ConnectorSecretFieldSpec[] | undefined;
  if (conn.secretFields !== undefined) {
    if (!Array.isArray(conn.secretFields) || conn.secretFields.length > 16) {
      throw new Error("manifest.connector.secretFields 必须是长度不超过 16 的数组。");
    }
    secretFields = conn.secretFields.map((item) => {
      if (!isPlainObject(item)) throw new Error("secretFields 条目格式非法。");
      const key = typeof item.key === "string" ? item.key.trim() : "";
      if (!FIELD_KEY_RE.test(key) || FORBIDDEN_FIELD_KEYS.has(key)) {
        throw new Error(`secretFields 字段 key 非法：${key}`);
      }
      const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 80) : key;
      return {
        key,
        label,
        ...(item.required === true ? { required: true } : {}),
        ...(typeof item.placeholder === "string" && item.placeholder.trim() ? { placeholder: item.placeholder.trim().slice(0, 160) } : {}),
        ...(typeof item.help === "string" && item.help.trim() ? { help: item.help.trim().slice(0, 280) } : {}),
      };
    });
  }

  if (!isPlainObject(raw.runtime)) {
    throw new Error("manifest.json 缺少 runtime 配置块。");
  }
  const runtime = raw.runtime;
  if (runtime.transport !== "stdio") {
    throw new Error("manifest.runtime.transport 当前仅支持 \"stdio\"。");
  }
  const entry = typeof runtime.entry === "string" ? runtime.entry.trim() : "";
  if (!safeRelativePath(entry)) {
    throw new Error(`manifest.runtime.entry 路径非法：${entry}`);
  }
  if (!Array.isArray(runtime.permissions)) {
    throw new Error("manifest.runtime.permissions 必须为数组。");
  }
  const permissions: ConnectorExtensionPermission[] = [];
  for (const p of runtime.permissions) {
    const perm = String(p).trim() as ConnectorExtensionPermission;
    if (!ALLOWED_PERMISSIONS.has(perm)) {
      throw new Error(`不支持的连接器扩展权限：${perm}`);
    }
    if (!permissions.includes(perm)) permissions.push(perm);
  }

  let sidecar: ConnectorExtensionManifest["runtime"]["sidecar"];
  if (runtime.sidecar !== undefined) {
    if (!isPlainObject(runtime.sidecar)) {
      throw new Error("manifest.runtime.sidecar 必须是对象。");
    }
    if (!permissions.includes("process:sidecar")) {
      throw new Error("声明 runtime.sidecar 时必须在 runtime.permissions 中包含 \"process:sidecar\"。");
    }
    const cmd = typeof runtime.sidecar.command === "string" ? runtime.sidecar.command.trim() : "";
    if (!cmd) {
      throw new Error("manifest.runtime.sidecar.command 不能为空。");
    }
    if (cmd.includes("/")) {
      if (!safeRelativePath(cmd)) {
        throw new Error(`manifest.runtime.sidecar.command 相对路径非法：${cmd}`);
      }
    } else if (!SAFE_COMMAND_NAME_RE.test(cmd) || FORBIDDEN_SIDECAR_COMMANDS.has(cmd.toLowerCase())) {
      throw new Error(`安全策略拒绝的 Sidecar 命令：${cmd}`);
    }
    const args = Array.isArray(runtime.sidecar.args)
      ? runtime.sidecar.args.map((a) => String(a)).slice(0, 64)
      : undefined;
    const env = isPlainObject(runtime.sidecar.env)
      ? Object.fromEntries(
        Object.entries(runtime.sidecar.env)
          .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k))
          .map(([k, v]) => [k, String(v)]),
      )
      : undefined;
    const healthcheckUrl = typeof runtime.sidecar.healthcheckUrl === "string" && runtime.sidecar.healthcheckUrl.trim()
      ? runtime.sidecar.healthcheckUrl.trim().slice(0, 512)
      : undefined;
    const startupTimeoutRaw = Number(runtime.sidecar.startupTimeoutMs);
    const startupTimeoutMs = Number.isFinite(startupTimeoutRaw) && startupTimeoutRaw >= 1_000
      ? Math.min(Math.floor(startupTimeoutRaw), 30_000)
      : undefined;
    const toggleConfigKey = typeof runtime.sidecar.toggleConfigKey === "string" && FIELD_KEY_RE.test(runtime.sidecar.toggleConfigKey.trim())
      ? runtime.sidecar.toggleConfigKey.trim()
      : undefined;
    let install: ConnectorExtensionSidecarInstallSpec | undefined;
    if (runtime.sidecar.install !== undefined) {
      if (!isPlainObject(runtime.sidecar.install)) {
        throw new Error("manifest.runtime.sidecar.install 必须是对象。");
      }
      const rawManager = typeof runtime.sidecar.install.manager === "string"
        ? runtime.sidecar.install.manager.trim().toLowerCase()
        : "";
      if (!ALLOWED_SIDECAR_INSTALL_MANAGERS.has(rawManager as ConnectorSidecarInstallManager)) {
        throw new Error(`不支持的 Sidecar 安装管理器：${rawManager || "(空)"}（仅支持 npm / pypi / homebrew）。`);
      }
      const pkg = typeof runtime.sidecar.install.packageName === "string"
        ? runtime.sidecar.install.packageName.trim()
        : "";
      if (!pkg || pkg.includes("..") || !SAFE_PACKAGE_NAME_RE.test(pkg)) {
        throw new Error(`安全策略拒绝的 Sidecar 安装包名称：${pkg || "(空)"}`);
      }
      const desc = typeof runtime.sidecar.install.description === "string" && runtime.sidecar.install.description.trim()
        ? runtime.sidecar.install.description.trim().slice(0, 240)
        : undefined;
      install = {
        manager: rawManager as ConnectorSidecarInstallManager,
        packageName: pkg,
        ...(desc ? { description: desc } : {}),
      };
    }
    sidecar = {
      command: cmd,
      ...(args ? { args } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(healthcheckUrl ? { healthcheckUrl } : {}),
      ...(startupTimeoutMs ? { startupTimeoutMs } : {}),
      ...(typeof runtime.sidecar.autoStart === "boolean" ? { autoStart: runtime.sidecar.autoStart } : {}),
      ...(toggleConfigKey ? { toggleConfigKey } : {}),
      ...(runtime.sidecar.restartPolicy === "never" || runtime.sidecar.restartPolicy === "on-failure"
        ? { restartPolicy: runtime.sidecar.restartPolicy }
        : {}),
      ...(install ? { install } : {}),
    };
  }

  return {
    schemaVersion: 1,
    kind: "connector",
    slug,
    name,
    ...(shortName ? { shortName } : {}),
    version,
    ...(author ? { author } : {}),
    category,
    tagline,
    ...(icon ? { icon } : {}),
    ...(osList ? { os: osList } : {}),
    ...(isPlainObject(raw.engines) && typeof raw.engines.keyline === "string"
      ? { engines: { keyline: raw.engines.keyline.trim() } }
      : {}),
    riskLevel: sidecar ? "elevated" : riskLevel,
    ...(riskNotice ? { riskNotice } : {}),
    connector: {
      role,
      capabilities: {
        ingestion,
        identities: identities.length > 0 ? identities : ["bot"],
        outbound: {
          canReply: rawOutbound.canReply !== false,
          canSendProactive: Boolean(rawOutbound.canSendProactive),
          supportsThreads: Boolean(rawOutbound.supportsThreads),
          supportsInteractiveCard: Boolean(rawOutbound.supportsInteractiveCard),
          maxTextChars,
        },
        role,
        supportsGroups: Boolean(rawCaps.supportsGroups),
        ...(typeof rawCaps.supportsRemoteApproval === "boolean" ? { supportsRemoteApproval: rawCaps.supportsRemoteApproval } : {}),
        supportsQrOnboarding: Boolean(rawCaps.supportsQrOnboarding),
        supportsChatDiscovery: Boolean(rawCaps.supportsChatDiscovery),
        supportsMediaDownload: rawCaps.supportsMediaDownload !== false,
        supportsTypingIndicator: Boolean(rawCaps.supportsTypingIndicator),
      },
      ...(isPlainObject(conn.defaultPolicies)
        ? { defaultPolicies: conn.defaultPolicies as ConnectorExtensionManifest["connector"]["defaultPolicies"] }
        : {}),
      ...(configFields ? { configFields } : {}),
      ...(secretFields ? { secretFields } : {}),
    },
    runtime: {
      transport: "stdio",
      entry,
      permissions,
      ...(sidecar ? { sidecar } : {}),
    },
  };
}

function collectDirectoryEntries(dirPath: string): ZipReadEntry[] {
  const root = realpathSync(dirPath);
  const entries: ZipReadEntry[] = [];
  let totalBytes = 0;

  const walk = (current: string, relPrefix: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new Error("扩展包目录层级过深。");
    const items = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.name === ".DS_Store" || item.name === ".git" || item.name === "node_modules") continue;
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      const full = join(current, item.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`扩展包不允许包含符号链接：${rel}`);
      }
      if (stat.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (stat.isFile()) {
        if (!safeRelativePath(rel)) {
          throw new Error(`扩展包包含非法文件路径：${rel}`);
        }
        if (entries.length >= MAX_PACKAGE_FILES) {
          throw new Error(`扩展包文件数量超过上限（${MAX_PACKAGE_FILES}）。`);
        }
        if (stat.size > MAX_SINGLE_FILE_BYTES) {
          throw new Error(`扩展包单文件 ${rel} 超过上限（32 MiB）。`);
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_PACKAGE_BYTES) {
          throw new Error("扩展包总大小超过上限（64 MiB）。");
        }
        const data = readFileSync(full);
        const mode = stat.mode & 0o777;
        entries.push({
          name: rel,
          data,
          mode,
          executable: (mode & 0o111) !== 0,
        });
      }
    }
  };
  walk(root, "", 0);
  return entries;
}

/**
 * Packs a connector extension source directory into a `.klconn` ZIP v2 archive with SHA-256 `checksums.json`.
 */
export function packConnectorExtensionDir(dirPath: string): {
  archive: Buffer;
  filename: string;
  manifest: ConnectorExtensionManifest;
  fileCount: number;
} {
  const entries = collectDirectoryEntries(dirPath);
  const manifestEntry = entries.find((e) => e.name === CONNECTOR_EXTENSION_MANIFEST_FILE);
  if (!manifestEntry) {
    throw new Error(`目录缺少 ${CONNECTOR_EXTENSION_MANIFEST_FILE}。`);
  }
  const manifest = validateConnectorExtensionManifest(JSON.parse(manifestEntry.data.toString("utf8")));
  if (!entries.some((e) => e.name === manifest.runtime.entry)) {
    throw new Error(`目录缺少 manifest.runtime.entry 指定的入口文件：${manifest.runtime.entry}`);
  }
  const filtered = entries.filter((e) => e.name !== KLTOOL_CHECKSUMS_FILE);
  const checksumsDoc = buildChecksumsDocument(filtered);
  const writeEntries: ZipWriteEntry[] = [
    ...filtered.map((e) => ({ name: e.name, data: e.data, mode: e.mode || 0o644 })),
    { name: KLTOOL_CHECKSUMS_FILE, data: Buffer.from(JSON.stringify(checksumsDoc, null, 2), "utf8"), mode: 0o644 },
  ];
  const archive = createZipArchive(writeEntries);
  return {
    archive,
    filename: `${manifest.slug}.klconn`,
    manifest,
    fileCount: writeEntries.length,
  };
}

interface PersistedExtensionRegistryEntry {
  slug: string;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
  checksumVerified: boolean;
  fileCount: number;
  totalBytes: number;
}

interface PersistedExtensionRegistryFile {
  version: 1;
  extensions: Record<string, PersistedExtensionRegistryEntry>;
}

export interface ConnectorExtensionImportSource {
  archiveBase64?: string;
  archiveBuffer?: Buffer;
  directoryPath?: string;
  enable?: boolean;
}

export interface ConnectorExtensionRegistryOptions {
  dataDir: string;
  connectorManager: ConnectorManager;
  nodePath?: string;
  disableSandbox?: boolean;
  onLog?: (slug: string, level: string, message: string) => void;
}

export interface ConnectorSidecarInstallStatusSnapshot {
  slug: string;
  configured: boolean;
  command?: string;
  installed: boolean;
  resolvedPath?: string;
  canAutoInstall: boolean;
  installManager?: ConnectorSidecarInstallManager;
  installPackage?: string;
  installDescription?: string;
  job?: ConnectorSidecarInstallJob;
}

interface InternalSidecarInstallJob {
  record: ConnectorSidecarInstallJob;
  child?: ChildProcess;
  timer?: NodeJS.Timeout;
}

export class ConnectorExtensionRegistry {
  private readonly extensionsRoot: string;
  private readonly extensionDataRoot: string;
  private readonly registryPath: string;
  private readonly connectorManager: ConnectorManager;
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private readonly onLog?: (slug: string, level: string, message: string) => void;
  private readonly adapters = new Map<string, ExternalConnectorPluginAdapter>();
  private readonly state = new Map<string, PersistedExtensionRegistryEntry>();
  private readonly sidecarInstallJobs = new Map<string, InternalSidecarInstallJob>();

  constructor(options: ConnectorExtensionRegistryOptions) {
    this.extensionsRoot = join(options.dataDir, CONNECTOR_EXTENSIONS_DIR_NAME);
    this.extensionDataRoot = join(options.dataDir, CONNECTOR_EXTENSIONS_DATA_DIR_NAME);
    this.registryPath = join(this.extensionsRoot, CONNECTOR_EXTENSION_REGISTRY_FILE);
    this.connectorManager = options.connectorManager;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.onLog = options.onLog;
    this.loadRegistryFile();
  }

  private loadRegistryFile() {
    this.state.clear();
    if (!existsSync(this.registryPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.registryPath, "utf8")) as PersistedExtensionRegistryFile;
      if (parsed && isPlainObject(parsed.extensions)) {
        for (const [slug, entry] of Object.entries(parsed.extensions)) {
          if (SLUG_RE.test(slug) && isPlainObject(entry)) {
            this.state.set(slug, {
              slug,
              enabled: entry.enabled !== false,
              installedAt: typeof entry.installedAt === "number" ? entry.installedAt : Date.now(),
              updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
              checksumVerified: Boolean(entry.checksumVerified),
              fileCount: typeof entry.fileCount === "number" ? entry.fileCount : 0,
              totalBytes: typeof entry.totalBytes === "number" ? entry.totalBytes : 0,
            });
          }
        }
      }
    } catch {
      // Ignore corrupt registry file; will rebuild on next save
    }
  }

  private saveRegistryFile() {
    mkdirSync(this.extensionsRoot, { recursive: true });
    const doc: PersistedExtensionRegistryFile = {
      version: 1,
      extensions: Object.fromEntries(this.state.entries()),
    };
    writeFileSync(this.registryPath, JSON.stringify(doc, null, 2), "utf8");
  }

  private packageDirFor(slug: string): string {
    return join(this.extensionsRoot, slug);
  }

  private dataDirFor(slug: string): string {
    return join(this.extensionDataRoot, slug);
  }

  private readSourceEntries(source: ConnectorExtensionImportSource): {
    format: "klconn-zip-v1" | "directory";
    entries: ZipReadEntry[];
    manifest: ConnectorExtensionManifest;
    hasChecksums: boolean;
    checksumVerified: boolean;
    iconDataUrl?: string;
    totalBytes: number;
  } {
    let format: "klconn-zip-v1" | "directory";
    let entries: ZipReadEntry[];

    if (source.archiveBuffer || source.archiveBase64) {
      const buf = source.archiveBuffer
        ?? Buffer.from(source.archiveBase64!.replace(/^data:[^;]+;base64,/, "").trim(), "base64");
      if (!isZipBuffer(buf)) {
        throw new Error("导入的文件不是有效的 .klconn (ZIP) 扩展包。");
      }
      format = "klconn-zip-v1";
      entries = extractZipArchive(buf, {
        maxFiles: MAX_PACKAGE_FILES,
        maxTotalBytes: MAX_PACKAGE_BYTES,
        maxSingleFileBytes: MAX_SINGLE_FILE_BYTES,
      });
    } else if (source.directoryPath?.trim()) {
      const targetDir = resolve(source.directoryPath.trim());
      if (!existsSync(targetDir) || !lstatSync(targetDir).isDirectory()) {
        throw new Error(`指定的扩展目录不存在：${targetDir}`);
      }
      format = "directory";
      entries = collectDirectoryEntries(targetDir);
    } else {
      throw new Error("请提供 .klconn 压缩包或本地扩展目录路径。");
    }

    // Validate all paths inside package
    for (const entry of entries) {
      if (!safeRelativePath(entry.name)) {
        throw new Error(`扩展包包含非法文件路径：${entry.name}`);
      }
    }

    const manifestEntry = entries.find((e) => e.name === CONNECTOR_EXTENSION_MANIFEST_FILE);
    if (!manifestEntry) {
      throw new Error(`扩展包缺少 ${CONNECTOR_EXTENSION_MANIFEST_FILE}。`);
    }
    if (manifestEntry.data.byteLength > MAX_MANIFEST_BYTES) {
      throw new Error("manifest.json 超出 256 KiB 大小限制。");
    }
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(manifestEntry.data.toString("utf8"));
    } catch {
      throw new Error("manifest.json 解析失败，不是合法的 JSON。");
    }
    const manifest = validateConnectorExtensionManifest(rawManifest);

    if (manifest.os && !manifest.os.includes(currentOsTag())) {
      throw new Error(`此连接器扩展仅支持 ${manifest.os.join(" / ")}，当前系统为 ${currentOsTag()}。`);
    }
    if (!entries.some((e) => e.name === manifest.runtime.entry)) {
      throw new Error(`扩展包缺少入口文件：${manifest.runtime.entry}`);
    }
    if (manifest.runtime.sidecar?.command.includes("/") && !entries.some((e) => e.name === manifest.runtime.sidecar!.command)) {
      throw new Error(`扩展包缺少声明的 Sidecar 可执行文件：${manifest.runtime.sidecar.command}`);
    }

    const hasChecksums = entries.some((e) => e.name === KLTOOL_CHECKSUMS_FILE);
    let checksumVerified = false;
    if (hasChecksums) {
      const verifyRes = verifyArchiveChecksums(entries);
      if (!verifyRes.verified) {
        throw new Error("扩展包完整性校验失败：SHA-256 不匹配。");
      }
      checksumVerified = true;
    }

    let iconDataUrl: string | undefined;
    if (manifest.icon) {
      const iconEntry = entries.find((e) => e.name === manifest.icon);
      if (iconEntry) {
        iconDataUrl = encodeIconDataUrl(iconEntry.name, iconEntry.data);
      }
    }

    const totalBytes = entries.reduce((acc, e) => acc + e.data.byteLength, 0);
    return {
      format,
      entries,
      manifest,
      hasChecksums,
      checksumVerified,
      iconDataUrl,
      totalBytes,
    };
  }

  inspectImport(source: ConnectorExtensionImportSource): ConnectorExtensionImportPreview {
    const parsed = this.readSourceEntries(source);
    const { manifest } = parsed;
    const existing = this.readInstalledManifest(manifest.slug);
    return {
      format: parsed.format,
      slug: manifest.slug,
      platform: `ext:${manifest.slug}` as ExternalConnectorPlatform,
      name: manifest.name,
      shortName: manifest.shortName?.trim() || manifest.name,
      version: manifest.version,
      ...(manifest.author ? { author: manifest.author } : {}),
      category: manifest.category,
      tagline: manifest.tagline,
      role: manifest.connector.role,
      permissions: manifest.runtime.permissions,
      ...(manifest.os ? { os: manifest.os } : {}),
      riskLevel: manifest.riskLevel ?? "standard",
      ...(manifest.riskNotice ? { riskNotice: manifest.riskNotice } : {}),
      supportsQrOnboarding: Boolean(manifest.connector.capabilities.supportsQrOnboarding),
      supportsSidecar: Boolean(manifest.runtime.sidecar),
      ...(manifest.runtime.sidecar ? { sidecarCommand: manifest.runtime.sidecar.command } : {}),
      ...(manifest.runtime.sidecar?.install ? {
        sidecarInstallManager: manifest.runtime.sidecar.install.manager,
        sidecarInstallPackage: manifest.runtime.sidecar.install.packageName,
      } : {}),
      fileCount: parsed.entries.length,
      totalBytes: parsed.totalBytes,
      hasChecksums: parsed.hasChecksums,
      checksumVerified: parsed.checksumVerified,
      ...(parsed.iconDataUrl ? { iconDataUrl: parsed.iconDataUrl } : {}),
      isUpgrade: Boolean(existing),
      ...(existing ? { existingVersion: existing.version } : {}),
    };
  }

  private readInstalledManifest(slug: string): ConnectorExtensionManifest | null {
    const pkgDir = this.packageDirFor(slug);
    const manifestPath = join(pkgDir, CONNECTOR_EXTENSION_MANIFEST_FILE);
    if (!existsSync(manifestPath)) return null;
    try {
      return validateConnectorExtensionManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
    } catch {
      return null;
    }
  }

  private readInstalledIconDataUrl(slug: string, manifest: ConnectorExtensionManifest): string | undefined {
    if (!manifest.icon || !safeRelativePath(manifest.icon)) return undefined;
    const full = join(this.packageDirFor(slug), manifest.icon);
    if (!existsSync(full)) return undefined;
    try {
      return encodeIconDataUrl(manifest.icon, readFileSync(full));
    } catch {
      return undefined;
    }
  }

  private registerExtensionInManager(slug: string, manifest: ConnectorExtensionManifest): void {
    const pkgDir = this.packageDirFor(slug);
    const dataDir = this.dataDirFor(slug);
    mkdirSync(dataDir, { recursive: true });
    const iconDataUrl = this.readInstalledIconDataUrl(slug, manifest);
    const sidecarInstalled = manifest.runtime.sidecar
      ? resolveSidecarExecutable(pkgDir, dataDir, manifest.runtime.sidecar.command, this.nodePath).found
      : undefined;
    const meta = buildExternalPlatformMeta(manifest, iconDataUrl, sidecarInstalled);
    const adapter = new ExternalConnectorPluginAdapter({
      manifest,
      packageDir: pkgDir,
      dataDir,
      nodePath: this.nodePath,
      disableSandbox: this.disableSandbox,
      onLog: this.onLog,
    });
    this.adapters.set(slug, adapter);
    this.connectorManager.registerPlugin(adapter, meta);
  }

  async importExtension(source: ConnectorExtensionImportSource): Promise<ConnectorExtensionRecord> {
    const parsed = this.readSourceEntries(source);
    const { manifest } = parsed;
    const platform = `ext:${manifest.slug}` as ExternalConnectorPlatform;

    // Tear down any previously registered adapter before replacing files on disk
    if (this.adapters.has(manifest.slug)) {
      await this.connectorManager.unregisterPlugin(platform);
      this.adapters.delete(manifest.slug);
    }

    mkdirSync(this.extensionsRoot, { recursive: true });
    const pkgDir = this.packageDirFor(manifest.slug);
    const stageDir = join(this.extensionsRoot, `.stage-${manifest.slug}-${Date.now()}`);
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });

    try {
      const stageReal = realpathSync(stageDir);
      for (const entry of parsed.entries) {
        const dest = resolve(stageReal, entry.name);
        if (!dest.startsWith(stageReal + sep)) {
          throw new Error(`写入扩展包路径越界：${entry.name}`);
        }
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, entry.data);
        if (process.platform !== "win32") {
          const mode = entry.executable ? 0o755 : (entry.mode ? (entry.mode & 0o777) : 0o644);
          try {
            chmodSync(dest, mode);
          } catch {
            // best-effort on non-standard FS
          }
        }
      }
      rmSync(pkgDir, { recursive: true, force: true });
      renameSync(stageDir, pkgDir);
    } catch (err) {
      rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }

    const now = Date.now();
    const prev = this.state.get(manifest.slug);
    const enabled = source.enable ?? prev?.enabled ?? true;
    this.state.set(manifest.slug, {
      slug: manifest.slug,
      enabled,
      installedAt: prev?.installedAt ?? now,
      updatedAt: now,
      checksumVerified: parsed.checksumVerified,
      fileCount: parsed.entries.length,
      totalBytes: parsed.totalBytes,
    });
    this.saveRegistryFile();

    if (enabled) {
      this.registerExtensionInManager(manifest.slug, manifest);
      // Restart any existing enabled endpoints belonging to this platform
      for (const ep of this.connectorManager.store.listEndpoints(platform)) {
        if (ep.enabled) {
          void this.connectorManager.restartEndpoint(ep.id);
        }
      }
    }

    return this.getExtensionRecord(manifest.slug)!;
  }

  loadAllEnabled(): number {
    let loaded = 0;
    for (const entry of this.state.values()) {
      if (!entry.enabled) continue;
      const manifest = this.readInstalledManifest(entry.slug);
      if (!manifest) continue;
      if (manifest.os && !manifest.os.includes(currentOsTag())) continue;
      this.registerExtensionInManager(entry.slug, manifest);
      loaded += 1;
    }
    return loaded;
  }

  private cloneInstallJob(job?: InternalSidecarInstallJob): ConnectorSidecarInstallJob | undefined {
    if (!job) return undefined;
    return {
      ...job.record,
      logs: [...job.record.logs],
    };
  }

  private cancelInstallJob(slug: string): void {
    const job = this.sidecarInstallJobs.get(slug);
    if (!job) return;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    if (job.child && job.child.exitCode === null && !job.child.killed) {
      try {
        job.child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.sidecarInstallJobs.delete(slug);
  }

  getSidecarInstallStatus(slug: string): ConnectorSidecarInstallStatusSnapshot {
    if (!this.state.has(slug)) {
      throw new Error(`未找到已安装的连接器扩展：${slug}`);
    }
    const manifest = this.readInstalledManifest(slug);
    if (!manifest) {
      throw new Error(`连接器扩展文件已损坏：${slug}`);
    }
    const spec = manifest.runtime.sidecar;
    const job = this.cloneInstallJob(this.sidecarInstallJobs.get(slug));
    if (!spec || !manifest.runtime.permissions.includes("process:sidecar")) {
      return {
        slug,
        configured: false,
        installed: false,
        canAutoInstall: false,
        ...(job ? { job } : {}),
      };
    }
    const probe = resolveSidecarExecutable(this.packageDirFor(slug), this.dataDirFor(slug), spec.command, this.nodePath);
    return {
      slug,
      configured: true,
      command: spec.command,
      installed: probe.found,
      ...(probe.resolvedPath ? { resolvedPath: probe.resolvedPath } : {}),
      canAutoInstall: Boolean(spec.install),
      ...(spec.install ? {
        installManager: spec.install.manager,
        installPackage: spec.install.packageName,
        ...(spec.install.description ? { installDescription: spec.install.description } : {}),
      } : {}),
      ...(job ? { job } : {}),
    };
  }

  private resolveSidecarInstallPlan(
    slug: string,
    spec: ConnectorExtensionSidecarInstallSpec,
  ): { executable: string; args: string[]; commandLine: string } {
    const dataDir = this.dataDirFor(slug);
    if (spec.manager === "npm") {
      const npmBin = resolveExecutable("npm");
      if (!npmBin) {
        throw new Error("未检测到本机 npm，请先安装 Node.js 18+ 后重试。");
      }
      const toolsDir = sidecarManagedToolsDir(dataDir);
      mkdirSync(toolsDir, { recursive: true, mode: 0o700 });
      const pkgJsonPath = join(toolsDir, "package.json");
      if (!existsSync(pkgJsonPath)) {
        writeFileSync(
          pkgJsonPath,
          JSON.stringify({ name: `keyline-sidecar-${slug}`, private: true }, null, 2),
          "utf8",
        );
      }
      const pkgSpec = `${spec.packageName}@latest`;
      return {
        executable: npmBin,
        args: ["install", "--prefix", toolsDir, "--no-audit", "--no-fund", pkgSpec],
        commandLine: `npm install --prefix <Keyline 扩展隔离目录> ${pkgSpec}`,
      };
    }
    if (spec.manager === "pypi") {
      const uv = resolveExecutable("uv");
      if (uv) {
        const args = ["tool", "install", "--upgrade", spec.packageName];
        return { executable: uv, args, commandLine: `uv ${args.join(" ")}` };
      }
      const pipx = resolveExecutable("pipx");
      if (pipx) {
        const args = ["install", "--force", spec.packageName];
        return { executable: pipx, args, commandLine: `pipx ${args.join(" ")}` };
      }
      const pip3 = resolveExecutable("pip3") ?? resolveExecutable("pip");
      if (pip3) {
        const args = ["install", "--user", "--upgrade", spec.packageName];
        return { executable: pip3, args, commandLine: `pip3 ${args.join(" ")}` };
      }
      throw new Error("未检测到 uv、pipx 或 pip3，请先安装 Python / uv 后重试。");
    }
    if (spec.manager === "homebrew") {
      const brew = resolveExecutable("brew");
      if (!brew) {
        throw new Error("未检测到 Homebrew，请先安装 brew 后重试。");
      }
      const args = ["install", spec.packageName];
      return { executable: brew, args, commandLine: `brew ${args.join(" ")}` };
    }
    throw new Error(`不支持的安装管理器：${spec.manager}`);
  }

  async startSidecarInstall(slug: string): Promise<ConnectorSidecarInstallJob> {
    if (!this.state.has(slug)) {
      throw new Error(`未找到已安装的连接器扩展：${slug}`);
    }
    const manifest = this.readInstalledManifest(slug);
    if (!manifest) {
      throw new Error(`连接器扩展文件已损坏：${slug}`);
    }
    const sidecarSpec = manifest.runtime.sidecar;
    if (!sidecarSpec || !manifest.runtime.permissions.includes("process:sidecar")) {
      throw new Error(`扩展「${manifest.name}」未声明可托管的 Sidecar 服务。`);
    }
    if (!sidecarSpec.install) {
      throw new Error(`扩展「${manifest.name}」未提供一键安装配置，请手动安装「${sidecarSpec.command}」。`);
    }

    const existingJob = this.sidecarInstallJobs.get(slug);
    if (existingJob && existingJob.record.status === "running") {
      return this.cloneInstallJob(existingJob)!;
    }

    const plan = this.resolveSidecarInstallPlan(slug, sidecarSpec.install);
    const jobId = `sidecar-install:${randomUUID().slice(0, 12)}`;
    const record: ConnectorSidecarInstallJob = {
      jobId,
      slug,
      command: sidecarSpec.command,
      manager: sidecarSpec.install.manager,
      packageName: sidecarSpec.install.packageName,
      commandLine: plan.commandLine,
      status: "running",
      logs: [`$ ${plan.commandLine}`],
      startedAt: Date.now(),
    };

    const appendLines = (chunk: string) => {
      const clean = stripAnsi(chunk);
      for (const raw of clean.split(/\r?\n/)) {
        const line = raw.trimEnd();
        if (!line.trim()) continue;
        record.logs.push(line.slice(0, 400));
        if (record.logs.length > SIDECAR_INSTALL_MAX_LOG_LINES) {
          record.logs.splice(0, record.logs.length - SIDECAR_INSTALL_MAX_LOG_LINES);
        }
      }
    };

    const child = spawn(plan.executable, plan.args, {
      env: extendedEnv({
        CI: "1",
        NO_COLOR: "1",
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
        HOMEBREW_NO_AUTO_UPDATE: "1",
      }),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const job: InternalSidecarInstallJob = { record, child };
    this.sidecarInstallJobs.set(slug, job);

    child.stdout?.on("data", (buf) => appendLines(String(buf)));
    child.stderr?.on("data", (buf) => appendLines(String(buf)));

    job.timer = setTimeout(() => {
      if (record.status !== "running") return;
      record.status = "failed";
      record.error = "安装超时（超过 5 分钟），请检查网络连接或代理配置后重试。";
      record.finishedAt = Date.now();
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, SIDECAR_INSTALL_TIMEOUT_MS);
    job.timer.unref?.();

    child.on("error", (err) => {
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = undefined;
      }
      if (record.status !== "running") return;
      record.status = "failed";
      record.error = `启动安装程序失败：${err.message}`;
      record.finishedAt = Date.now();
    });

    child.on("close", (code, signal) => {
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = undefined;
      }
      if (record.status !== "running") return;
      record.finishedAt = Date.now();
      if (code === 0) {
        clearLoginShellPathCache();
        const probe = resolveSidecarExecutable(
          this.packageDirFor(slug),
          this.dataDirFor(slug),
          sidecarSpec.command,
          this.nodePath,
        );
        if (probe.found) {
          record.status = "succeeded";
          record.installedPath = probe.resolvedPath;
          record.logs.push(`✓ 已安装 ${sidecarSpec.command}（${probe.resolvedPath ?? sidecarSpec.command}）`);
          this.onLog?.(slug, "info", `Sidecar CLI installed: ${sidecarSpec.command} -> ${probe.resolvedPath ?? ""}`);
        } else {
          record.status = "failed";
          record.error = `安装包已下载，但未检测到可执行命令「${sidecarSpec.command}」，请检查上方安装日志。`;
        }
      } else {
        const lastLog = [...record.logs].reverse().find((l) => l.trim() && !l.startsWith("$ "));
        const reason = signal ? `signal ${signal}` : `退出码 ${code ?? -1}`;
        record.status = "failed";
        record.error = lastLog ? `安装失败（${reason}）：${lastLog}` : `安装失败（${reason}），请检查网络或代理设置后重试。`;
      }
    });

    return this.cloneInstallJob(job)!;
  }

  getExtensionRecord(slug: string): ConnectorExtensionRecord | undefined {
    const entry = this.state.get(slug);
    if (!entry) return undefined;
    const manifest = this.readInstalledManifest(slug);
    if (!manifest) return undefined;
    const platform = `ext:${slug}` as ExternalConnectorPlatform;
    const iconDataUrl = this.readInstalledIconDataUrl(slug, manifest);
    const endpointCount = this.connectorManager.store.listEndpoints(platform).length;
    const activeJob = this.cloneInstallJob(this.sidecarInstallJobs.get(slug));
    let sidecarStatus: ConnectorSidecarStatus | undefined = this.adapters.get(slug)?.getSidecarStatus();
    if (!sidecarStatus && manifest.runtime.sidecar && manifest.runtime.permissions.includes("process:sidecar")) {
      const spec = manifest.runtime.sidecar;
      const probe = resolveSidecarExecutable(this.packageDirFor(slug), this.dataDirFor(slug), spec.command, this.nodePath);
      sidecarStatus = {
        configured: true,
        running: false,
        installed: probe.found,
        ...(probe.resolvedPath ? { resolvedPath: probe.resolvedPath } : {}),
        canAutoInstall: Boolean(spec.install),
        ...(spec.install ? {
          installManager: spec.install.manager,
          installPackage: spec.install.packageName,
          ...(spec.install.description ? { installDescription: spec.install.description } : {}),
        } : {}),
        command: spec.command,
        restartCount: 0,
      };
    }
    if (sidecarStatus && activeJob) {
      sidecarStatus = { ...sidecarStatus, installJob: activeJob };
    }
    return {
      slug,
      platform,
      name: manifest.name,
      shortName: manifest.shortName?.trim() || manifest.name,
      version: manifest.version,
      ...(manifest.author ? { author: manifest.author } : {}),
      category: manifest.category,
      tagline: manifest.tagline,
      enabled: entry.enabled,
      riskLevel: manifest.riskLevel ?? "standard",
      ...(manifest.riskNotice ? { riskNotice: manifest.riskNotice } : {}),
      permissions: manifest.runtime.permissions,
      role: manifest.connector.role,
      supportsQrOnboarding: Boolean(manifest.connector.capabilities.supportsQrOnboarding),
      supportsSidecar: Boolean(manifest.runtime.sidecar),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      installedAt: entry.installedAt,
      updatedAt: entry.updatedAt,
      packageDir: this.packageDirFor(slug),
      dataDir: this.dataDirFor(slug),
      fileCount: entry.fileCount,
      totalBytes: entry.totalBytes,
      checksumVerified: entry.checksumVerified,
      ...(sidecarStatus ? { sidecarStatus } : {}),
      endpointCount,
      manifest,
    };
  }

  listExtensions(): ConnectorExtensionRecord[] {
    const list: ConnectorExtensionRecord[] = [];
    for (const slug of this.state.keys()) {
      const record = this.getExtensionRecord(slug);
      if (record) list.push(record);
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async toggleExtension(slug: string, enabled: boolean): Promise<ConnectorExtensionRecord> {
    const entry = this.state.get(slug);
    if (!entry) {
      throw new Error(`未找到已安装的连接器扩展：${slug}`);
    }
    const manifest = this.readInstalledManifest(slug);
    if (!manifest) {
      throw new Error(`连接器扩展文件已损坏：${slug}`);
    }
    const platform = `ext:${slug}` as ExternalConnectorPlatform;
    entry.enabled = enabled;
    entry.updatedAt = Date.now();
    this.saveRegistryFile();

    if (enabled) {
      this.registerExtensionInManager(slug, manifest);
      for (const ep of this.connectorManager.store.listEndpoints(platform)) {
        if (ep.enabled) {
          void this.connectorManager.restartEndpoint(ep.id);
        }
      }
    } else {
      await this.connectorManager.unregisterPlugin(platform);
      this.adapters.delete(slug);
    }
    return this.getExtensionRecord(slug)!;
  }

  async uninstallExtension(slug: string, purgeData = false): Promise<{ ok: boolean }> {
    const platform = `ext:${slug}` as ExternalConnectorPlatform;
    this.cancelInstallJob(slug);
    await this.connectorManager.unregisterPlugin(platform);
    this.adapters.delete(slug);
    this.state.delete(slug);
    this.saveRegistryFile();
    rmSync(this.packageDirFor(slug), { recursive: true, force: true });
    if (purgeData) {
      rmSync(this.dataDirFor(slug), { recursive: true, force: true });
    }
    return { ok: true };
  }

  async close(): Promise<void> {
    for (const slug of [...this.sidecarInstallJobs.keys()]) {
      this.cancelInstallJob(slug);
    }
    const disposals: Promise<void>[] = [];
    for (const [slug, adapter] of this.adapters.entries()) {
      this.adapters.delete(slug);
      disposals.push(adapter.dispose());
    }
    await Promise.allSettled(disposals);
  }
}
