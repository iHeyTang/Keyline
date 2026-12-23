import { panelFocusStyle } from "./panel-focus.ts";
import {
  getPluginExtensionByCapabilitySlug,
  OFFICIAL_RESERVED_CAPABILITY_SLUGS,
  OFFICIAL_RESERVED_PLATFORMS,
  replacePluginExtension,
  type RegisteredPluginExtension,
} from "./plugin-extensions.ts";
import { parseSkill, type AgentSkill } from "../skills.ts";
import {
  isBuiltinConnectorPlatform,
  type BuiltinConnectorPlatform,
  type ConnectorPlatform,
  type ConnectorPlatformMeta,
} from "../connectors/types.ts";
import { createHash, randomUUID } from "node:crypto";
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
  statSync,
  writeFileSync,
} from "node:fs";
import { isPackageFile } from "./package-path.ts";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import {
  CLI_INSTALL_MAX_LOG_LINES,
  CLI_INSTALL_TIMEOUT_MS,
  resolveCliPackageInstallPlan,
  spawnCliInstallJob,
  type CliInstallPlan,
  type CliInstallProcessHandle,
} from "../cli-package-installer.ts";
import {
  ExternalConnectorPluginAdapter,
  FORBIDDEN_SIDECAR_COMMANDS,
  resolveSidecarExecutable,
  sidecarManagedToolsDir,
} from "../connectors/external-connector-adapter.ts";
import { buildExternalPlatformMeta } from "../connectors/platform-catalog.ts";
import { assertAppVersionCompatible, extractMinAppVersion } from "../version-compat.ts";
import type { ConnectorManager } from "../connectors/connector-manager.ts";
import type {
  ConnectorDefaultPolicies,
  ConnectorFieldSpec,
  ConnectorFieldType,
  ConnectorPlatformRole,
  ConnectorSecretFieldSpec,
  ConnectorSidecarInstallManager,
  ExternalConnectorPlatform,
  PluginConnectorContribution,
  PluginSidecarInstallJob,
} from "../connectors/types.ts";
import { clearLoginShellPathCache, runVersionProbe } from "../runtime-adapter.ts";
import {
  buildChecksumsDocument,
  createZipArchive,
  extractZipArchive,
  isZipBuffer,
  KTOOL_CHECKSUMS_FILE,
  verifyArchiveChecksums,
  type ZipReadEntry,
  type ZipWriteEntry,
} from "../ktool-zip.ts";
import type { ApplyWorkspaceChangesResult, WorkspaceDiffSummary } from "../workspace-diff.ts";
import { LOCAL_EXECUTION_BACKEND_ID, LocalExecutionBackend } from "./local-execution-backend.ts";
import { localizePluginManifest, normalizePluginLocale, sanitizePluginManifestI18n } from "./plugin-i18n.ts";
import { PluginProcessHost } from "./plugin-process.ts";
import { signPlugin, verifyPluginPublisher } from "./plugin-publisher.ts";
import { parseCapabilities } from "./capability-manifest.ts";
import {
  legacyProviderSlugFor,
  migrateOfficialBackendId,
  OFFICIAL_CONNECTOR_SLUG_RENAMES,
} from "./official-slug-migration.ts";
import { inspectPluginSkills, type PluginSkillSource } from "./plugin-skills.ts";
import {
  KEYLINE_PLUGIN_BINDINGS_FILE,
  KEYLINE_PLUGIN_ELEVATED_PERMISSIONS,
  KEYLINE_PLUGIN_MANIFEST_FILE,
  MAX_SUPPORTED_PLUGIN_SCHEMA,
  KEYLINE_PLUGIN_REGISTRY_FILE,
  KEYLINE_PLUGINS_DATA_DIR_NAME,
  KEYLINE_PLUGINS_DIR_NAME,
  type AggregatedWorkspaceContextResult,
  type AggregatedWorkspacePrepareResult,
  type AggregatedWorkspaceResolveResult,
  type ExecutionBackendDescriptor,
  type ExecutionBackendFsEntry,
  type ExecutionBackendHostTunnelResult,
  type ExecutionBackendPortForwardResult,
  type ExecutionBackendPrepareRequest,
  type ExecutionBackendPrepareResult,
  type ExecutionBackendProvider,
  type ExecutionBackendPtyAttachSpec,
  type ExecutionBackendSpawnResult,
  type ExecutionBackendSpawnSpec,
  type ExecutionIsolationStrength,
  type IslandActionButton,
  type IslandActionDescriptor,
  type IslandCompactKind,
  type IslandCompactState,
  type IslandExpandedState,
  type IslandExpandedTemplatePayload,
  type IslandExpandedUiMode,
  type IslandPluginAlert,
  type IslandTone,
  type IslandWidgetHeight,
  type IslandWidgetRuntimeState,
  type IslandWidgetSpan,
  type KeylinePluginContributes,
  type KeylinePluginImportPreview,
  type KeylinePluginManifest,
  type KeylinePluginOs,
  type KeylinePluginPermission,
  type KeylinePluginRecord,
  type KeylinePluginSidecarSpec,
  type KeylinePluginSidecarStatus,
  type PartnerExecutionBinding,
  type PluginAgentToolContribution,
  type PluginContextActionContribution,
  type PluginContextActionSlot,
  type PluginExecutionBackendContribution,
  type PluginIslandSnapshotResponse,
  type PluginIslandWidgetContribution,
  type PluginLocale,
  type PluginMicroToolContribution,
  type PluginProjectSettingsContribution,
  type PluginRuntimeEvent,
  type PluginStatusBadgeContribution,
  type PluginWorkspaceDiffContribution,
  type PluginWorkspaceHookContribution,
  type PluginWorkspaceHookEvent,
  type PluginWorkspacePanelContribution,
  type PluginWorkspacePanelSlot,
  type ProjectExecutionBinding,
  type ResolvedContextActionContribution,
  type ResolvedIslandWidgetDescriptor,
  type ResolvedPluginMicroTool,
  type ResolvedProjectSettingsSection,
  type ResolvedWorkspacePanelContribution,
  type WorkspaceContextSnapshot,
  type WorkspaceDiffApplyProviderInput,
  type WorkspaceDiffProviderInput,
  type WorkspaceDiffProviderResponse,
  type WorkspaceHookContextInput,
  type WorkspaceHookContextResult,
  type WorkspaceHookPrepareInput,
  type WorkspaceHookPrepareResult,
  type WorkspaceHookResolveInput,
  type WorkspaceHookResolveResult,
  type WorkspaceHookTeardownInput,
  type WorkspacePluginContributionsResponse,
  type WorkspaceStatusBadge,
} from "./types.ts";
import { MICRO_TOOL_TRIGGER_INTENTS, type MicroToolTriggerIntent } from "../protocol.ts";
import { MICRO_TOOL_ALLOWED_PERMISSIONS } from "../micro-tool-host-api.ts";
import { evaluateWhenClause } from "./when-clause.ts";

const MAX_PACKAGE_FILES = 1_024;
const MAX_PACKAGE_BYTES = 96 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 48 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 512 * 1024;
const MAX_DEPTH = 10;

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_PACKAGE_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]{0,127}$/i;
const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_SIDECAR_INSTALL_MANAGERS = new Set<ConnectorSidecarInstallManager>(["npm", "pypi", "homebrew"]);
const ALLOWED_FIELD_TYPES = new Set<ConnectorFieldType>(["text", "url", "number", "boolean", "select", "textarea"]);
const ALLOWED_OS = new Set<KeylinePluginOs>(["macos", "windows", "linux"]);
const ALLOWED_PERMISSIONS = new Set<KeylinePluginPermission>([
  "net:localhost",
  "net:all",
  "fs:data",
  "fs:project",
  "process:sidecar",
  "process:exec",
  "pty:spawn",
  "workspace:hooks",
  "workspace:backend",
  "ui:webview",
  "storage",
  "secrets",
]);
const ELEVATED_PERM_SET = new Set<KeylinePluginPermission>(KEYLINE_PLUGIN_ELEVATED_PERMISSIONS);
const ALLOWED_PANEL_SLOTS = new Set<PluginWorkspacePanelSlot>(["conversation.sidebar", "conversation.bottom_drawer"]);
const ALLOWED_ACTION_SLOTS = new Set<PluginContextActionSlot>([
  "async_command.actions",
  "workspace_diff.actions",
  "run_step.actions",
  "desk.header",
]);
const ALLOWED_ISOLATION = new Set<ExecutionIsolationStrength>(["process", "container", "remote_vm"]);
const ALLOWED_CONNECTOR_ROLES = new Set<ConnectorPlatformRole>(["im_chat", "account_bridge", "feed"]);
const ALLOWED_ISLAND_COMPACT_KINDS = new Set<IslandCompactKind>(["dot", "ring", "metric", "progress", "ticker"]);
const ALLOWED_ISLAND_EXPANDED_UI = new Set<IslandExpandedUiMode>(["template", "a2ui", "webview"]);
const ALLOWED_ISLAND_SPANS = new Set<IslandWidgetSpan>(["half", "full"]);
const ALLOWED_ISLAND_HEIGHTS = new Set<IslandWidgetHeight>(["sm", "md"]);
const ALLOWED_ISLAND_TONES = new Set<IslandTone>(["neutral", "accent", "ok", "warn", "danger"]);
const MAX_ISLAND_ALERTS = 32;
const MAX_ISLAND_EXPANDED_BYTES = 128 * 1024;

function normalizeIslandTone(raw: unknown, fallback: IslandTone = "neutral"): IslandTone {
  return typeof raw === "string" && ALLOWED_ISLAND_TONES.has(raw as IslandTone)
    ? (raw as IslandTone)
    : fallback;
}

function sanitizeIslandAction(raw: unknown): IslandActionDescriptor | undefined {
  if (!isPlainObject(raw)) return undefined;
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  if (kind === "rpc") {
    const method = typeof raw.method === "string" ? raw.method.trim().slice(0, 80) : "";
    if (!method) return undefined;
    const params = isPlainObject(raw.params) ? raw.params : undefined;
    return { kind: "rpc", method, ...(params ? { params } : {}) };
  }
  if (kind === "open_workspace") {
    const target = isPlainObject(raw.target) ? raw.target : undefined;
    return { kind: "open_workspace", ...(target ? { target } : {}) };
  }
  if (kind === "open_panel") {
    const panelId = typeof raw.panelId === "string" && SAFE_ID_RE.test(raw.panelId.trim()) ? raw.panelId.trim() : "";
    if (!panelId) return undefined;
    const pluginSlug = typeof raw.pluginSlug === "string" && SLUG_RE.test(raw.pluginSlug.trim().toLowerCase())
      ? raw.pluginSlug.trim().toLowerCase()
      : undefined;
    const payload = isPlainObject(raw.payload) ? raw.payload : undefined;
    return { kind: "open_panel", ...(pluginSlug ? { pluginSlug } : {}), panelId, ...(payload ? { payload } : {}) };
  }
  if (kind === "open_url") {
    const url = typeof raw.url === "string" ? raw.url.trim().slice(0, 1024) : "";
    if (!/^https?:\/\//i.test(url)) return undefined;
    const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 80) : undefined;
    return { kind: "open_url", url, ...(title ? { title } : {}) };
  }
  if (kind === "copy") {
    const text = typeof raw.text === "string" ? raw.text.slice(0, 4096) : "";
    if (!text) return undefined;
    return { kind: "copy", text };
  }
  if (kind === "reveal_path") {
    const path = typeof raw.path === "string" ? raw.path.trim().slice(0, 1024) : "";
    if (!path) return undefined;
    return { kind: "reveal_path", path };
  }
  return undefined;
}

function sanitizeIslandActionButtons(raw: unknown, maxLen = 4): IslandActionButton[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: IslandActionButton[] = [];
  for (const item of raw) {
    if (out.length >= maxLen || !isPlainObject(item)) continue;
    const action = sanitizeIslandAction(item.action);
    const label = typeof item.label === "string" ? item.label.trim().slice(0, 32) : "";
    if (!action || !label) continue;
    const id = typeof item.id === "string" && SAFE_ID_RE.test(item.id.trim())
      ? item.id.trim()
      : `act_${out.length + 1}`;
    const icon = typeof item.icon === "string" && item.icon.trim() ? item.icon.trim().slice(0, 32) : undefined;
    out.push({
      id,
      label,
      ...(icon ? { icon } : {}),
      tone: normalizeIslandTone(item.tone, "neutral"),
      action,
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeIslandCompactState(raw: unknown): IslandCompactState | undefined {
  if (!isPlainObject(raw)) return undefined;
  const kind = typeof raw.kind === "string" && ALLOWED_ISLAND_COMPACT_KINDS.has(raw.kind as IslandCompactKind)
    ? (raw.kind as IslandCompactKind)
    : undefined;
  const icon = typeof raw.icon === "string" && raw.icon.trim() ? raw.icon.trim().slice(0, 32) : undefined;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 28) : undefined;
  const value = typeof raw.value === "string" && raw.value.trim() ? raw.value.trim().slice(0, 20) : undefined;
  const percent = typeof raw.percent === "number" && Number.isFinite(raw.percent)
    ? Math.max(0, Math.min(100, Math.round(raw.percent)))
    : undefined;
  const tone = raw.tone !== undefined ? normalizeIslandTone(raw.tone, "neutral") : undefined;
  const pulse = typeof raw.pulse === "boolean" ? raw.pulse : undefined;
  const tooltip = typeof raw.tooltip === "string" && raw.tooltip.trim() ? raw.tooltip.trim().slice(0, 140) : undefined;
  if (!kind && !icon && !label && !value && percent === undefined) return undefined;
  return {
    ...(kind ? { kind } : {}),
    ...(icon ? { icon } : {}),
    ...(label ? { label } : {}),
    ...(value ? { value } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(tone ? { tone } : {}),
    ...(pulse !== undefined ? { pulse } : {}),
    ...(tooltip ? { tooltip } : {}),
  };
}

function sanitizeIslandExpandedTemplate(raw: unknown): IslandExpandedTemplatePayload | undefined {
  if (!isPlainObject(raw)) return undefined;
  const template = typeof raw.template === "string" ? raw.template.trim() : "";
  if (template === "ring-grid" && Array.isArray(raw.rings)) {
    const rings = raw.rings
      .filter((r): r is Record<string, unknown> => isPlainObject(r))
      .slice(0, 12)
      .map((r, idx) => {
        const label = typeof r.label === "string" && r.label.trim() ? r.label.trim().slice(0, 24) : `#${idx + 1}`;
        const valueText = typeof r.valueText === "string" ? r.valueText.trim().slice(0, 20) : "";
        const percent = typeof r.percent === "number" && Number.isFinite(r.percent)
          ? Math.max(0, Math.min(100, Math.round(r.percent)))
          : undefined;
        const icon = typeof r.icon === "string" && r.icon.trim() ? r.icon.trim().slice(0, 32) : undefined;
        const detail = typeof r.detail === "string" && r.detail.trim() ? r.detail.trim().slice(0, 120) : undefined;
        const action = sanitizeIslandAction(r.action);
        return {
          id: typeof r.id === "string" && r.id.trim() ? r.id.trim().slice(0, 48) : `ring_${idx + 1}`,
          label,
          valueText,
          ...(percent !== undefined ? { percent } : {}),
          tone: normalizeIslandTone(r.tone, "neutral"),
          ...(icon ? { icon } : {}),
          ...(detail ? { detail } : {}),
          ...(action ? { action } : {}),
        };
      });
    return { template: "ring-grid", rings };
  }
  if (template === "metric-tiles" && Array.isArray(raw.tiles)) {
    const tiles = raw.tiles
      .filter((t): t is Record<string, unknown> => isPlainObject(t))
      .slice(0, 8)
      .map((t, idx) => {
        const action = sanitizeIslandAction(t.action);
        return {
          id: typeof t.id === "string" && t.id.trim() ? t.id.trim().slice(0, 48) : `tile_${idx + 1}`,
          label: typeof t.label === "string" ? t.label.trim().slice(0, 32) : "",
          value: typeof t.value === "string" ? t.value.trim().slice(0, 32) : "",
          ...(typeof t.sublabel === "string" && t.sublabel.trim() ? { sublabel: t.sublabel.trim().slice(0, 48) } : {}),
          tone: normalizeIslandTone(t.tone, "neutral"),
          ...(action ? { action } : {}),
        };
      })
      .filter((t) => t.label || t.value);
    return { template: "metric-tiles", tiles };
  }
  if (template === "status-list" && Array.isArray(raw.items)) {
    const items = raw.items
      .filter((item): item is Record<string, unknown> => isPlainObject(item))
      .slice(0, 12)
      .map((item, idx) => {
        const action = sanitizeIslandAction(item.action);
        return {
          id: typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 48) : `item_${idx + 1}`,
          title: typeof item.title === "string" ? item.title.trim().slice(0, 72) : "",
          ...(typeof item.subtitle === "string" && item.subtitle.trim() ? { subtitle: item.subtitle.trim().slice(0, 100) } : {}),
          ...(typeof item.badge === "string" && item.badge.trim() ? { badge: item.badge.trim().slice(0, 24) } : {}),
          tone: normalizeIslandTone(item.tone, "neutral"),
          ...(typeof item.actionLabel === "string" && item.actionLabel.trim() ? { actionLabel: item.actionLabel.trim().slice(0, 24) } : {}),
          ...(action ? { action } : {}),
        };
      })
      .filter((item) => item.title);
    const emptyText = typeof raw.emptyText === "string" && raw.emptyText.trim() ? raw.emptyText.trim().slice(0, 120) : undefined;
    return { template: "status-list", items, ...(emptyText ? { emptyText } : {}) };
  }
  if (template === "media-bar") {
    const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 72) : "";
    if (!title) return undefined;
    const subtitle = typeof raw.subtitle === "string" && raw.subtitle.trim() ? raw.subtitle.trim().slice(0, 96) : undefined;
    const progress = typeof raw.progress === "number" && Number.isFinite(raw.progress)
      ? Math.max(0, Math.min(100, Math.round(raw.progress)))
      : undefined;
    const actions = sanitizeIslandActionButtons(raw.actions, 4);
    return {
      template: "media-bar",
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(progress !== undefined ? { progress } : {}),
      tone: normalizeIslandTone(raw.tone, "accent"),
      ...(actions ? { actions } : {}),
    };
  }
  return undefined;
}

function sanitizeIslandExpandedState(
  raw: unknown,
  allowedUi: IslandExpandedUiMode | undefined,
): IslandExpandedState | undefined {
  if (!isPlainObject(raw) || !allowedUi) return undefined;
  const ui = typeof raw.ui === "string" ? raw.ui.trim() : allowedUi;
  if (ui !== allowedUi) return undefined;
  try {
    if (Buffer.byteLength(JSON.stringify(raw), "utf8") > MAX_ISLAND_EXPANDED_BYTES) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (ui === "template") {
    const payload = sanitizeIslandExpandedTemplate(raw.payload);
    if (!payload) return undefined;
    const footerActions = sanitizeIslandActionButtons(raw.footerActions, 4);
    return { ui: "template", payload, ...(footerActions ? { footerActions } : {}) };
  }
  if (ui === "a2ui") {
    if (!isPlainObject(raw.surface)) return undefined;
    return { ui: "a2ui", surface: raw.surface as unknown as IslandExpandedState extends { ui: "a2ui"; surface: infer S } ? S : never };
  }
  if (ui === "webview") {
    const data = isPlainObject(raw.data) ? raw.data : undefined;
    return { ui: "webview", ...(data ? { data } : {}) };
  }
  return undefined;
}

export function currentOsTag(): KeylinePluginOs {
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

function parseFieldSpecs(rawFields: unknown, maxLen = 32): ConnectorFieldSpec[] {
  if (!Array.isArray(rawFields)) return [];
  if (rawFields.length > maxLen) throw new Error(`configFields 数量超过上限（${maxLen}）。`);
  return rawFields.map((item) => {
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

function parseSecretFieldSpecs(rawFields: unknown, maxLen = 16): ConnectorSecretFieldSpec[] {
  if (!Array.isArray(rawFields)) return [];
  if (rawFields.length > maxLen) throw new Error(`secretFields 数量超过上限（${maxLen}）。`);
  return rawFields.map((item) => {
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

function parseSidecarSpec(
  rawSidecar: unknown,
  permissions: readonly KeylinePluginPermission[],
): KeylinePluginSidecarSpec | undefined {
  if (rawSidecar === undefined) return undefined;
  if (!isPlainObject(rawSidecar)) throw new Error("manifest.runtime.sidecar 必须是对象。");
  if (!permissions.includes("process:sidecar")) {
    throw new Error("声明 runtime.sidecar 时必须在 runtime.permissions 中包含 \"process:sidecar\"。");
  }
  const cmd = typeof rawSidecar.command === "string" ? rawSidecar.command.trim() : "";
  if (!cmd) throw new Error("manifest.runtime.sidecar.command 不能为空。");
  if (cmd.includes("/")) {
    if (!safeRelativePath(cmd)) {
      throw new Error(`manifest.runtime.sidecar.command 相对路径非法：${cmd}`);
    }
  } else if (!SAFE_ID_RE.test(cmd) || FORBIDDEN_SIDECAR_COMMANDS.has(cmd.toLowerCase())) {
    throw new Error(`安全策略拒绝的 Sidecar 命令：${cmd}`);
  }
  const args = Array.isArray(rawSidecar.args) ? rawSidecar.args.map((a) => String(a)).slice(0, 64) : undefined;
  const env = isPlainObject(rawSidecar.env)
    ? Object.fromEntries(
      Object.entries(rawSidecar.env)
        .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k))
        .map(([k, v]) => [k, String(v)]),
    )
    : undefined;
  const healthcheckUrl = typeof rawSidecar.healthcheckUrl === "string" && rawSidecar.healthcheckUrl.trim()
    ? rawSidecar.healthcheckUrl.trim().slice(0, 512)
    : undefined;
  const socketPath = typeof rawSidecar.socketPath === "string" && rawSidecar.socketPath.trim()
    ? rawSidecar.socketPath.trim().slice(0, 512)
    : undefined;
  const startupTimeoutRaw = Number(rawSidecar.startupTimeoutMs);
  const startupTimeoutMs = Number.isFinite(startupTimeoutRaw) && startupTimeoutRaw >= 1_000
    ? Math.min(Math.floor(startupTimeoutRaw), 30_000)
    : undefined;
  const toggleConfigKey = typeof rawSidecar.toggleConfigKey === "string" && FIELD_KEY_RE.test(rawSidecar.toggleConfigKey.trim())
    ? rawSidecar.toggleConfigKey.trim()
    : undefined;

  let install: KeylinePluginSidecarSpec["install"];
  if (rawSidecar.install !== undefined) {
    if (!isPlainObject(rawSidecar.install)) throw new Error("manifest.runtime.sidecar.install 必须是对象。");
    const rawManager = typeof rawSidecar.install.manager === "string" ? rawSidecar.install.manager.trim().toLowerCase() : "";
    if (!ALLOWED_SIDECAR_INSTALL_MANAGERS.has(rawManager as ConnectorSidecarInstallManager)) {
      throw new Error(`不支持的 Sidecar 安装管理器：${rawManager || "(空)"}`);
    }
    const pkg = typeof rawSidecar.install.packageName === "string" ? rawSidecar.install.packageName.trim() : "";
    if (!pkg || pkg.includes("..") || !SAFE_PACKAGE_NAME_RE.test(pkg)) {
      throw new Error(`安全策略拒绝的 Sidecar 安装包名称：${pkg || "(空)"}`);
    }
    const desc = typeof rawSidecar.install.description === "string" && rawSidecar.install.description.trim()
      ? rawSidecar.install.description.trim().slice(0, 240)
      : undefined;
    install = {
      manager: rawManager as ConnectorSidecarInstallManager,
      packageName: pkg,
      ...(desc ? { description: desc } : {}),
    };
  }

  return {
    command: cmd,
    ...(args ? { args } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(healthcheckUrl ? { healthcheckUrl } : {}),
    ...(socketPath ? { socketPath } : {}),
    ...(typeof rawSidecar.detached === "boolean" ? { detached: rawSidecar.detached } : {}),
    ...(startupTimeoutMs ? { startupTimeoutMs } : {}),
    ...(typeof rawSidecar.autoStart === "boolean" ? { autoStart: rawSidecar.autoStart } : {}),
    ...(toggleConfigKey ? { toggleConfigKey } : {}),
    ...(rawSidecar.restartPolicy === "never" || rawSidecar.restartPolicy === "on-failure"
      ? { restartPolicy: rawSidecar.restartPolicy }
      : {}),
    ...(install ? { install } : {}),
  };
}

function installedPackageDigest(entries: readonly { name: string; data: Buffer }[]): string {
  const files = entries.map(({ name, data }) => [name, createHash("sha256").update(data).digest("hex")]);
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

function parseConnectorContributions(
  rawConnectors: unknown,
  slug: string,
  schemaVersion: number,
): PluginConnectorContribution[] {
  if (!Array.isArray(rawConnectors)) return [];
  if (rawConnectors.length > 8) {
    throw new Error("contributes.connectors 数量超过上限（8）。");
  }
  return rawConnectors.map((conn) => {
    if (!isPlainObject(conn)) {
      throw new Error("contributes.connectors 条目格式非法。");
    }
    const id = typeof conn.id === "string" && conn.id.trim() ? conn.id.trim() : undefined;
    if (id && !SAFE_ID_RE.test(id)) {
      throw new Error(`contributes.connectors.id 非法：${id}`);
    }
    let platformId: BuiltinConnectorPlatform | undefined;
    if (conn.platformId !== undefined) {
      if (schemaVersion < 4) {
        throw new Error("platformId 声明需要 schemaVersion >= 4。");
      }
      const rawPid = typeof conn.platformId === "string" ? conn.platformId.trim() : "";
      if (!isBuiltinConnectorPlatform(rawPid) || OFFICIAL_RESERVED_PLATFORMS[slug] !== rawPid) {
        throw new Error(`只有对应的官方插件才能声明保留平台标识：${rawPid || "(空)"}`);
      }
      platformId = rawPid;
    }
    const role = typeof conn.role === "string" && ALLOWED_CONNECTOR_ROLES.has(conn.role as ConnectorPlatformRole)
      ? (conn.role as ConnectorPlatformRole)
      : null;
    if (!role) {
      throw new Error("contributes.connectors.role 必须是 im_chat、account_bridge 或 feed。");
    }
    if (!isPlainObject(conn.capabilities)) {
      throw new Error("contributes.connectors.capabilities 缺失。");
    }
    const rawCaps = conn.capabilities;
    const ingestion = Array.isArray(rawCaps.ingestion)
      ? rawCaps.ingestion.filter((v): v is "push_ws" | "pull_poll" => v === "push_ws" || v === "pull_poll")
      : [];
    const accountOnly = conn.accountOnly === true;
    if (ingestion.length === 0 && !accountOnly) {
      throw new Error("contributes.connectors.capabilities.ingestion 至少包含 push_ws 或 pull_poll。");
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
    const configFields = conn.configFields !== undefined ? parseFieldSpecs(conn.configFields, 32) : undefined;
    const secretFields = conn.secretFields !== undefined ? parseSecretFieldSpecs(conn.secretFields, 16) : undefined;
    const strList = (v: unknown, max = 16) => Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim().slice(0, 64)).slice(0, max)
      : undefined;
    const pushAliases = strList(conn.pushAliases);
    const channelAliases = strList(conn.channelAliases);
    const legacyConfigSecrets = strList(conn.legacyConfigSecrets);
    const stripProactiveMetadataKeys = strList(conn.stripProactiveMetadataKeys);
    const threadReferenceKeys = strList(conn.threadReferenceKeys);
    const threadIdPrefixes = strList(conn.threadIdPrefixes);
    let qr: PluginConnectorContribution["qr"];
    if (isPlainObject(conn.qr)) {
      const options = isPlainObject(conn.qr.options)
        ? Object.fromEntries(
            Object.entries(conn.qr.options).flatMap(([k, v]) => {
              if (!FIELD_KEY_RE.test(k) || !isPlainObject(v) || !Array.isArray(v.enum) || typeof v.default !== "string") return [];
              const vals = v.enum.filter((x): x is string => typeof x === "string" && x.length > 0);
              return vals.length ? [[k, { enum: vals, default: v.default }]] : [];
            }),
          )
        : undefined;
      const cardTemplates = isPlainObject(conn.qr.cardTemplates)
        ? Object.fromEntries(
            Object.entries(conn.qr.cardTemplates).flatMap(([k, v]) => {
              if (!isPlainObject(v) || typeof v.title !== "string" || typeof v.description !== "string") return [];
              return [[k, v as { title: string; description: string; [key: string]: unknown }]];
            }),
          )
        : undefined;
      if ((options && Object.keys(options).length) || (cardTemplates && Object.keys(cardTemplates).length)) {
        qr = {
          ...(options && Object.keys(options).length ? { options } : {}),
          ...(cardTemplates && Object.keys(cardTemplates).length ? { cardTemplates } : {}),
        };
      }
    }

    return {
      ...(id ? { id } : {}),
      ...(platformId ? { platformId } : {}),
      role,
      capabilities: {
        ingestion,
        identities: identities.length > 0 ? identities : ["bot"],
        outbound: {
          canReply: rawOutbound.canReply !== false,
          canSendProactive: Boolean(rawOutbound.canSendProactive),
          supportsThreads: Boolean(rawOutbound.supportsThreads),
          supportsInteractiveCard: Boolean(rawOutbound.supportsInteractiveCard),
          ...(typeof rawOutbound.supportsHandoffCard === "boolean" ? { supportsHandoffCard: rawOutbound.supportsHandoffCard } : {}),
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
        ? { defaultPolicies: conn.defaultPolicies as ConnectorDefaultPolicies }
        : {}),
      ...(configFields ? { configFields } : {}),
      ...(secretFields ? { secretFields } : {}),
      ...(typeof conn.identityField === "string" && FIELD_KEY_RE.test(conn.identityField) ? { identityField: conn.identityField } : {}),
      ...(typeof conn.typingIndicator === "boolean" ? { typingIndicator: conn.typingIndicator } : {}),
      ...(typeof conn.shortQrPoll === "boolean" ? { shortQrPoll: conn.shortQrPoll } : {}),
      ...(typeof conn.canSendProactive === "boolean" ? { canSendProactive: conn.canSendProactive } : {}),
      ...(pushAliases?.length ? { pushAliases } : {}),
      ...(channelAliases?.length ? { channelAliases } : {}),
      ...(typeof conn.verifySendsMessage === "boolean" ? { verifySendsMessage: conn.verifySendsMessage } : {}),
      ...(accountOnly ? { accountOnly: true } : {}),
      ...(typeof conn.defaultPushTarget === "string" && conn.defaultPushTarget.trim() ? { defaultPushTarget: conn.defaultPushTarget.trim().slice(0, 120) } : {}),
      ...(typeof conn.subscriptionSlug === "string" && conn.subscriptionSlug.trim() ? { subscriptionSlug: conn.subscriptionSlug.trim().slice(0, 80) } : {}),
      ...(typeof conn.webhookHistory === "boolean" ? { webhookHistory: conn.webhookHistory } : {}),
      ...(typeof conn.webhookSigningKey === "boolean" ? { webhookSigningKey: conn.webhookSigningKey } : {}),
      ...(legacyConfigSecrets?.length ? { legacyConfigSecrets } : {}),
      ...(stripProactiveMetadataKeys?.length ? { stripProactiveMetadataKeys } : {}),
      ...(typeof conn.updatableMessageIdPattern === "string" && conn.updatableMessageIdPattern.trim()
        ? { updatableMessageIdPattern: conn.updatableMessageIdPattern.trim().slice(0, 120) }
        : {}),
      ...(threadReferenceKeys?.length ? { threadReferenceKeys } : {}),
      ...(threadIdPrefixes?.length ? { threadIdPrefixes } : {}),
      ...(qr ? { qr } : {}),
    };
  });
}

/**
 * v1 remains a separate path: unknown fields must never silently grant permissions.
 */
export function validateKeylinePluginManifest(raw: unknown): KeylinePluginManifest {
  if (!isPlainObject(raw)) {
    throw new Error("manifest.json 必须是合法的 JSON 对象。");
  }

  if (typeof raw.schemaVersion === "number" && raw.schemaVersion > MAX_SUPPORTED_PLUGIN_SCHEMA) {
    throw new Error(
      `该插件需要更新版本的 Keyline（插件格式 v${raw.schemaVersion}，当前最高支持 v${MAX_SUPPORTED_PLUGIN_SCHEMA}），请先升级 Keyline 后再安装。`,
    );
  }
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2 && raw.schemaVersion !== 3 && raw.schemaVersion !== 4) {
    throw new Error("不支持的 Keyline Plugin schemaVersion（当前支持 1、2、3、4）。");
  }
  if (raw.kind !== "plugin") {
    throw new Error("manifest.json 缺少 kind: \"plugin\"。");
  }

  const slug = typeof raw.slug === "string" ? raw.slug.trim().toLowerCase() : "";
  if (!SLUG_RE.test(slug)) {
    throw new Error("插件 slug 无效（需 2~48 位小写字母、数字、点、下划线或连字符）。");
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 80) {
    throw new Error("插件 name 不能为空且不能超过 80 字符。");
  }
  const shortName = typeof raw.shortName === "string" && raw.shortName.trim()
    ? raw.shortName.trim().slice(0, 32)
    : undefined;
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version || version.length > 40) {
    throw new Error("插件 version 不能为空。");
  }
  const author = typeof raw.author === "string" && raw.author.trim() ? raw.author.trim().slice(0, 80) : undefined;
  const category = typeof raw.category === "string" && raw.category.trim() ? raw.category.trim().slice(0, 40) : "能力插件";
  const tagline = typeof raw.tagline === "string" ? raw.tagline.trim().slice(0, 240) : "";
  if (!tagline) {
    throw new Error("插件 tagline 简介不能为空。");
  }
  const icon = typeof raw.icon === "string" && raw.icon.trim() ? raw.icon.trim() : undefined;
  if (icon && !safeRelativePath(icon)) {
    throw new Error(`插件 icon 路径非法：${icon}`);
  }

  let osList: KeylinePluginOs[] | undefined;
  if (raw.os !== undefined) {
    if (!Array.isArray(raw.os) || raw.os.length === 0) throw new Error("manifest.os 必须为非空数组。");
    osList = [];
    for (const item of raw.os) {
      const tag = String(item).trim().toLowerCase() as KeylinePluginOs;
      if (!ALLOWED_OS.has(tag)) throw new Error(`不支持的 os 标识：${tag}`);
      osList.push(tag);
    }
  }

  if (!isPlainObject(raw.runtime)) {
    throw new Error("manifest.json 缺少 runtime 配置块。");
  }
  const rt = raw.runtime;
  const mode = rt.mode === "declarative"
    ? "declarative"
    : rt.mode === "sandbox-fn"
      ? "sandbox-fn"
      : "daemon";
  if (rt.transport !== undefined && rt.transport !== "stdio") {
    throw new Error("manifest.runtime.transport 当前仅支持 \"stdio\"。");
  }
  const entry = typeof rt.entry === "string" ? rt.entry.trim() : "";
  if (mode === "declarative") {
    if (entry && !safeRelativePath(entry)) {
      throw new Error(`manifest.runtime.entry 路径非法：${entry}`);
    }
  } else if (!safeRelativePath(entry)) {
    throw new Error(`manifest.runtime.entry 路径非法：${entry}`);
  }
  if (!Array.isArray(rt.permissions)) {
    throw new Error("manifest.runtime.permissions 必须为数组。");
  }
  const permissions: KeylinePluginPermission[] = [];
  for (const p of rt.permissions) {
    const perm = String(p).trim() as KeylinePluginPermission;
    if (!ALLOWED_PERMISSIONS.has(perm)) {
      throw new Error(`不支持的插件权限：${perm}`);
    }
    if (!permissions.includes(perm)) permissions.push(perm);
  }
  const sidecar = parseSidecarSpec(rt.sidecar, permissions);
  const startOnEnable = rt.startOnEnable === true;
  if (startOnEnable && (mode !== "daemon" || !sidecar || sidecar.detached || sidecar.autoStart === false)) {
    throw new Error("runtime.startOnEnable requires an automatically started, managed sidecar.");
  }

  if (!isPlainObject(raw.contributes)) {
    throw new Error("manifest.json 缺少 contributes 能力贡献块。");
  }
  const rawC = raw.contributes;
  const contributes: KeylinePluginContributes = {};
  if (rawC.provider !== undefined) {
    throw new Error("已停止支持主进程内 provider 加载，请安装统一进程外规范（schemaVersion: 4）插件包。");
  }

  if (Array.isArray(rawC.connectors) && rawC.connectors.length > 0) {
    contributes.connectors = parseConnectorContributions(rawC.connectors, slug, raw.schemaVersion);
  }
  if (raw.schemaVersion >= 2) {
    if (slug.startsWith("builtin-")) throw new Error("不能覆盖内置账号提供方。");
    const ids = (contributes.connectors ?? []).map((c) => c.id ?? "default");
    if (new Set(ids).size !== ids.length) throw new Error("连接器标识重复。");
    const hasCapabilityDecl = raw.schemaVersion < 4
      || rawC.accounts !== undefined
      || rawC.actions !== undefined
      || rawC.resources !== undefined
      || rawC.eventSources !== undefined
      || rawC.webApps !== undefined
      || rawC.skills !== undefined;
    if (hasCapabilityDecl) {
      if (!permissions.includes("net:all")) throw new Error("外部能力需要 net:all 权限。");
      Object.assign(contributes, parseCapabilities(rawC, ids));
    }
    if (rawC.capabilitySlug !== undefined) {
      if (raw.schemaVersion < 4 || typeof rawC.capabilitySlug !== "string" || OFFICIAL_RESERVED_CAPABILITY_SLUGS[slug] !== rawC.capabilitySlug) {
        throw new Error("只有对应的官方插件才能声明保留能力标识。");
      }
      contributes.capabilitySlug = rawC.capabilitySlug;
    }
  }
  if (raw.schemaVersion >= 4) {
    if (typeof rawC.connectorUi === "string" && rawC.connectorUi.trim()) {
      const uiPath = rawC.connectorUi.trim();
      if (!safeRelativePath(uiPath) || !uiPath.endsWith(".json")) {
        throw new Error(`contributes.connectorUi 路径非法：${uiPath}`);
      }
      contributes.connectorUi = uiPath;
    }
    if (Array.isArray(rawC.legacySkills) && rawC.legacySkills.length > 0) {
      contributes.legacySkills = rawC.legacySkills.map((item) => {
        if (!isPlainObject(item) || typeof item.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id)) {
          throw new Error("legacySkills 需要合法的小写标识。");
        }
        if (item.path !== `skills/${item.id}/SKILL.md`) {
          throw new Error(`legacySkills 入口必须为 skills/${item.id}/SKILL.md`);
        }
        return {
          id: item.id,
          path: item.path,
          ...(typeof item.title === "string" && item.title.trim() ? { title: item.title.trim().slice(0, 120) } : {}),
          ...(typeof item.summary === "string" && item.summary.trim() ? { summary: item.summary.trim().slice(0, 160) } : {}),
        };
      });
    }
    if (isPlainObject(rawC.legacyGuidance)) {
      const skillIds = Array.isArray(rawC.legacyGuidance.skillIds)
        ? rawC.legacyGuidance.skillIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const ownedMcpServers = Array.isArray(rawC.legacyGuidance.ownedMcpServers)
        ? rawC.legacyGuidance.ownedMcpServers.filter(isPlainObject).map((s) => ({
            ...(typeof s.id === "string" && s.id.trim() ? { id: s.id.trim() } : {}),
            ...(typeof s.argContains === "string" && s.argContains.trim() ? { argContains: s.argContains.trim() } : {}),
          }))
        : undefined;
      contributes.legacyGuidance = {
        skillIds,
        ...(ownedMcpServers?.length ? { ownedMcpServers } : {}),
        ...(rawC.legacyGuidance.hasDynamicPrompt === true ? { hasDynamicPrompt: true } : {}),
        ...(rawC.legacyGuidance.hasWritableDirs === true ? { hasWritableDirs: true } : {}),
      };
    }
    if (isPlainObject(rawC.workspaceRpc) && Array.isArray(rawC.workspaceRpc.methods)) {
      const methods = rawC.workspaceRpc.methods.filter((m): m is string => typeof m === "string" && /^[a-z][a-z0-9_]{1,63}$/.test(m));
      const setupMethods = Array.isArray(rawC.workspaceRpc.setupMethods)
        ? rawC.workspaceRpc.setupMethods.filter((m): m is string => typeof m === "string" && methods.includes(m))
        : undefined;
      if (methods.length) {
        contributes.workspaceRpc = { methods, ...(setupMethods?.length ? { setupMethods } : {}) };
      }
    }
    if (Array.isArray(rawC.microToolHostApis) && rawC.microToolHostApis.length > 0) {
      contributes.microToolHostApis = rawC.microToolHostApis.map((item) => {
        if (!isPlainObject(item) || typeof item.method !== "string" || !/^keyline\.[a-zA-Z0-9_.]+\.[a-zA-Z0-9_]+$/.test(item.method)) {
          throw new Error("microToolHostApis.method 非法。");
        }
        const permission = typeof item.permission === "string" && item.permission.trim() ? item.permission.trim() : "";
        if (!permission) throw new Error(`microToolHostApis[${item.method}] 缺少 permission。`);
        return {
          method: item.method,
          permission,
          description: typeof item.description === "string" ? item.description.trim().slice(0, 240) : item.method,
          riskLevel: item.riskLevel === "write" ? "write" : "read",
          ...(typeof item.auditCategory === "string" && item.auditCategory.trim()
            ? { auditCategory: item.auditCategory.trim() as NonNullable<KeylinePluginContributes["microToolHostApis"]>[number]["auditCategory"] }
            : {}),
          ...(Array.isArray(item.requiredArgs)
            ? { requiredArgs: item.requiredArgs.filter((a): a is string => typeof a === "string" && a.trim().length > 0) }
            : {}),
        };
      });
    }
    if (isPlainObject(rawC.legacyTools) && typeof rawC.legacyTools.platform === "string" && Array.isArray(rawC.legacyTools.tools)) {
      const lt = rawC.legacyTools;
      const ltPlatform = String(lt.platform).trim();
      const ltTools = lt.tools as unknown[];
      contributes.legacyTools = {
        platform: ltPlatform,
        ...(typeof lt.slug === "string" && lt.slug.trim() ? { slug: lt.slug.trim() } : {}),
        ...(isPlainObject(lt.toolset) && typeof lt.toolset.id === "string" && typeof lt.toolset.matchPattern === "string"
          ? {
              toolset: {
                id: lt.toolset.id.trim(),
                summary: typeof lt.toolset.summary === "string" ? lt.toolset.summary.trim().slice(0, 240) : lt.toolset.id.trim(),
                ...(typeof lt.toolset.skillHint === "string" && lt.toolset.skillHint.trim() ? { skillHint: lt.toolset.skillHint.trim() } : {}),
                matchPattern: lt.toolset.matchPattern,
                ...(lt.toolset.matchProjectUrls === true ? { matchProjectUrls: true } : {}),
              },
            }
          : {}),
        ...(isPlainObject(lt.aliases)
          ? { aliases: Object.fromEntries(Object.entries(lt.aliases).filter(([, v]) => typeof v === "string") as [string, string][]) }
          : {}),
        ...(Array.isArray(lt.normalizeRules) ? { normalizeRules: lt.normalizeRules as NonNullable<KeylinePluginContributes["legacyTools"]>["normalizeRules"] } : {}),
        ...(typeof lt.wantsBrowserExcludePattern === "string" && lt.wantsBrowserExcludePattern.trim()
          ? { wantsBrowserExcludePattern: lt.wantsBrowserExcludePattern.trim() }
          : {}),
        ...(Array.isArray(lt.readOnlyTools) ? { readOnlyTools: lt.readOnlyTools.filter((s): s is string => typeof s === "string") } : {}),
        ...(Array.isArray(lt.hiddenInReadOnly) ? { hiddenInReadOnly: lt.hiddenInReadOnly.filter((s): s is string => typeof s === "string") } : {}),
        ...(Array.isArray(lt.stagedActions) ? { stagedActions: lt.stagedActions.filter((s): s is string => typeof s === "string") } : {}),
        ...(isPlainObject(lt.actionLabels)
          ? { actionLabels: Object.fromEntries(Object.entries(lt.actionLabels).filter(([, v]) => typeof v === "string") as [string, string][]) }
          : {}),
        tools: ltTools.filter(isPlainObject).map((t) => ({
          name: String(t.name ?? "").trim(),
          description: String(t.description ?? "").trim(),
          inputSchema: isPlainObject(t.inputSchema) ? t.inputSchema : { type: "object", properties: {} },
          ...(t.riskLevel === "read" ? { riskLevel: "read" as const } : t.riskLevel === "write" ? { riskLevel: "write" as const } : {}),
          ...(t.externalTrustAllowed === true ? { externalTrustAllowed: true } : {}),
          ...(t.requiresOwner === true ? { requiresOwner: true } : {}),
          ...(typeof t.requiresPolicyFlag === "string" && t.requiresPolicyFlag.trim() ? { requiresPolicyFlag: t.requiresPolicyFlag.trim() } : {}),
        })).filter((t) => t.name.length > 0),
        ...(Array.isArray(lt.legacyActionMappings) ? { legacyActionMappings: lt.legacyActionMappings as NonNullable<KeylinePluginContributes["legacyTools"]>["legacyActionMappings"] } : {}),
      };
    }
    if (isPlainObject(rawC.automation)) {
      const sources = Array.isArray(rawC.automation.sources)
        ? rawC.automation.sources.filter(isPlainObject).map((s) => ({
            kind: String(s.kind ?? "").trim(),
            defaultIntervalSec: typeof s.defaultIntervalSec === "number" && Number.isFinite(s.defaultIntervalSec) ? Math.max(10, Math.floor(s.defaultIntervalSec)) : 120,
            ...(s.seedExistingDefault === true ? { seedExistingDefault: true } : {}),
          })).filter((s) => s.kind.length > 0)
        : undefined;
      const stagedActions = Array.isArray(rawC.automation.stagedActions)
        ? rawC.automation.stagedActions.filter(isPlainObject).map((s) => ({
            type: String(s.type ?? "").trim(),
            label: String(s.label ?? s.type ?? "").trim(),
          })).filter((s) => s.type.length > 0)
        : undefined;
      contributes.automation = {
        ...(sources?.length ? { sources } : {}),
        ...(stagedActions?.length ? { stagedActions } : {}),
        ...(rawC.automation.supportsDraft === true ? { supportsDraft: true } : {}),
      };
    }
    if (isPlainObject(rawC.backgroundRuntime)) {
      contributes.backgroundRuntime = {
        ...(typeof rawC.backgroundRuntime.syncEntity === "string" && rawC.backgroundRuntime.syncEntity.trim()
          ? { syncEntity: rawC.backgroundRuntime.syncEntity.trim() }
          : {}),
        ...(typeof rawC.backgroundRuntime.watcherSummaryPrefix === "string" && rawC.backgroundRuntime.watcherSummaryPrefix.trim()
          ? { watcherSummaryPrefix: rawC.backgroundRuntime.watcherSummaryPrefix.trim() }
          : {}),
        ...(typeof rawC.backgroundRuntime.watcherSummaryHeaderTemplate === "string" && rawC.backgroundRuntime.watcherSummaryHeaderTemplate.trim()
          ? { watcherSummaryHeaderTemplate: rawC.backgroundRuntime.watcherSummaryHeaderTemplate.trim() }
          : {}),
      };
    }
    if (isPlainObject(rawC.repositoryDelivery) && Array.isArray(rawC.repositoryDelivery.remoteProviders)) {
      const remoteProviders = rawC.repositoryDelivery.remoteProviders.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
      if (remoteProviders.length) {
        const maintenancePolicies = Array.isArray(rawC.repositoryDelivery.maintenancePolicies)
          ? rawC.repositoryDelivery.maintenancePolicies
              .filter(isPlainObject)
              .map((p) => ({
                id: String(p.id ?? "").trim(),
                repository: String(p.repository ?? "").trim(),
                ...(typeof p.host === "string" && p.host.trim() ? { host: p.host.trim() } : {}),
                ...(typeof p.apiBaseUrl === "string" && p.apiBaseUrl.trim() ? { apiBaseUrl: p.apiBaseUrl.trim() } : {}),
                baseBranch: String(p.baseBranch ?? "").trim(),
                branchPrefix: String(p.branchPrefix ?? "").trim(),
                actions: Array.isArray(p.actions)
                  ? p.actions.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
                  : [],
                approvalSummary: String(p.approvalSummary ?? "").trim(),
                ...(typeof p.approvalSummaryEn === "string" && p.approvalSummaryEn.trim()
                  ? { approvalSummaryEn: p.approvalSummaryEn.trim() }
                  : {}),
                repairSummary: String(p.repairSummary ?? "").trim(),
                ...(typeof p.legacyGrantPluginVersion === "string" && p.legacyGrantPluginVersion.trim()
                  ? { legacyGrantPluginVersion: p.legacyGrantPluginVersion.trim() }
                  : {}),
              }))
              .filter((p) => p.id && p.repository && p.baseBranch && p.branchPrefix && p.actions.length > 0)
          : undefined;
        contributes.repositoryDelivery = {
          remoteProviders,
          ...(rawC.repositoryDelivery.supportsAutomation === true ? { supportsAutomation: true } : {}),
          ...(maintenancePolicies?.length ? { maintenancePolicies } : {}),
        };
      }
    }
  }

  if (Array.isArray(rawC.workspaceHooks) && rawC.workspaceHooks.length > 0) {
    if (!permissions.includes("workspace:hooks")) {
      throw new Error("声明 contributes.workspaceHooks 需要申请 \"workspace:hooks\" 权限。");
    }
    const allowedEvents = new Set<PluginWorkspaceHookEvent>(["onResolve", "onContext", "onPrepare", "onTeardown"]);
    const hooks: PluginWorkspaceHookContribution[] = rawC.workspaceHooks.map((item) => {
      if (!isPlainObject(item)) throw new Error("workspaceHooks 条目非法。");
      const events = Array.isArray(item.events)
        ? item.events.filter((e): e is PluginWorkspaceHookEvent => typeof e === "string" && allowedEvents.has(e as PluginWorkspaceHookEvent))
        : [];
      if (events.length === 0) throw new Error("workspaceHooks.events 至少需包含 onResolve、onContext、onPrepare 或 onTeardown 之一。");
      return {
        events,
        ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim().slice(0, 64) } : {}),
        ...(typeof item.priority === "number" && Number.isFinite(item.priority) ? { priority: Math.round(item.priority) } : {}),
      };
    });
    contributes.workspaceHooks = hooks;
  }

  if (Array.isArray(rawC.workspaceDiff) && rawC.workspaceDiff.length > 0) {
    if (!permissions.includes("fs:project")) {
      throw new Error("声明 contributes.workspaceDiff 需要申请 \"fs:project\" 权限。");
    }
    const diffs: PluginWorkspaceDiffContribution[] = rawC.workspaceDiff.map((item) => {
      if (!isPlainObject(item)) throw new Error("workspaceDiff 条目非法。");
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SAFE_ID_RE.test(id)) throw new Error(`workspaceDiff.id 非法：${id}`);
      return {
        id,
        ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim().slice(0, 64) } : {}),
        ...(typeof item.priority === "number" && Number.isFinite(item.priority) ? { priority: Math.round(item.priority) } : {}),
      };
    });
    contributes.workspaceDiff = diffs;
  }

  if (Array.isArray(rawC.projectSettings) && rawC.projectSettings.length > 0) {
    const sections: PluginProjectSettingsContribution[] = rawC.projectSettings.map((item) => {
      if (!isPlainObject(item)) throw new Error("projectSettings 条目非法。");
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SAFE_ID_RE.test(id)) throw new Error(`projectSettings.id 非法：${id}`);
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 64) : id;
      return {
        id,
        title,
        ...(typeof item.description === "string" && item.description.trim() ? { description: item.description.trim().slice(0, 240) } : {}),
        fields: parseFieldSpecs(item.fields, 24),
        ...(item.secretFields ? { secretFields: parseSecretFieldSpecs(item.secretFields, 8) } : {}),
      };
    });
    contributes.projectSettings = sections;
  }

  if (Array.isArray(rawC.statusBadges) && rawC.statusBadges.length > 0) {
    const badges: PluginStatusBadgeContribution[] = rawC.statusBadges.map((item) => {
      if (!isPlainObject(item)) throw new Error("statusBadges 条目非法。");
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SAFE_ID_RE.test(id)) throw new Error(`statusBadges.id 非法：${id}`);
      const slot = item.slot === "matter.header" ? "matter.header" : "desk.header";
      const targetPanelId = typeof item.targetPanelId === "string" && SAFE_ID_RE.test(item.targetPanelId.trim())
        ? item.targetPanelId.trim()
        : undefined;
      const tone = item.tone === "ok" || item.tone === "warn" || item.tone === "accent" ? item.tone : undefined;
      return {
        id,
        slot,
        ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim().slice(0, 48) } : {}),
        ...(typeof item.when === "string" && item.when.trim() ? { when: item.when.trim().slice(0, 256) } : {}),
        ...(targetPanelId ? { targetPanelId } : {}),
        ...(tone ? { tone } : {}),
      };
    });
    contributes.statusBadges = badges;
  }

  if (Array.isArray(rawC.workspacePanels) && rawC.workspacePanels.length > 0) {
    const panels: PluginWorkspacePanelContribution[] = rawC.workspacePanels.map((item) => {
      if (!isPlainObject(item)) throw new Error("workspacePanels 条目非法。");
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SAFE_ID_RE.test(id)) throw new Error(`workspacePanels.id 非法：${id}`);
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 48) : id;
      const slot = typeof item.slot === "string" && ALLOWED_PANEL_SLOTS.has(item.slot as PluginWorkspacePanelSlot)
        ? (item.slot as PluginWorkspacePanelSlot)
        : null;
      if (!slot) throw new Error(`不支持的 workspacePanels.slot：${String(item.slot)}`);
      const ui = item.ui === "a2ui" ? "a2ui" : "webview";
      let panelEntry: string | undefined;
      if (ui === "webview") {
        if (!permissions.includes("ui:webview")) {
          throw new Error("声明 webview 类型 workspacePanels 需要申请 \"ui:webview\" 权限。");
        }
        panelEntry = typeof item.entry === "string" ? item.entry.trim() : "";
        if (!safeRelativePath(panelEntry)) {
          throw new Error(`workspacePanels.entry 路径非法：${panelEntry}`);
        }
      }
      return {
        id,
        title,
        ...(typeof item.icon === "string" && item.icon.trim() ? { icon: item.icon.trim().slice(0, 32) } : {}),
        slot,
        ui,
        ...(panelEntry ? { entry: panelEntry } : {}),
        ...(typeof item.when === "string" && item.when.trim() ? { when: item.when.trim().slice(0, 256) } : {}),
        ...(typeof item.shortcut === "string" && item.shortcut.trim() ? { shortcut: item.shortcut.trim().slice(0, 32) } : {}),
        ...(typeof item.defaultHeight === "number" && Number.isFinite(item.defaultHeight)
          ? { defaultHeight: Math.max(160, Math.min(640, Math.round(item.defaultHeight))) }
          : {}),
        ...(typeof item.priority === "number" && Number.isFinite(item.priority) ? { priority: Math.round(item.priority) } : {}),
      };
    });
    contributes.workspacePanels = panels;
  }

  if (Array.isArray(rawC.contextActions) && rawC.contextActions.length > 0) {
    const actions: PluginContextActionContribution[] = rawC.contextActions.map((item) => {
      if (!isPlainObject(item)) throw new Error("contextActions 条目非法。");
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SAFE_ID_RE.test(id)) throw new Error(`contextActions.id 非法：${id}`);
      const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 48) : id;
      const slot = typeof item.slot === "string" && ALLOWED_ACTION_SLOTS.has(item.slot as PluginContextActionSlot)
        ? (item.slot as PluginContextActionSlot)
        : null;
      if (!slot) throw new Error(`不支持的 contextActions.slot：${String(item.slot)}`);
      const tone = item.tone === "accent" || item.tone === "warn" ? item.tone : "default";
      return {
        id,
        label,
        ...(typeof item.icon === "string" && item.icon.trim() ? { icon: item.icon.trim().slice(0, 32) } : {}),
        slot,
        ...(typeof item.when === "string" && item.when.trim() ? { when: item.when.trim().slice(0, 256) } : {}),
        ...(typeof item.targetPanelId === "string" && SAFE_ID_RE.test(item.targetPanelId.trim())
          ? { targetPanelId: item.targetPanelId.trim() }
          : {}),
        ...(typeof item.rpcMethod === "string" && item.rpcMethod.trim()
          ? { rpcMethod: item.rpcMethod.trim().slice(0, 80) }
          : {}),
        tone,
      };
    });
    contributes.contextActions = actions;
  }

  if (Array.isArray(rawC.executionBackends) && rawC.executionBackends.length > 0) {
    if (!permissions.includes("workspace:backend")) {
      throw new Error("声明 contributes.executionBackends 需要申请 \"workspace:backend\" 权限。");
    }
    const backends: PluginExecutionBackendContribution[] = rawC.executionBackends.map((item) => {
      if (!isPlainObject(item)) throw new Error("executionBackends 条目非法。");
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SAFE_ID_RE.test(id)) throw new Error(`executionBackends.id 非法：${id}`);
      const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 64) : id;
      const isolationStrength = typeof item.isolationStrength === "string"
        && ALLOWED_ISOLATION.has(item.isolationStrength as ExecutionIsolationStrength)
        ? (item.isolationStrength as ExecutionIsolationStrength)
        : "container";
      return {
        id,
        label,
        ...(typeof item.description === "string" && item.description.trim() ? { description: item.description.trim().slice(0, 240) } : {}),
        isolationStrength,
        supportsPty: item.supportsPty !== false,
        supportsPortForward: Boolean(item.supportsPortForward),
        supportsHostTunnel: Boolean(item.supportsHostTunnel),
        supportsMigration: Boolean(item.supportsMigration),
        ...(item.configFields ? { configFields: parseFieldSpecs(item.configFields, 20) } : {}),
      };
    });
    contributes.executionBackends = backends;
  }

  if (Array.isArray(rawC.agentTools) && rawC.agentTools.length > 0) {
    const tools: PluginAgentToolContribution[] = rawC.agentTools.map((item) => {
      if (!isPlainObject(item)) throw new Error("agentTools 条目非法。");
      const toolName = typeof item.name === "string" ? item.name.trim() : "";
      if (!/^[a-z][a-z0-9_]{1,63}$/.test(toolName)) {
        throw new Error(`agentTools.name 非法：${toolName}`);
      }
      const description = typeof item.description === "string" ? item.description.trim().slice(0, 320) : toolName;
      const inputSchema = isPlainObject(item.inputSchema) ? item.inputSchema : { type: "object", properties: {} };
      return {
        name: toolName,
        description,
        inputSchema,
        // Never infer read access when a legacy tool omits its risk declaration.
        riskLevel: item.riskLevel === "read" ? "read" : "write",
      };
    });
    contributes.agentTools = tools;
  }

  if (Array.isArray(rawC.microTools) && rawC.microTools.length > 0) {
    const allowedTriggers = new Set<string>(MICRO_TOOL_TRIGGER_INTENTS);
    const microTools: PluginMicroToolContribution[] = rawC.microTools.map((item) => {
      if (!isPlainObject(item)) throw new Error("microTools 条目非法。");
      const tSlug = typeof item.slug === "string" ? item.slug.trim().toLowerCase() : "";
      if (!SLUG_RE.test(tSlug)) throw new Error(`microTools.slug 非法：${tSlug}`);
      const tEntry = typeof item.entry === "string" ? item.entry.trim() : "";
      if (!safeRelativePath(tEntry)) throw new Error(`microTools.entry 路径非法：${tEntry}`);
      const ui: "a2ui" | "schema" | "webview" =
        item.ui === "webview" ? "webview" : item.ui === "schema" ? "schema" : "a2ui";
      if (ui === "webview") {
        if (!permissions.includes("ui:webview")) {
          throw new Error("声明 webview 类型 microTools 需要申请 \"ui:webview\" 权限。");
        }
        if (!/\.html$/i.test(tEntry)) {
          throw new Error(`webview 类型 microTools.entry 必须指向 .html 文件：${tEntry}`);
        }
      }
      const keywords = Array.isArray(item.keywords)
        ? [...new Set(item.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map((k) => k.trim().slice(0, 40)))].slice(0, 16)
        : undefined;
      const triggers = Array.isArray(item.triggers)
        ? [...new Set(
            item.triggers
              .filter((t): t is string => typeof t === "string" && allowedTriggers.has(t.trim().toLowerCase()))
              .map((t) => t.trim().toLowerCase() as MicroToolTriggerIntent),
          )].slice(0, 10)
        : undefined;
      const toolPermissions = Array.isArray(item.permissions)
        ? [...new Set(item.permissions.filter((p): p is string => typeof p === "string" && MICRO_TOOL_ALLOWED_PERMISSIONS.has(p.trim())).map((p) => p.trim()))]
        : undefined;
      const inputSchema = isPlainObject(item.inputSchema) ? item.inputSchema : undefined;
      let defaultWindowSize: { width: number; height: number } | undefined;
      if (isPlainObject(item.defaultWindowSize)) {
        const w = Number(item.defaultWindowSize.width);
        const h = Number(item.defaultWindowSize.height);
        if (Number.isFinite(w) && Number.isFinite(h)) {
          defaultWindowSize = {
            width: Math.max(480, Math.min(1600, Math.round(w))),
            height: Math.max(360, Math.min(1200, Math.round(h))),
          };
        }
      }
      return {
        slug: tSlug,
        title: typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 48) : tSlug,
        description: typeof item.description === "string" ? item.description.trim().slice(0, 200) : "",
        entry: tEntry,
        ui,
        scopeMode: item.scopeMode === "project_bound" ? "project_bound" : "global",
        ...(keywords && keywords.length > 0 ? { keywords } : {}),
        ...(triggers && triggers.length > 0 ? { triggers } : {}),
        ...(toolPermissions && toolPermissions.length > 0 ? { permissions: toolPermissions } : {}),
        ...(inputSchema ? { inputSchema } : {}),
        ...(defaultWindowSize ? { defaultWindowSize } : {}),
      };
    });
    contributes.microTools = microTools;
  }

  if (Array.isArray(rawC.islandWidgets) && rawC.islandWidgets.length > 0) {
    if (rawC.islandWidgets.length > 8) {
      throw new Error("contributes.islandWidgets 数量超过上限（8）。");
    }
    const seenWidgetIds = new Set<string>();
    const islandWidgets: PluginIslandWidgetContribution[] = rawC.islandWidgets.map((item) => {
      if (!isPlainObject(item)) throw new Error("islandWidgets 条目格式非法。");
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SAFE_ID_RE.test(id)) throw new Error(`islandWidgets.id 非法：${id}`);
      if (seenWidgetIds.has(id)) throw new Error(`islandWidgets.id 重复：${id}`);
      seenWidgetIds.add(id);
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 48) : id;
      const description = typeof item.description === "string" && item.description.trim()
        ? item.description.trim().slice(0, 200)
        : undefined;
      const icon = typeof item.icon === "string" && item.icon.trim() ? item.icon.trim().slice(0, 32) : undefined;

      let compact: PluginIslandWidgetContribution["compact"];
      if (item.compact !== undefined) {
        if (!isPlainObject(item.compact)) throw new Error(`islandWidgets[${id}].compact 必须是对象。`);
        const kind = typeof item.compact.kind === "string" && ALLOWED_ISLAND_COMPACT_KINDS.has(item.compact.kind as IslandCompactKind)
          ? (item.compact.kind as IslandCompactKind)
          : null;
        if (!kind) {
          throw new Error(`不支持的 islandWidgets[${id}].compact.kind：${String(item.compact.kind)}`);
        }
        const preferredSide = item.compact.preferredSide === "left" ? "left" : "right";
        compact = { preferredSide, kind };
      }

      let expanded: PluginIslandWidgetContribution["expanded"];
      if (item.expanded !== undefined) {
        if (!isPlainObject(item.expanded)) throw new Error(`islandWidgets[${id}].expanded 必须是对象。`);
        const ui = typeof item.expanded.ui === "string" && ALLOWED_ISLAND_EXPANDED_UI.has(item.expanded.ui as IslandExpandedUiMode)
          ? (item.expanded.ui as IslandExpandedUiMode)
          : null;
        if (!ui) {
          throw new Error(`不支持的 islandWidgets[${id}].expanded.ui：${String(item.expanded.ui)}`);
        }
        let widgetEntry: string | undefined;
        if (ui === "webview") {
          if (!permissions.includes("ui:webview")) {
            throw new Error("声明 webview 类型 islandWidgets 需要申请 \"ui:webview\" 权限。");
          }
          widgetEntry = typeof item.expanded.entry === "string" ? item.expanded.entry.trim() : "";
          if (!safeRelativePath(widgetEntry) || !/\.html$/i.test(widgetEntry)) {
            throw new Error(`webview 类型 islandWidgets[${id}].expanded.entry 必须是包内 .html 文件：${widgetEntry}`);
          }
        }
        const rawSupported = Array.isArray(item.expanded.supportedSpans)
          ? [...new Set(item.expanded.supportedSpans.filter((s): s is IslandWidgetSpan => typeof s === "string" && ALLOWED_ISLAND_SPANS.has(s as IslandWidgetSpan)))]
          : [];
        const defaultSpan: IslandWidgetSpan = item.expanded.defaultSpan === "full" ? "full" : "half";
        const supportedSpans: IslandWidgetSpan[] = rawSupported.length > 0
          ? (rawSupported.includes(defaultSpan) ? rawSupported : [defaultSpan, ...rawSupported])
          : [defaultSpan, defaultSpan === "full" ? "half" : "full"];
        const height: IslandWidgetHeight = typeof item.expanded.height === "string" && ALLOWED_ISLAND_HEIGHTS.has(item.expanded.height as IslandWidgetHeight)
          ? (item.expanded.height as IslandWidgetHeight)
          : "sm";
        expanded = {
          ui,
          ...(widgetEntry ? { entry: widgetEntry } : {}),
          defaultSpan,
          supportedSpans,
          height,
        };
      }

      const supportsAlerts = Boolean(item.supportsAlerts);
      if (!compact && !expanded && !supportsAlerts) {
        throw new Error(`islandWidgets[${id}] 至少需声明 compact、expanded 或 supportsAlerts 之一。`);
      }
      const when = item.when === "when_active" ? "when_active" : "always";
      const priority = typeof item.priority === "number" && Number.isFinite(item.priority)
        ? Math.max(-100, Math.min(1000, Math.round(item.priority)))
        : undefined;

      return {
        id,
        title,
        ...(description ? { description } : {}),
        ...(icon ? { icon } : {}),
        ...(compact ? { compact } : {}),
        ...(expanded ? { expanded } : {}),
        ...(supportsAlerts ? { supportsAlerts: true } : {}),
        when,
        ...(priority !== undefined ? { priority } : {}),
      };
    });
    contributes.islandWidgets = islandWidgets;
  }

  const hasElevated = Boolean(sidecar) || permissions.some((p) => ELEVATED_PERM_SET.has(p));
  const riskLevel: "standard" | "elevated" = hasElevated || raw.riskLevel === "elevated" ? "elevated" : "standard";
  const riskNotice = typeof raw.riskNotice === "string" && raw.riskNotice.trim()
    ? raw.riskNotice.trim().slice(0, 500)
    : undefined;
  const i18n = sanitizePluginManifestI18n(raw.i18n);

  const enginesKeyline = isPlainObject(raw.engines) && typeof raw.engines.keyline === "string"
    ? raw.engines.keyline.trim()
    : undefined;
  const minAppVersion = typeof raw.minAppVersion === "string" && raw.minAppVersion.trim()
    ? raw.minAppVersion.trim()
    : undefined;
  assertAppVersionCompatible({
    minAppVersion,
    enginesKeyline,
    itemLabel: name,
  });
  const resolvedMinAppVersion = extractMinAppVersion({ minAppVersion, enginesKeyline });

  return {
    schemaVersion: raw.schemaVersion,
    kind: "plugin",
    slug,
    name,
    ...(shortName ? { shortName } : {}),
    version,
    ...(author ? { author } : {}),
    category,
    tagline,
    ...(icon ? { icon } : {}),
    ...(osList ? { os: osList } : {}),
    ...(resolvedMinAppVersion ? { minAppVersion: resolvedMinAppVersion } : {}),
    ...(enginesKeyline ? { engines: { keyline: enginesKeyline } } : {}),
    riskLevel,
    ...(riskNotice ? { riskNotice } : {}),
    runtime: {
      mode,
      transport: "stdio",
      entry,
      permissions,
      ...(sidecar ? { sidecar } : {}),
      ...(startOnEnable ? { startOnEnable } : {}),
    },
    contributes,
    ...(i18n ? { i18n } : {}),
  };
}

function collectPluginDirectoryEntries(dirPath: string, mode: "source" | "skills" | "installed" = "source"): ZipReadEntry[] {
  const root = realpathSync(dirPath);
  const entries: ZipReadEntry[] = [];
  let totalBytes = 0;

  const walk = (current: string, relPrefix: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new Error("插件包目录层级过深。");
    const items = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.name === ".DS_Store") continue;
      if (mode === "source" && (
        item.name === ".git"
        || item.name === ".gitignore"
        || item.name === "node_modules"
        || item.name === "target"
        || item.name === "dist"
        || item.name === "test"
      )) continue;
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      const full = join(current, item.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`插件包不允许包含符号链接：${rel}`);
      }
      if (stat.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (stat.isFile()) {
        if (!safeRelativePath(rel)) {
          throw new Error(`插件包包含非法文件路径：${rel}`);
        }
        if (entries.length >= MAX_PACKAGE_FILES) {
          throw new Error(`插件包文件数量超过上限（${MAX_PACKAGE_FILES}）。`);
        }
        if (stat.size > MAX_SINGLE_FILE_BYTES) {
          throw new Error(`插件包单文件 ${rel} 超过上限（48 MiB）。`);
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_PACKAGE_BYTES) {
          throw new Error("插件包总大小超过上限（96 MiB）。");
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
  walk(root, mode === "skills" ? "skills" : "", mode === "skills" ? 1 : 0);
  return entries;
}

function inspectPanels(manifest: KeylinePluginManifest, entries: ZipReadEntry[]) {
  const panelDigests: Record<string,string> = {};
  for (const { view } of manifest.contributes.resources ?? []) {
    if (!view?.panelEntry || panelDigests[view.panelEntry]) continue;
    const matches = entries.filter(e => e.name === view.panelEntry);
    const file = matches[0]?.data;
    if (matches.length !== 1 || !file?.length || file.length > 512 * 1024 ||
        !file.toString("utf8").trim()) throw new Error("资源面板需为包内单个 HTML 文件，最大 512 KiB");
    panelDigests[view.panelEntry] = createHash("sha256").update(file).digest("hex");
  }
  return panelDigests;
}

export function packKeylinePluginDir(dirPath: string, options?: { signingKey?: import("node:crypto").KeyObject }): {
  archive: Buffer;
  filename: string;
  manifest: KeylinePluginManifest;
  fileCount: number;
} {
  const entries = collectPluginDirectoryEntries(dirPath);
  const manifestEntry = entries.find((e) => e.name === KEYLINE_PLUGIN_MANIFEST_FILE);
  if (!manifestEntry) {
    throw new Error(`目录缺少 ${KEYLINE_PLUGIN_MANIFEST_FILE}。`);
  }
  const manifest = validateKeylinePluginManifest(JSON.parse(manifestEntry.data.toString("utf8")));
  inspectPluginSkills(manifest, entries);
  inspectPanels(manifest, entries);
  inspectConnectorUi(manifest, entries);
  if (manifest.runtime.mode !== "declarative" && !entries.some((e) => e.name === manifest.runtime.entry)) {
    throw new Error(`目录缺少 manifest.runtime.entry 指定的入口文件：${manifest.runtime.entry}`);
  }
  for (const panel of manifest.contributes.workspacePanels ?? []) {
    if (panel.ui === "webview" && panel.entry && !entries.some((e) => e.name === panel.entry)) {
      throw new Error(`目录缺少 WebView 入口文件：${panel.entry}`);
    }
  }
  const filtered = entries.filter((e) => e.name !== KTOOL_CHECKSUMS_FILE);
  if (options?.signingKey) signPlugin(filtered, options.signingKey);
  verifyPluginPublisher(filtered);
  const checksumsDoc = buildChecksumsDocument(filtered);
  const writeEntries: ZipWriteEntry[] = [
    ...filtered.map((e) => ({ name: e.name, data: e.data, mode: e.mode || 0o644 })),
    { name: KTOOL_CHECKSUMS_FILE, data: Buffer.from(JSON.stringify(checksumsDoc, null, 2), "utf8"), mode: 0o644 },
  ];
  const archive = createZipArchive(writeEntries);
  return {
    archive,
    filename: `${manifest.slug}.kplugin`,
    manifest,
    fileCount: writeEntries.length,
  };
}

interface PersistedPluginEntry {
  packageInstallId?: string;
  installDigest?: string;
  publisherFingerprint?: string;
  primaryConnector?: string;
  skillDigest?: string;
  uiDigest?: string;
  panelDigests?: Record<string,string>;
  slug: string;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
  checksumVerified: boolean;
  fileCount: number;
  totalBytes: number;
}

function inspectConnectorUi(
  manifest: KeylinePluginManifest,
  entries: readonly ZipReadEntry[],
): { ui?: Record<string, unknown>; digest?: string } {
  const path = manifest.contributes.connectorUi;
  if (!path) return {};
  const file = entries.find((e) => e.name === path);
  if (!file) throw new Error(`插件包缺少连接器界面描述文件：${path}`);
  if (file.data.byteLength > 256 * 1024) throw new Error(`连接器界面描述文件超出 256 KiB 限制：${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.data.toString("utf8"));
  } catch {
    throw new Error(`连接器界面描述文件不是合法 JSON：${path}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`连接器界面描述文件必须是对象：${path}`);
  const digest = createHash("sha256").update(file.data).digest("hex");
  return { ui: parsed, digest };
}

interface PersistedPluginRegistryFile {
  version: 1;
  plugins: Record<string, PersistedPluginEntry>;
}

// Older hosts retain these fields and discard all later metadata on any write.
function legacyRegistryEntry(entry: PersistedPluginEntry): PersistedPluginEntry {
  const { slug, enabled, installedAt, updatedAt, checksumVerified, fileCount, totalBytes } = entry;
  return { slug, enabled, installedAt, updatedAt, checksumVerified, fileCount, totalBytes };
}

function sameInstall(slug: string, entry: PersistedPluginEntry, copy: PersistedPluginEntry): boolean {
  return entry.slug === slug && copy.slug === slug && entry.installedAt === copy.installedAt &&
    entry.updatedAt === copy.updatedAt && entry.fileCount === copy.fileCount && entry.totalBytes === copy.totalBytes &&
    entry.enabled === copy.enabled && entry.checksumVerified === copy.checksumVerified &&
    typeof copy.installDigest === "string" && /^[a-f0-9]{64}$/.test(copy.installDigest);
}

interface PersistedProjectBindingsFile {
  version: 1;
  /** projectId -> pluginSlug -> sectionId -> settings object */
  projectPluginSettings: Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  /** projectId -> ProjectExecutionBinding */
  projectExecutionBackends: Record<string, ProjectExecutionBinding>;
  /** agentId -> PartnerExecutionBinding */
  partnerExecutionBackends: Record<string, PartnerExecutionBinding>;
}

export interface KeylinePluginImportSource {
  archiveBase64?: string;
  archiveBuffer?: Buffer;
  archivePath?: string;
  directoryPath?: string;
  enable?: boolean;
  approvedChange?: string;
}

function resolveLocalPluginPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

export interface KeylinePluginRegistryOptions {
  onCapabilityRetired?: (manifest: KeylinePluginManifest, uninstall: boolean, purge?: boolean, upgrade?: boolean) => Promise<void>;
  capabilityUpgradeImpact?: (slug:string) => KeylinePluginImportPreview["upgradeImpact"];
  dataDir: string;
  connectorManager?: ConnectorManager;
  onProviderChange?: (id:string,active:boolean)=>void;
  nodePath?: string;
  disableSandbox?: boolean;
  onEvent?: (event: PluginRuntimeEvent) => void;
  onLog?: (slug: string, level: string, message: string) => void;
  /** Optional callback to look up active workspace handle info for cross-plugin host requests (e.g. Terminal -> ExecutionBackend PTY attach). */
  resolveWorkspaceBackendHandle?: (query: {
    taskId?: string;
    rootTaskId?: string;
    matterId?: string;
    cwd?: string;
  }) => { backendId: string; backendHandleId: string; cwd?: string } | undefined;
}

class PluginExecutionBackendAdapter implements ExecutionBackendProvider {
  readonly id: string;
  readonly descriptor: ExecutionBackendDescriptor;
  private readonly host: PluginProcessHost;
  private readonly backendSubId: string;

  constructor(
    slug: string,
    pluginName: string,
    spec: PluginExecutionBackendContribution,
    host: PluginProcessHost,
  ) {
    this.id = `ext:${slug}:${spec.id}`;
    this.backendSubId = spec.id;
    this.host = host;
    this.descriptor = {
      id: this.id,
      pluginSlug: slug,
      pluginName,
      backendSubId: spec.id,
      label: spec.label,
      description: spec.description ?? `${pluginName} 提供的执行后端`,
      isolationStrength: spec.isolationStrength,
      supportsPty: spec.supportsPty !== false,
      supportsPortForward: Boolean(spec.supportsPortForward),
      supportsHostTunnel: Boolean(spec.supportsHostTunnel),
      supportsMigration: Boolean(spec.supportsMigration),
      available: true,
      ...(spec.configFields ? { configFields: spec.configFields } : {}),
    };
  }

  async probe(config?: Record<string, unknown>) {
    return this.host.request<{ available: boolean; message?: string; targets?: Array<{ id: string; label: string; detail?: string }> }>(
      "backend.probe",
      { backendId: this.backendSubId, config: config ?? {} },
      15_000,
    );
  }

  async prepareWorkspace(req: ExecutionBackendPrepareRequest): Promise<ExecutionBackendPrepareResult> {
    const res = await this.host.request<ExecutionBackendPrepareResult>(
      "backend.prepareWorkspace",
      { backendId: this.backendSubId, request: req },
      60_000,
    );
    return {
      ...res,
      backendId: this.id,
      isolationStrength: res.isolationStrength ?? this.descriptor.isolationStrength,
    };
  }

  async teardownWorkspace(handleId: string): Promise<void> {
    await this.host.request("backend.teardownWorkspace", { backendId: this.backendSubId, handleId }, 30_000);
  }

  async spawnProcess(handleId: string, spec: ExecutionBackendSpawnSpec): Promise<ExecutionBackendSpawnResult> {
    const timeoutMs = Math.max(10_000, (spec.timeoutMs ?? 60_000) + 5_000);
    return this.host.request<ExecutionBackendSpawnResult>(
      "backend.spawnProcess",
      { backendId: this.backendSubId, handleId, spec },
      timeoutMs,
    );
  }

  async fsListDir(handleId: string, relPath?: string): Promise<ExecutionBackendFsEntry[]> {
    const res = await this.host.request<{ entries?: ExecutionBackendFsEntry[] }>(
      "backend.fsListDir",
      { backendId: this.backendSubId, handleId, relPath: relPath ?? "" },
      15_000,
    );
    return Array.isArray(res?.entries) ? res.entries : [];
  }

  async fsReadFile(handleId: string, relPath: string, opts?: { maxBytes?: number }) {
    return this.host.request<{ content: string; encoding: "utf8" | "base64"; size: number }>(
      "backend.fsReadFile",
      { backendId: this.backendSubId, handleId, relPath, ...(opts ?? {}) },
      20_000,
    );
  }

  async fsWriteFile(handleId: string, relPath: string, content: string, encoding: "utf8" | "base64" = "utf8") {
    return this.host.request<{ bytes: number }>(
      "backend.fsWriteFile",
      { backendId: this.backendSubId, handleId, relPath, content, encoding },
      20_000,
    );
  }

  async gitDiff(handleId: string): Promise<WorkspaceDiffSummary> {
    return this.host.request<WorkspaceDiffSummary>(
      "backend.gitDiff",
      { backendId: this.backendSubId, handleId },
      30_000,
    );
  }

  async exposeHostEndpoint(handleId: string, opts: { localPort: number; label?: string }): Promise<ExecutionBackendHostTunnelResult> {
    return this.host.request<ExecutionBackendHostTunnelResult>(
      "backend.exposeHostEndpoint",
      { backendId: this.backendSubId, handleId, ...opts },
      20_000,
    );
  }

  async forwardRemotePort(handleId: string, opts: { remotePort: number; label?: string }): Promise<ExecutionBackendPortForwardResult> {
    return this.host.request<ExecutionBackendPortForwardResult>(
      "backend.forwardRemotePort",
      { backendId: this.backendSubId, handleId, ...opts },
      20_000,
    );
  }

  async getPtyAttachCommand(handleId: string, opts?: { cwd?: string }): Promise<ExecutionBackendPtyAttachSpec> {
    return this.host.request<ExecutionBackendPtyAttachSpec>(
      "backend.getPtyAttachCommand",
      { backendId: this.backendSubId, handleId, ...(opts ?? {}) },
      10_000,
    );
  }
}

function buildWebviewBridgeScript(pluginSlug: string, panelId: string): string {
  const safeSlug = JSON.stringify(pluginSlug);
  const safePanelId = JSON.stringify(panelId);
  return `${panelFocusStyle}
<script>
(function(){
  var PLUGIN_SLUG = ${safeSlug};
  var PANEL_ID = ${safePanelId};
  var seq = 1;
  var pending = new Map();
  var contextListeners = new Set();
  var localeListeners = new Set();
  var eventListeners = new Set();
  var shownListeners = new Set();
  var inputListeners = new Set();
  var currentContext = null;
  var currentLocale = "zh-CN";
  var currentInitialInput = null;

  function normalizeLocale(raw) {
    if (typeof raw !== "string") return "zh-CN";
    var lower = raw.trim().toLowerCase();
    return (lower === "en" || lower.indexOf("en-") === 0 || lower.indexOf("en_") === 0) ? "en-US" : "zh-CN";
  }

  function applyLocale(raw) {
    var next = normalizeLocale(raw);
    document.documentElement.lang = next;
    document.documentElement.setAttribute("data-keyline-locale", next);
    if (next !== currentLocale) {
      currentLocale = next;
      localeListeners.forEach(function(fn){ try { fn(currentLocale); } catch (e) {} });
    }
  }

  function postHost(payload) {
    try { window.parent.postMessage(Object.assign({ __keylinePluginBridge: 1, pluginSlug: PLUGIN_SLUG, panelId: PANEL_ID }, payload), "*"); } catch (e) {}
  }

  window.addEventListener("message", function(ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.__keylinePluginHost !== 1) return;
    if (msg.type === "rpc_response") {
      var item = pending.get(msg.id);
      if (!item) return;
      pending.delete(msg.id);
      if (msg.error) item.reject(new Error(msg.error));
      else item.resolve(msg.result);
    } else if (msg.type === "context_update") {
      currentContext = msg.context || null;
      if (currentContext && currentContext.locale) {
        applyLocale(currentContext.locale);
      }
      if (currentContext && currentContext.appearance) {
        document.documentElement.setAttribute("data-keyline-appearance", currentContext.appearance);
      }
      if (currentContext && currentContext.themeId) {
        document.documentElement.setAttribute("data-keyline-theme", currentContext.themeId);
      }
      if (currentContext && currentContext.themeCssVars && typeof currentContext.themeCssVars === "object") {
        var appliedKeys = window.__keylineThemeVarKeys || [];
        var nextVars = currentContext.themeCssVars;
        var nextKeys = Object.keys(nextVars);
        for (var i = 0; i < appliedKeys.length; i++) {
          var prevKey = appliedKeys[i];
          if (!(prevKey in nextVars)) {
            document.documentElement.style.removeProperty(prevKey);
          }
        }
        for (var j = 0; j < nextKeys.length; j++) {
          var k = nextKeys[j];
          if (k.indexOf("--keyline-") === 0 && typeof nextVars[k] === "string") {
            document.documentElement.style.setProperty(k, nextVars[k]);
          }
        }
        window.__keylineThemeVarKeys = nextKeys;
      }
      contextListeners.forEach(function(fn){ try { fn(currentContext); } catch (e) {} });
    } else if (msg.type === "initial_input") {
      currentInitialInput = msg.input || {};
      inputListeners.forEach(function(fn){ try { fn(currentInitialInput); } catch (e) {} });
    } else if (msg.type === "plugin_event") {
      eventListeners.forEach(function(fn){ try { fn(msg.event, msg.payload); } catch (e) {} });
    } else if (msg.type === "panel_shown") {
      shownListeners.forEach(function(fn){ try { fn(); } catch (e) {} });
    }
  });

  window.keylinePlugin = {
    slug: PLUGIN_SLUG,
    panelId: PANEL_ID,
    getContext: function() { return currentContext; },
    getLocale: function() { return currentLocale; },
    onContext: function(fn) {
      contextListeners.add(fn);
      if (currentContext) { try { fn(currentContext); } catch (e) {} }
      return function() { contextListeners.delete(fn); };
    },
    onLocale: function(fn) {
      localeListeners.add(fn);
      if (currentContext && currentContext.locale) { try { fn(currentLocale); } catch (e) {} }
      return function() { localeListeners.delete(fn); };
    },
    getInitialInput: function() { return currentInitialInput || {}; },
    onInitialInput: function(fn) {
      inputListeners.add(fn);
      if (currentInitialInput !== null) { try { fn(currentInitialInput); } catch (e) {} }
      return function() { inputListeners.delete(fn); };
    },
    onEvent: function(fn) {
      eventListeners.add(fn);
      return function() { eventListeners.delete(fn); };
    },
    onShown: function(fn) {
      shownListeners.add(fn);
      return function() { shownListeners.delete(fn); };
    },
    rpc: function(method, params) {
      var id = seq++;
      return new Promise(function(resolve, reject) {
        pending.set(id, { resolve: resolve, reject: reject });
        postHost({ type: "rpc_request", id: id, method: method, params: params || {} });
      });
    },
    insertComposerText: function(text) {
      postHost({ type: "host_action", action: "insert_composer_text", text: String(text || "") });
    },
    openBrowserUrl: function(url, title) {
      postHost({ type: "host_action", action: "open_browser_url", url: String(url || ""), title: title ? String(title) : undefined });
    },
    copyText: function(text) {
      postHost({ type: "host_action", action: "copy_text", text: String(text || "") });
    },
    copyImage: function(base64) {
      postHost({ type: "host_action", action: "copy_image", base64: String(base64 || "") });
    },
    saveFile: function(filename, opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      postHost({
        type: "host_action",
        action: "save_file",
        filename: String(filename || "output.bin"),
        text: typeof o.text === "string" ? o.text : undefined,
        base64: typeof o.base64 === "string" ? o.base64 : undefined
      });
    },
    toast: function(text, tone) {
      postHost({ type: "host_action", action: "toast", text: String(text || ""), tone: tone || "info" });
    },
    openTool: function(toolId, initialInput, pinned) {
      postHost({ type: "host_action", action: "open_tool", toolId: String(toolId || ""), initialInput: initialInput || {}, pinned: Boolean(pinned) });
    },
    sendToPartner: function(opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      postHost({
        type: "host_action",
        action: "send_to_partner",
        text: typeof o.text === "string" ? o.text : "",
        imageBase64: typeof o.imageBase64 === "string" ? o.imageBase64 : undefined,
        imageName: typeof o.imageName === "string" ? o.imageName : undefined
      });
    },
    closeDrawer: function() {
      postHost({ type: "host_action", action: "close_drawer" });
    },
    openPanel: function(targetSlug, targetPanelId) {
      postHost({
        type: "host_action",
        action: "open_panel",
        targetSlug: String(targetSlug || PLUGIN_SLUG),
        targetPanelId: String(targetPanelId || "")
      });
    },
    revealPath: function(targetPath) {
      postHost({ type: "host_action", action: "reveal_path", path: String(targetPath || "") });
    },
    refreshWorkspace: function() {
      postHost({ type: "host_action", action: "refresh_workspace" });
    },
    bindMatterWorkspace: function(workspacePath) {
      var id = seq++;
      return new Promise(function(resolve, reject) {
        pending.set(id, { resolve: resolve, reject: reject });
        postHost({
          type: "host_request",
          id: id,
          action: "bind_matter_workspace",
          workspacePath: workspacePath === null || workspacePath === undefined ? null : String(workspacePath)
        });
      });
    }
  };

  function signalReady() {
    if (!currentContext) {
      postHost({ type: "ready" });
    }
  }

  signalReady();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", signalReady, { once: true });
  }
  window.addEventListener("load", signalReady, { once: true });
  setTimeout(signalReady, 120);
  setTimeout(signalReady, 450);
})();
</script>`;
}

export class KeylinePluginRegistry {
  private readonly onCapabilityRetired?: KeylinePluginRegistryOptions["onCapabilityRetired"];
  private readonly capabilityUpgradeImpact?: KeylinePluginRegistryOptions["capabilityUpgradeImpact"];
  private readonly pluginsRoot: string;
  private readonly pluginDataRoot: string;
  private readonly registryPath: string;
  private readonly registryMetadataPath: string;
  private readonly workspaceContextCache = new Map<string, { at: number; value: AggregatedWorkspaceContextResult }>();
  private readonly bindingsPath: string;
  private readonly connectorManager?: ConnectorManager;
  private readonly onProviderChange?: KeylinePluginRegistryOptions["onProviderChange"];
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private readonly onEvent?: (event: PluginRuntimeEvent) => void;
  private readonly onLog?: (slug: string, level: string, message: string) => void;
  private readonly resolveWorkspaceBackendHandle?: KeylinePluginRegistryOptions["resolveWorkspaceBackendHandle"];

  readonly localBackend = new LocalExecutionBackend();
  private readonly state = new Map<string, PersistedPluginEntry>();
  private readonly pendingRestores = new WeakSet<PersistedPluginEntry>();
  // Revoked by disable/uninstall, renewed on reimport even at the same version.
  private readonly legacyInstallKeys = new WeakMap<PersistedPluginEntry, string>();
  private readonly hosts = new Map<string, PluginProcessHost>();
  private readonly connectorAdapters = new Map<string, ExternalConnectorPluginAdapter[]>();
  private readonly manifests = new Map<string, KeylinePluginManifest>();
  private hostRpcHandler?: (slug: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  private readonly preDispatchHooks = new Map<string, () => void>();
  private readonly repoGuards = new Map<string, () => void>();
  // Importing a new package replaces the manifest even for a same-version update.
  private readonly capabilityIcons = new WeakMap<KeylinePluginManifest, string>();
  private readonly sidecarInstallJobs = new Map<string, CliInstallProcessHandle<PluginSidecarInstallJob>>();
  private readonly preparingSidecarInstalls = new Set<string>();
  private readonly eventListeners = new Set<(event: PluginRuntimeEvent) => void>();
  private readonly islandStates = new Map<string, IslandWidgetRuntimeState>();
  private islandAlerts: IslandPluginAlert[] = [];
  private currentLocale: PluginLocale = normalizePluginLocale(process.env.KEYLINE_LOCALE);
  private bindings: PersistedProjectBindingsFile = {
    version: 1,
    projectPluginSettings: {},
    projectExecutionBackends: {},
    partnerExecutionBackends: {},
  };

  constructor(options: KeylinePluginRegistryOptions) {
    this.onCapabilityRetired = options.onCapabilityRetired;
    this.capabilityUpgradeImpact = options.capabilityUpgradeImpact;
    this.pluginsRoot = join(options.dataDir, KEYLINE_PLUGINS_DIR_NAME);
    this.pluginDataRoot = join(options.dataDir, KEYLINE_PLUGINS_DATA_DIR_NAME);
    this.registryPath = join(this.pluginsRoot, KEYLINE_PLUGIN_REGISTRY_FILE);
    this.registryMetadataPath = join(this.pluginsRoot, ".registry-metadata.json");
    this.bindingsPath = join(this.pluginsRoot, KEYLINE_PLUGIN_BINDINGS_FILE);
    this.connectorManager = options.connectorManager;
    this.onProviderChange = options.onProviderChange;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.onEvent = options.onEvent;
    this.onLog = options.onLog;
    this.resolveWorkspaceBackendHandle = options.resolveWorkspaceBackendHandle;
    this.loadRegistryFile();
    this.loadBindingsFile();
    this.migrateOfficialExternalPluginSlugs();
  }

  /**
   * One-time idempotent migration for pre-unification external official plugin slugs
   * (e.g. `agent-wechat` -> `keyline-agent-wechat`, `keyline-connector-*` -> `keyline-*`).
   * Renames package/data directories, updates unsigned `manifest.json` + `checksums.json`,
   * recomputes registry digests, and updates `project-bindings.json`.
   */
  private migrateOfficialExternalPluginSlugs(): void {
    let registryChanged = false;
    let bindingsChanged = false;

    for (const [projectId, slugMap] of Object.entries(this.bindings.projectPluginSettings)) {
      if (!isPlainObject(slugMap)) continue;
      for (const [oldSlug, newSlug] of Object.entries(OFFICIAL_CONNECTOR_SLUG_RENAMES)) {
        if (!Object.hasOwn(slugMap, oldSlug)) continue;
        if (!Object.hasOwn(slugMap, newSlug)) {
          slugMap[newSlug] = slugMap[oldSlug];
        }
        delete slugMap[oldSlug];
        this.bindings.projectPluginSettings[projectId] = slugMap;
        bindingsChanged = true;
      }
    }
    for (const binding of Object.values(this.bindings.projectExecutionBackends)) {
      if (binding && typeof binding.backendId === "string") {
        const mapped = migrateOfficialBackendId(binding.backendId);
        if (mapped !== binding.backendId) {
          binding.backendId = mapped;
          bindingsChanged = true;
        }
      }
    }
    for (const binding of Object.values(this.bindings.partnerExecutionBackends)) {
      if (binding && typeof binding.backendId === "string") {
        const mapped = migrateOfficialBackendId(binding.backendId);
        if (mapped !== binding.backendId) {
          binding.backendId = mapped;
          bindingsChanged = true;
        }
      }
    }

    for (const [oldSlug, newSlug] of Object.entries(OFFICIAL_CONNECTOR_SLUG_RENAMES)) {
      const entry = this.state.get(oldSlug);
      if (!entry || this.state.has(newSlug)) continue;
      if (entry.publisherFingerprint) continue;

      const oldPkgDir = this.packageDirFor(oldSlug);
      const newPkgDir = this.packageDirFor(newSlug);
      if (!existsSync(oldPkgDir) || existsSync(newPkgDir)) continue;
      try {
        if (!lstatSync(oldPkgDir).isDirectory()) continue;
        const oldManifestPath = join(oldPkgDir, KEYLINE_PLUGIN_MANIFEST_FILE);
        if (!existsSync(oldManifestPath)) continue;
        const rawManifest = JSON.parse(readFileSync(oldManifestPath, "utf8")) as Record<string, unknown>;
        if (!isPlainObject(rawManifest) || rawManifest.slug !== oldSlug) continue;
        if (isPlainObject(rawManifest.contributes) && rawManifest.contributes.provider !== undefined) continue;

        renameSync(oldPkgDir, newPkgDir);
        try {
          const updatedRaw = { ...rawManifest, slug: newSlug };
          writeFileSync(
            join(newPkgDir, KEYLINE_PLUGIN_MANIFEST_FILE),
            `${JSON.stringify(updatedRaw, null, 2)}\n`,
            "utf8",
          );
          const checksumsPath = join(newPkgDir, KTOOL_CHECKSUMS_FILE);
          if (existsSync(checksumsPath)) {
            const withoutChecksums = collectPluginDirectoryEntries(newPkgDir, "installed")
              .filter((f) => f.name !== KTOOL_CHECKSUMS_FILE);
            const checksumsDoc = buildChecksumsDocument(withoutChecksums);
            writeFileSync(checksumsPath, `${JSON.stringify(checksumsDoc, null, 2)}\n`, "utf8");
          }

          const files = collectPluginDirectoryEntries(newPkgDir, "installed");
          const validated = validateKeylinePluginManifest(updatedRaw);
          const { digest: skillDigest } = inspectPluginSkills(validated, files);
          const panelDigests = inspectPanels(validated, files);
          const nextEntry: PersistedPluginEntry = {
            ...entry,
            slug: newSlug,
            fileCount: files.length,
            totalBytes: files.reduce((acc, f) => acc + f.data.byteLength, 0),
          };
          if (entry.installDigest) {
            nextEntry.installDigest = installedPackageDigest(files);
          }
          if (skillDigest) {
            nextEntry.skillDigest = skillDigest;
          } else {
            delete nextEntry.skillDigest;
          }
          if (Object.keys(panelDigests).length > 0) {
            nextEntry.panelDigests = panelDigests;
          } else {
            delete nextEntry.panelDigests;
          }

          const oldDataDir = this.dataDirFor(oldSlug);
          const newDataDir = this.dataDirFor(newSlug);
          if (existsSync(oldDataDir) && !existsSync(newDataDir)) {
            renameSync(oldDataDir, newDataDir);
          }

          this.pendingRestores.delete(entry);
          this.state.delete(oldSlug);
          this.state.set(newSlug, nextEntry);
          registryChanged = true;
        } catch (err) {
          // Restore package directory if anything failed after rename.
          if (existsSync(newPkgDir) && !existsSync(oldPkgDir)) {
            try {
              writeFileSync(
                join(newPkgDir, KEYLINE_PLUGIN_MANIFEST_FILE),
                `${JSON.stringify(rawManifest, null, 2)}\n`,
                "utf8",
              );
              renameSync(newPkgDir, oldPkgDir);
            } catch { /* ignore rollback error */ }
          }
          this.onLog?.(oldSlug, "warn", `迁移官方插件标识失败：${err instanceof Error ? err.message : String(err)}`);
        }
      } catch {
        // Ignore broken legacy directory; normal loader handles it safely.
      }
    }

    if (registryChanged) {
      try { this.saveRegistryFile(); }
      catch (err) { this.onLog?.("registry", "warn", `未能保存迁移后的插件注册表：${String(err)}`); }
    }
    if (bindingsChanged) {
      try { this.saveBindingsFile(); }
      catch (err) { this.onLog?.("registry", "warn", `未能保存迁移后的插件项目绑定：${String(err)}`); }
    }
  }

  private loadRegistryFile(): void {
    this.state.clear();
    if (!existsSync(this.registryPath)) return;
    let copies: Record<string, PersistedPluginEntry> = {};
    try {
      const path = this.registryMetadataPath;
      if (existsSync(path) && lstatSync(path).isFile()) {
        const backup = JSON.parse(readFileSync(path, "utf8")) as PersistedPluginRegistryFile;
        if (backup.version === 1 && isPlainObject(backup.plugins)) copies = backup.plugins;
      }
    } catch {
      // Do not infer missing metadata from the installed directory.
    }
    try {
      const parsed = JSON.parse(readFileSync(this.registryPath, "utf8")) as PersistedPluginRegistryFile;
      if (parsed && isPlainObject(parsed.plugins)) {
        for (const [slug, raw] of Object.entries(parsed.plugins)) {
          if (SLUG_RE.test(slug) && isPlainObject(raw)) {
            const copy = copies[slug];
            const restore = !raw.packageInstallId && isPlainObject(copy) && sameInstall(slug, raw, copy) &&
              !raw.installDigest && !raw.skillDigest && !raw.panelDigests && !raw.publisherFingerprint && !raw.primaryConnector;
            const entry = restore ? copy : raw;
            const record: PersistedPluginEntry = {
              slug,
              ...(typeof entry.packageInstallId === "string" ? { packageInstallId: entry.packageInstallId } : {}),
              ...(typeof entry.installDigest === "string" ? { installDigest: entry.installDigest } : {}),
              ...(entry.panelDigests ? { panelDigests: entry.panelDigests } : {}),
              ...(typeof entry.skillDigest === "string" ? { skillDigest: entry.skillDigest } : {}),
              ...(typeof entry.uiDigest === "string" ? { uiDigest: entry.uiDigest } : {}),
              ...(typeof entry.primaryConnector === "string" && SAFE_ID_RE.test(entry.primaryConnector) ? { primaryConnector: entry.primaryConnector } : {}),
              enabled: entry.enabled !== false,
              installedAt: typeof entry.installedAt === "number" ? entry.installedAt : Date.now(),
              updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
              checksumVerified: Boolean(entry.checksumVerified),
              ...(entry.publisherFingerprint ? {publisherFingerprint: String(entry.publisherFingerprint)} : {}),
              fileCount: typeof entry.fileCount === "number" ? entry.fileCount : 0,
              totalBytes: typeof entry.totalBytes === "number" ? entry.totalBytes : 0,
            };
            if (restore) this.pendingRestores.add(record);
            this.state.set(slug, record);
          }
        }
      }
    } catch {
      // Ignore corrupt registry file
    }
  }

  private saveRegistryFile(): void {
    mkdirSync(this.pluginsRoot, { recursive: true, mode: 0o700 });
    const save = (path: string, doc: PersistedPluginRegistryFile) => {
      const tmp = `${path}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
      writeFileSync(tmp, JSON.stringify(doc, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, path);
    };
    const entries = [...this.state];
    const protectedRows = entries.filter(([, row]) => row.installDigest);
    const metadata = this.registryMetadataPath;
    if (protectedRows.length) save(metadata, { version: 1, plugins: Object.fromEntries(protectedRows) });
    else if (existsSync(metadata)) rmSync(metadata);
    save(this.registryPath, { version: 1, plugins: Object.fromEntries(entries.map(([slug, row]) =>
      [slug, this.pendingRestores.has(row) ? legacyRegistryEntry(row) : row])) });
  }

  private loadBindingsFile(): void {
    if (!existsSync(this.bindingsPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.bindingsPath, "utf8")) as Partial<PersistedProjectBindingsFile>;
      if (parsed && typeof parsed === "object") {
        this.bindings = {
          version: 1,
          projectPluginSettings: isPlainObject(parsed.projectPluginSettings)
            ? (parsed.projectPluginSettings as PersistedProjectBindingsFile["projectPluginSettings"])
            : {},
          projectExecutionBackends: isPlainObject(parsed.projectExecutionBackends)
            ? (parsed.projectExecutionBackends as Record<string, ProjectExecutionBinding>)
            : {},
          partnerExecutionBackends: isPlainObject(parsed.partnerExecutionBackends)
            ? (parsed.partnerExecutionBackends as Record<string, PartnerExecutionBinding>)
            : {},
        };
      }
    } catch {
      // Ignore corrupt bindings file
    }
  }

  private saveBindingsFile(): void {
    mkdirSync(this.pluginsRoot, { recursive: true, mode: 0o700 });
    const tmp = `${this.bindingsPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    writeFileSync(tmp, JSON.stringify(this.bindings, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.bindingsPath);
  }

  private packageDirFor(slug: string): string {
    return join(this.pluginsRoot, slug);
  }

  exportPluginArchive(slug: string): {
    archive: Buffer;
    filename: string;
    manifest: KeylinePluginManifest;
    fileCount: number;
  } {
    const pkgDir = this.packageDirFor(slug);
    if (!existsSync(pkgDir)) {
      throw new Error(`未找到已安装的插件「${slug}」包目录。`);
    }
    return packKeylinePluginDir(pkgDir);
  }

  private dataDirFor(slug: string): string {
    return join(this.pluginDataRoot, slug);
  }

  private readInstalledManifest(slug: string): KeylinePluginManifest | null {
    const manifestPath = join(this.packageDirFor(slug), KEYLINE_PLUGIN_MANIFEST_FILE);
    if (!existsSync(manifestPath)) return null;
    try {
      const entry = this.state.get(slug);
      if (entry && this.pendingRestores.has(entry)) {
        const pkg = this.packageDirFor(slug);
        if (!lstatSync(pkg).isDirectory()) return null;
        const files = collectPluginDirectoryEntries(pkg, "installed");
        if (installedPackageDigest(files) !== entry.installDigest) return null;
        const manifest = files.find(f => f.name === KEYLINE_PLUGIN_MANIFEST_FILE);
        if (!manifest) return null;
        const checked = validateKeylinePluginManifest(JSON.parse(manifest.data.toString("utf8")));
        if (checked.slug !== slug || verifyPluginPublisher(files, entry.publisherFingerprint) !== entry.publisherFingerprint) return null;
        this.pendingRestores.delete(entry);
        return checked;
      }
      if (entry?.publisherFingerprint) verifyPluginPublisher(collectPluginDirectoryEntries(this.packageDirFor(slug)),entry.publisherFingerprint);
      const manifest = validateKeylinePluginManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
      return manifest.slug === slug ? manifest : null;
    } catch {
      return null;
    }
  }

  private readInstalledIconDataUrl(slug: string, manifest: KeylinePluginManifest): string | undefined {
    if (!manifest.icon || !safeRelativePath(manifest.icon)) return undefined;
    const full = join(this.packageDirFor(slug), manifest.icon);
    if (!existsSync(full)) return undefined;
    try {
      return encodeIconDataUrl(manifest.icon, readFileSync(full));
    } catch {
      return undefined;
    }
  }

  private emitPluginEvent(ev: PluginRuntimeEvent): void {
    if (ev.pluginSlug !== "__host__" && (ev.event === "island.state" || ev.event === "island.alert" || ev.event === "island.clearAlert")) {
      this.handlePluginIslandEvent(ev.pluginSlug, ev.event, ev.payload);
    }
    this.onEvent?.(ev);
    for (const listener of this.eventListeners) {
      try {
        listener(ev);
      } catch { /* ignore */ }
    }
  }

  subscribeEvents(listener: (event: PluginRuntimeEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  getLocale(): PluginLocale {
    return this.currentLocale;
  }

  setLocale(rawLocale: unknown): PluginLocale {
    const next = normalizePluginLocale(rawLocale);
    const changed = this.currentLocale !== next;
    this.currentLocale = next;

    for (const host of this.hosts.values()) {
      host.setLocale(next);
    }

    for (const [slug, adapters] of this.connectorAdapters.entries()) {
      const rawManifest = this.manifests.get(slug);
      if (!rawManifest) continue;
      const localized = localizePluginManifest(rawManifest, next);
      const connectors = localized.contributes.connectors ?? [];
      const pkgDir = this.packageDirFor(slug);
      const dataDir = this.dataDirFor(slug);
      const iconDataUrl = this.readInstalledIconDataUrl(slug, localized);
      const sidecarProbe = localized.runtime.sidecar
        ? resolveSidecarExecutable(pkgDir, dataDir, localized.runtime.sidecar.command, this.nodePath)
        : undefined;

      adapters.forEach((adapter, idx) => {
        adapter.setLocale(next);
        adapter.setLocalizedLabel(localized.name);
        const connector = connectors[idx];
        if (this.connectorManager && connector) {
          const meta = buildExternalPlatformMeta(
            localized,
            connector,
            adapter.platform,
            iconDataUrl,
            sidecarProbe?.found,
            sidecarProbe?.source,
          );
          this.connectorManager.registerPlugin(adapter, meta);
        }
      });
    }

    if (changed) {
      this.emitPluginEvent({
        pluginSlug: "__host__",
        event: "workspace.contextChanged",
        payload: { locale: next },
        timestamp: Date.now(),
      });
    }

    return next;
  }

  setHostRpcHandler(handler?: (slug: string, method: string, params: Record<string, unknown>) => Promise<unknown>): void {
    this.hostRpcHandler = handler;
  }

  registerPreDispatch(requestId: string, fn: () => void): () => void {
    this.preDispatchHooks.set(requestId, fn);
    return () => {
      if (this.preDispatchHooks.get(requestId) === fn) this.preDispatchHooks.delete(requestId);
    };
  }

  invokePreDispatch(requestId: string): void {
    const fn = this.preDispatchHooks.get(requestId);
    if (fn) fn();
  }

  registerRepositoryGuard(guardId: string, fn: () => void): () => void {
    this.repoGuards.set(guardId, fn);
    return () => {
      if (this.repoGuards.get(guardId) === fn) this.repoGuards.delete(guardId);
    };
  }

  invokeRepositoryGuard(guardId: string): void {
    const fn = this.repoGuards.get(guardId);
    if (fn) fn();
  }

  private async handlePluginHostRequest(
    _slug: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === "host.resolvePtyAttach") {
      const explicitBackendId = typeof params.backendId === "string" ? params.backendId : undefined;
      const explicitHandleId = typeof params.backendHandleId === "string" ? params.backendHandleId : undefined;
      let backendId = explicitBackendId;
      let handleId = explicitHandleId;
      let resolvedCwd = typeof params.cwd === "string" ? params.cwd : undefined;

      if ((!backendId || !handleId) && this.resolveWorkspaceBackendHandle) {
        const found = this.resolveWorkspaceBackendHandle({
          taskId: typeof params.taskId === "string" ? params.taskId : undefined,
          rootTaskId: typeof params.rootTaskId === "string" ? params.rootTaskId : undefined,
          matterId: typeof params.matterId === "string" ? params.matterId : undefined,
          cwd: resolvedCwd,
        });
        if (found) {
          backendId = found.backendId;
          handleId = found.backendHandleId;
          if (!resolvedCwd && found.cwd) resolvedCwd = found.cwd;
        }
      }

      if (!backendId || backendId === LOCAL_EXECUTION_BACKEND_ID || !handleId) {
        return null;
      }
      const provider = this.getExecutionBackend(backendId);
      if (!provider?.getPtyAttachCommand) return null;
      return provider.getPtyAttachCommand(handleId, { cwd: resolvedCwd });
    }

    if (method === "host.getProjectSettings") {
      const projectId = typeof params.projectId === "string" ? params.projectId : "";
      const pluginSlug = typeof params.pluginSlug === "string" ? params.pluginSlug : _slug;
      return this.getProjectPluginSettings(projectId, pluginSlug);
    }

    if (method === "host.islandUpdate") {
      const accepted = this.ingestIslandState(_slug, params);
      return { ok: accepted };
    }

    if (method === "host.islandAlert") {
      const alert = this.ingestIslandAlert(_slug, params);
      return { ok: Boolean(alert), ...(alert ? { id: alert.id } : {}) };
    }

    if (method === "host.islandClearAlert") {
      const alertId = typeof params.id === "string" ? params.id.trim() : "";
      const cleared = this.clearIslandAlert(_slug, alertId || undefined);
      return { ok: cleared };
    }

    if (this.hostRpcHandler) {
      return this.hostRpcHandler(_slug, method, params);
    }

    throw new Error(`未知宿主回调方法：${method}`);
  }

  private resolveConnectorPlatform(
    slug: string,
    connector: PluginConnectorContribution,
    totalCount: number,
  ): ConnectorPlatform {
    if (connector.platformId && OFFICIAL_RESERVED_PLATFORMS[slug] === connector.platformId) {
      return connector.platformId;
    }
    if (totalCount > 1 && connector.id && this.state.get(slug)?.primaryConnector !== connector.id) {
      return `ext:${slug}:${connector.id}` as ExternalConnectorPlatform;
    }
    return `ext:${slug}` as ExternalConnectorPlatform;
  }

  private connectorPlatformsForManifest(slug: string, manifest: KeylinePluginManifest): ConnectorPlatform[] {
    const connectors = manifest.contributes.connectors ?? [];
    if (connectors.length === 0) return [];
    return connectors.map((c) => this.resolveConnectorPlatform(slug, c, connectors.length));
  }

  capabilityIcon(slug: string): string | undefined {
    const ext = getPluginExtensionByCapabilitySlug(slug);
    const resolvedSlug = ext?.slug ?? slug;
    if (ext?.iconDataUrl) return ext.iconDataUrl;
    const manifest = this.manifests.get(resolvedSlug);
    if (!manifest?.icon || !this.state.get(resolvedSlug)?.enabled) return undefined;
    const cached = this.capabilityIcons.get(manifest);
    if (cached) return cached;
    const icon = this.readInstalledIconDataUrl(resolvedSlug, manifest);
    if (icon) this.capabilityIcons.set(manifest, icon);
    return icon;
  }

  capabilityManifests() {
    return [...this.manifests.entries()].flatMap(([slug, manifest]) => {
      const entry = this.state.get(slug);
      if (!entry?.enabled || manifest.schemaVersion < 2 || !manifest.contributes.accounts?.length || (manifest.os && !manifest.os.includes(currentOsTag()))) return [];
      const connectors = manifest.contributes.connectors ?? [];
      const platforms = this.connectorPlatformsForManifest(slug, manifest);
      const capabilitySlug = manifest.contributes.capabilitySlug ?? slug;
      return [{
        slug,
        capabilitySlug,
        manifest,
        generation: entry.updatedAt,
        platforms: new Map(connectors.map((c, i) => [c.id ?? "default", platforms[i]!])),
      }];
    });
  }

  /** Resolve only the installed view declaration. A missing or modified file falls back to the schema UI. */
  capabilityPanel(capSlug: string, viewId: string): string | undefined {
    const slug = getPluginExtensionByCapabilitySlug(capSlug)?.slug ?? capSlug;
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug);
    if (!entry?.enabled || !entry.panelDigests || !manifest || manifest.schemaVersion < 2 ||
        (manifest.os && !manifest.os.includes(currentOsTag()))) return;
    const name = manifest.contributes.resources?.find((r) => r.view?.id === viewId)?.view?.panelEntry;
    if (!name || !Object.hasOwn(entry.panelDigests, name)) return;
    const root = this.packageDirFor(slug);
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (!lstatSync(root).isDirectory() || !stat.isFile() || stat.size > 512 * 1024) return;
      const data = readFileSync(path);
      if (createHash("sha256").update(data).digest("hex") === entry.panelDigests[name]) return data.toString("utf8");
    } catch { /* The plugin may have been removed during a reload. */ }
    return;
  }

  listCapabilitySkills(capSlug: string): PluginSkillSource[] {
    const slug = getPluginExtensionByCapabilitySlug(capSlug)?.slug ?? capSlug;
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug);
    if (!entry?.enabled || !entry.skillDigest || !manifest || manifest.schemaVersion < 2 || !manifest.contributes.skills?.length ||
      (manifest.os && !manifest.os.includes(currentOsTag()))) return [];
    const pkg = this.packageDirFor(slug);
    const root = join(pkg, "skills");
    try {
      if (!lstatSync(pkg).isDirectory() || !lstatSync(root).isDirectory()) throw new Error("技能目录无效");
      const { skills, digest } = inspectPluginSkills(manifest, collectPluginDirectoryEntries(root, "skills"), pkg);
      if (digest !== entry.skillDigest) throw new Error("技能内容已变化，请重新安装插件");
      return skills;
    } catch (err) {
      this.onLog?.(slug, "warn", `未加载插件技能：${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  private readInstalledConnectorUi(slug: string, manifest: KeylinePluginManifest): Record<string, unknown> | undefined {
    const uiRel = manifest.contributes.connectorUi;
    if (!uiRel) return undefined;
    const entry = this.state.get(slug);
    const root = this.packageDirFor(slug);
    const filePath = join(root, uiRel);
    try {
      const stat = lstatSync(filePath);
      if (!lstatSync(root).isDirectory() || !stat.isFile() || stat.size > 256 * 1024) return undefined;
      const data = readFileSync(filePath);
      if (entry?.uiDigest && createHash("sha256").update(data).digest("hex") !== entry.uiDigest) {
        this.onLog?.(slug, "warn", "连接器界面描述文件校验不匹配，已忽略。");
        return undefined;
      }
      const parsed = JSON.parse(data.toString("utf8"));
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private readInstalledLegacySkills(slug: string, manifest: KeylinePluginManifest): AgentSkill[] {
    const entry = this.state.get(slug);
    if (!manifest.contributes.legacySkills?.length) return [];
    const pkg = this.packageDirFor(slug);
    const root = join(pkg, "skills");
    try {
      if (!lstatSync(pkg).isDirectory() || !lstatSync(root).isDirectory()) return [];
      const { legacySkills, digest } = inspectPluginSkills(manifest, collectPluginDirectoryEntries(root, "skills"), pkg);
      if (entry?.skillDigest && digest !== entry.skillDigest) return [];
      return legacySkills.map((s) => {
        const raw = readFileSync(join(s.directory, "SKILL.md"), "utf8");
        return parseSkill(raw, "builtin");
      });
    } catch {
      return [];
    }
  }

  private isDeclarativeOnlyPlugin(manifest: KeylinePluginManifest): boolean {
    return manifest.runtime.mode === "declarative"
      || (manifest.runtime.mode === "sandbox-fn" && manifest.runtime.entry === KEYLINE_PLUGIN_MANIFEST_FILE);
  }

  private hasNonConnectorDaemonRuntime(manifest: KeylinePluginManifest): boolean {
    if (this.isDeclarativeOnlyPlugin(manifest)) return false;
    // Unified v4 executable plugins ALWAYS own one shared PluginProcessHost per slug.
    if (manifest.schemaVersion >= 4) return true;
    if (manifest.runtime.mode !== "daemon") return false;
    const c = manifest.contributes;
    const hasConnectors = Boolean(c.connectors?.length);
    const hasOther = Boolean(
      c.workspaceHooks?.length
      || c.workspacePanels?.length
      || c.contextActions?.length
      || c.executionBackends?.length
      || c.agentTools?.length
      || c.microTools?.length
      || c.statusBadges?.length
      || c.islandWidgets?.length,
    );
    return hasOther || !hasConnectors;
  }

  private activatePluginExtension(
    slug: string,
    manifest: KeylinePluginManifest,
    options?: { restartEndpoints?: boolean },
  ): void {
    const localized = localizePluginManifest(manifest, this.currentLocale);
    const pkgDir = this.packageDirFor(slug);
    const dataDir = this.dataDirFor(slug);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const iconDataUrl = this.readInstalledIconDataUrl(slug, localized);
    const platforms = this.connectorPlatformsForManifest(slug, localized);

    let host = this.hosts.get(slug);
    if (this.hasNonConnectorDaemonRuntime(manifest) && !host) {
      host = this.createHostForPlugin(slug, manifest, platforms[0]);
    }

    const connectors = localized.contributes.connectors ?? [];
    const sidecarProbe = localized.runtime.sidecar
      ? resolveSidecarExecutable(pkgDir, dataDir, localized.runtime.sidecar.command, this.nodePath)
      : undefined;
    const connectorMetas: ConnectorPlatformMeta[] = [];

    if (connectors.length > 0) {
      const adapters: ExternalConnectorPluginAdapter[] = [];
      for (let i = 0; i < connectors.length; i++) {
        const connector = connectors[i]!;
        const platform = platforms[i]!;
        const meta = buildExternalPlatformMeta(
          localized,
          connector,
          platform,
          iconDataUrl,
          sidecarProbe?.found,
          sidecarProbe?.source,
        );
        connectorMetas.push(meta);
        if (this.connectorManager) {
          const adapter = new ExternalConnectorPluginAdapter({
            manifest: localized,
            connector,
            platform,
            packageDir: pkgDir,
            dataDir,
            ...(manifest.schemaVersion >= 4 && host ? { sharedHost: host } : {}),
            registerPreDispatch: (reqId, fn) => this.registerPreDispatch(reqId, fn),
            nodePath: this.nodePath,
            disableSandbox: this.disableSandbox,
            locale: this.currentLocale,
            onLog: this.onLog,
          });
          adapters.push(adapter);
          this.connectorManager.registerPlugin(adapter, meta);
          if (options?.restartEndpoints) {
            for (const ep of this.connectorManager.store.listEndpoints(platform)) {
              if (ep.enabled) {
                void this.connectorManager.restartEndpoint(ep.id);
              }
            }
          }
        }
      }
      if (adapters.length > 0) this.connectorAdapters.set(slug, adapters);
    }

    const connectorUi = this.readInstalledConnectorUi(slug, manifest);
    const legacySkills = this.readInstalledLegacySkills(slug, manifest);
    const extension: RegisteredPluginExtension = {
      slug,
      manifest: localized,
      packageDir: pkgDir,
      ...(host ? { host } : {}),
      platforms,
      ...(platforms[0] ? { primaryPlatform: platforms[0] } : {}),
      connectorMetas,
      ...(connectorUi ? { connectorUi } : {}),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      ...(legacySkills.length ? { legacySkills } : {}),
      capabilitySlug: localized.contributes.capabilitySlug ?? slug,
    };
    replacePluginExtension(slug, extension);
    if ((connectorUi || platforms.some((p) => !p.startsWith("ext:"))) && platforms[0]) {
      this.onProviderChange?.(platforms[0], true);
    }
  }

  private async deactivatePluginExtension(slug: string, preserveSubscriptions = false): Promise<void> {
    const manifest = this.manifests.get(slug);
    const platforms = manifest ? this.connectorPlatformsForManifest(slug, manifest) : [];
    const hadUiOrReserved = Boolean(manifest?.contributes.connectorUi || platforms.some((p) => !p.startsWith("ext:")));
    await this.unregisterPluginConnectors(slug, preserveSubscriptions);
    const host = this.hosts.get(slug);
    if (host) {
      await host.stop({ preserveDetachedSidecar: false });
      this.hosts.delete(slug);
    }
    replacePluginExtension(slug);
    if (hadUiOrReserved && platforms[0]) {
      this.onProviderChange?.(platforms[0], false);
    }
  }

  private registerPluginConnectors(
    slug: string,
    manifest: KeylinePluginManifest,
    options?: { restartEndpoints?: boolean },
  ): void {
    this.activatePluginExtension(slug, manifest, options);
  }

  private async unregisterPluginConnectors(slug: string, preserveSubscriptions = false): Promise<void> {
    const adapters = this.connectorAdapters.get(slug);
    if (!adapters || adapters.length === 0) return;
    if (this.connectorManager) {
      for (const adapter of adapters) {
        await this.connectorManager.unregisterPlugin(adapter.platform, { preserveSubscriptions });
      }
    }
    await Promise.all(adapters.map((adapter) => adapter.dispose()));
    if (this.connectorAdapters.get(slug) === adapters) this.connectorAdapters.delete(slug);
  }

  private createHostForPlugin(
    slug: string,
    manifest: KeylinePluginManifest,
    primaryPlatform?: ConnectorPlatform,
  ): PluginProcessHost {
    const isV4 = manifest.schemaVersion >= 4;
    const hasManagedSidecarFirst = Boolean(manifest.runtime.startOnEnable || manifest.runtime.sidecar?.detached);
    const host = new PluginProcessHost({
      manifest,
      packageDir: this.packageDirFor(slug),
      dataDir: this.dataDirFor(slug),
      ...(primaryPlatform ? { platform: primaryPlatform } : {}),
      protocolMode: "unified",
      cwdMode: "dataDir",
      autoStartSidecar: isV4 ? hasManagedSidecarFirst : true,
      ...(isV4 && !manifest.runtime.startOnEnable ? { idleTimeoutMs: 60_000 } : {}),
      nodePath: this.nodePath,
      disableSandbox: this.disableSandbox,
      locale: this.currentLocale,
      onEvent: (ev) => this.emitPluginEvent(ev),
      onLog: this.onLog,
      onHostRequest: (reqSlug, method, params) => this.handlePluginHostRequest(reqSlug, method, params),
    });
    this.hosts.set(slug, host);
    this.manifests.set(slug, manifest);
    if (manifest.runtime.startOnEnable) {
      void host.ensureStarted().catch((error) => {
        this.onLog?.(slug, "warn", error instanceof Error ? error.message : String(error));
      });
    }
    return host;
  }

  private preserveLegacySkills(slug: string, entry: PersistedPluginEntry, manifest: KeylinePluginManifest) {
    if (entry.installDigest || !entry.skillDigest || !manifest.contributes.skills?.length) return false;
    try {
      const pkg = this.packageDirFor(slug);
      if (!lstatSync(pkg).isDirectory()) return false;
      const files = collectPluginDirectoryEntries(pkg, "installed");
      if (inspectPluginSkills(manifest, files).digest !== entry.skillDigest) return false;
      if (verifyPluginPublisher(files, entry.publisherFingerprint) !== entry.publisherFingerprint) return false;
      const panels = inspectPanels(manifest, files);
      if (Object.entries(entry.panelDigests ?? {}).some(([key, digest]) => panels[key] !== digest)) return false;
      entry.installDigest = installedPackageDigest(files);
      return true;
    } catch { return false; }
  }

  loadInstalledPlugins(): KeylinePluginRecord[] {
    let migrated = false;
    for (const [slug, entry] of this.state.entries()) {
      const manifest = this.readInstalledManifest(slug);
      if (!manifest) continue;
      this.manifests.set(slug, manifest);
      if (this.preserveLegacySkills(slug, entry, manifest)) migrated = true;
      if (!entry.enabled) continue;
      if (manifest.os && !manifest.os.includes(currentOsTag())) continue;
      this.activatePluginExtension(slug, manifest);
    }
    if (migrated) {
      try { this.saveRegistryFile(); }
      catch (err) { this.onLog?.("registry", "warn", "未能保存历史安装的技能校验记录：" + String(err)); }
    }
    return this.listPlugins();
  }

  private readSourceEntries(source: KeylinePluginImportSource, purpose: "install" | "publish" = "install"): {
    format: "kplugin-zip-v1" | "directory";
    skillDigest?: string;
    uiDigest?: string;
    panelDigests?: Record<string,string>;
    entries: ZipReadEntry[];
    manifest: KeylinePluginManifest;
    hasChecksums: boolean;
    checksumVerified: boolean;
    publisherFingerprint?: string;
    iconDataUrl?: string;
    totalBytes: number;
  } {
    let format: "kplugin-zip-v1" | "directory";
    let entries: ZipReadEntry[];

    if (source.archiveBuffer || source.archiveBase64 || source.archivePath?.trim()) {
      let buf: Buffer;
      if (source.archiveBuffer) {
        buf = source.archiveBuffer;
      } else if (source.archiveBase64) {
        buf = Buffer.from(source.archiveBase64.replace(/^data:[^;]+;base64,/, "").trim(), "base64");
      } else {
        const targetFile = resolveLocalPluginPath(source.archivePath!);
        if (!existsSync(targetFile)) {
          throw new Error(`找不到指定的 .kplugin 插件包文件：${targetFile}`);
        }
        const stat = statSync(targetFile);
        if (!stat.isFile()) {
          throw new Error(`指定路径不是有效的 .kplugin 文件：${targetFile}`);
        }
        if (stat.size <= 0 || stat.size > MAX_PACKAGE_BYTES) {
          throw new Error(`.kplugin 文件为空或超出 ${Math.round(MAX_PACKAGE_BYTES / (1024 * 1024))} MiB 大小限制。`);
        }
        buf = readFileSync(targetFile);
      }
      if (!isZipBuffer(buf)) {
        throw new Error("导入的文件不是有效的 .kplugin (ZIP) 插件包。");
      }
      format = "kplugin-zip-v1";
      entries = extractZipArchive(buf, {
        maxFiles: MAX_PACKAGE_FILES,
        maxTotalBytes: MAX_PACKAGE_BYTES,
        maxSingleFileBytes: MAX_SINGLE_FILE_BYTES,
      });
    } else if (source.directoryPath?.trim()) {
      const targetDir = resolveLocalPluginPath(source.directoryPath);
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        throw new Error(`指定的插件目录不存在：${targetDir}`);
      }
      format = "directory";
      entries = collectPluginDirectoryEntries(targetDir);
    } else {
      throw new Error("请提供 .kplugin 压缩包路径/内容或本地插件目录路径。");
    }

    for (const entry of entries) {
      if (!safeRelativePath(entry.name)) {
        throw new Error(`插件包包含非法文件路径：${entry.name}`);
      }
    }

    const manifestEntry = entries.find((e) => e.name === KEYLINE_PLUGIN_MANIFEST_FILE);
    if (!manifestEntry) {
      throw new Error(`插件包缺少 ${KEYLINE_PLUGIN_MANIFEST_FILE}。`);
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
    const manifest = validateKeylinePluginManifest(rawManifest);
    const { digest: skillDigest } = inspectPluginSkills(manifest, entries);
    const { digest: uiDigest } = inspectConnectorUi(manifest, entries);
    const panelDigests = inspectPanels(manifest, entries);

    if (purpose === "install" && manifest.os && !manifest.os.includes(currentOsTag())) {
      throw new Error(`此插件仅支持 ${manifest.os.join(" / ")}，当前系统为 ${currentOsTag()}。`);
    }
    if (manifest.runtime.mode !== "declarative" && !entries.some((e) => e.name === manifest.runtime.entry)) {
      throw new Error(`插件包缺少入口文件：${manifest.runtime.entry}`);
    }
    if (manifest.runtime.sidecar?.command.includes("/") && !entries.some((e) => e.name === manifest.runtime.sidecar!.command)) {
      throw new Error(`插件包缺少声明的 Sidecar 可执行文件：${manifest.runtime.sidecar.command}`);
    }
    for (const panel of manifest.contributes.workspacePanels ?? []) {
      if (panel.ui === "webview" && panel.entry && !entries.some((e) => e.name === panel.entry)) {
        throw new Error(`插件包缺少 WebView 面板文件：${panel.entry}`);
      }
    }
    for (const mt of manifest.contributes.microTools ?? []) {
      if (mt.entry && !entries.some((e) => e.name === mt.entry)) {
        throw new Error(`插件包缺少小工具入口文件：${mt.entry}`);
      }
    }
    for (const widget of manifest.contributes.islandWidgets ?? []) {
      if (widget.expanded?.ui === "webview" && widget.expanded.entry && !entries.some((e) => e.name === widget.expanded!.entry)) {
        throw new Error(`插件包缺少灵动岛 WebView 文件：${widget.expanded.entry}`);
      }
    }

    const hasChecksums = entries.some((e) => e.name === KTOOL_CHECKSUMS_FILE);
    let checksumVerified = false;
    if (hasChecksums) {
      const verifyRes = verifyArchiveChecksums(entries);
      if (!verifyRes.verified) {
        throw new Error("插件包完整性校验失败：SHA-256 不匹配。");
      }
      checksumVerified = true;
    }

    let iconDataUrl: string | undefined;
    if (manifest.icon) {
      const iconEntry = entries.find((e) => e.name === manifest.icon);
      if (iconEntry) iconDataUrl = encodeIconDataUrl(iconEntry.name, iconEntry.data);
    }

    const totalBytes = entries.reduce((acc, e) => acc + e.data.byteLength, 0);
    return {
      format,
      skillDigest,
      ...(uiDigest ? { uiDigest } : {}),
      ...(Object.keys(panelDigests).length ? { panelDigests } : {}),
      entries,
      manifest,
      hasChecksums,
      checksumVerified,
      publisherFingerprint: verifyPluginPublisher(entries, this.state.get(manifest.slug)?.publisherFingerprint),
      iconDataUrl,
      totalBytes,
    };
  }

  private upgradeReview(previous: KeylinePluginManifest | undefined, next: KeylinePluginManifest) {
    if (!previous || (previous.schemaVersion < 2 && next.schemaVersion < 2)) return {};
    const addedPermissions = next.runtime.permissions.filter(p => !previous.runtime.permissions.includes(p));
    if (!addedPermissions.length) return {};
    return {
      addedPermissions,
      changeKey: createHash("sha256").update(JSON.stringify([previous.slug,previous.version,next])).digest("hex"),
    };
  }

  inspectImport(source: KeylinePluginImportSource, purpose: "install" | "publish" = "install"): KeylinePluginImportPreview {
    // Authors may prepare an archive for another OS. importPlugin always validates the local OS.
    const parsed = this.readSourceEntries(source, purpose);
    const manifest = localizePluginManifest(parsed.manifest, this.currentLocale);
    const legacySlug = OFFICIAL_RESERVED_PLATFORMS[manifest.slug] ? legacyProviderSlugFor(manifest.slug) : undefined;
    const existing = this.readInstalledManifest(manifest.slug)
      ?? (legacySlug ? this.readInstalledManifest(legacySlug) : null);
    const upgradeImpact = existing && existing.schemaVersion >= 2 ? this.capabilityUpgradeImpact?.(manifest.slug) : undefined;
    const elevatedPermissions = manifest.runtime.permissions.filter((p) => ELEVATED_PERM_SET.has(p));
    const c = manifest.contributes;
    return {
      format: parsed.format,
      pluginSchema: manifest.schemaVersion,
      ...(manifest.runtime.startOnEnable ? { startOnEnable: true } : {}),
      ...this.upgradeReview(existing ?? undefined, parsed.manifest),
      ...(upgradeImpact ? { upgradeImpact } : {}),
      slug: manifest.slug,
      name: manifest.name,
      shortName: manifest.shortName?.trim() || manifest.name,
      version: manifest.version,
      ...(manifest.author ? { author: manifest.author } : {}),
      category: manifest.category,
      tagline: manifest.tagline,
      runtimeMode: manifest.runtime.mode,
      permissions: manifest.runtime.permissions,
      elevatedPermissions,
      ...(manifest.os ? { os: manifest.os } : {}),
      ...(manifest.minAppVersion ? { minAppVersion: manifest.minAppVersion } : {}),
      ...(manifest.engines?.keyline ? { enginesKeyline: manifest.engines.keyline } : {}),
      riskLevel: manifest.riskLevel,
      ...(manifest.riskNotice ? { riskNotice: manifest.riskNotice } : {}),
      contributionSummary: {
        ...(manifest.schemaVersion >= 2 ? {
          ...(c.skills?.length ? { skills: c.skills.length } : {}),
          accounts: c.accounts?.length ?? 0, resources: c.resources?.length ?? 0,
          actions: c.actions?.length ?? 0, eventSources: c.eventSources?.length ?? 0, webApps: c.webApps?.length ?? 0,
        } : {}),
        connectors: c.connectors?.length ?? 0,
        workspaceHooks: c.workspaceHooks?.length ?? 0,
        workspaceDiff: c.workspaceDiff?.length ?? 0,
        projectSettings: c.projectSettings?.length ?? 0,
        statusBadges: c.statusBadges?.length ?? 0,
        workspacePanels: c.workspacePanels?.length ?? 0,
        contextActions: c.contextActions?.length ?? 0,
        executionBackends: c.executionBackends?.length ?? 0,
        agentTools: c.agentTools?.length ?? 0,
        microTools: c.microTools?.length ?? 0,
        islandWidgets: c.islandWidgets?.length ?? 0,
      },
      supportsSidecar: Boolean(manifest.runtime.sidecar),
      ...(manifest.runtime.sidecar ? {
        sidecarCommand: manifest.runtime.sidecar.command,
        sidecarDetached: Boolean(manifest.runtime.sidecar.detached),
      } : {}),
      ...(manifest.runtime.sidecar?.install ? {
        sidecarInstallManager: manifest.runtime.sidecar.install.manager,
        sidecarInstallPackage: manifest.runtime.sidecar.install.packageName,
      } : {}),
      fileCount: parsed.entries.length,
      totalBytes: parsed.totalBytes,
      hasChecksums: parsed.hasChecksums,
      checksumVerified: parsed.checksumVerified,
      ...(parsed.publisherFingerprint ? {publisherFingerprint:parsed.publisherFingerprint} : {}),
      ...(parsed.iconDataUrl ? { iconDataUrl: parsed.iconDataUrl } : {}),
      isUpgrade: Boolean(existing),
      ...(existing ? { existingVersion: existing.version } : {}),
    };
  }

  async importPlugin(source: KeylinePluginImportSource): Promise<KeylinePluginRecord> {
    const parsed = this.readSourceEntries(source);
    const { manifest } = parsed;
    const previous = this.manifests.get(manifest.slug);
    const review = this.upgradeReview(previous,manifest);
    if (review.changeKey && review.changeKey !== source.approvedChange) {
      throw new Error("此次升级增加了权限。请在插件设置中检查变更并确认安装，已保留原插件。");
    }
    const oldConnectors = previous?.contributes.connectors ?? [];
    const nextConnectors = manifest.contributes.connectors ?? [];
    let primaryConnector = this.state.get(manifest.slug)?.primaryConnector;
    if (oldConnectors.length === 1 && nextConnectors.length > 1) {
      const priorId = oldConnectors[0].id;
      const original = nextConnectors.find(c => !c.id) ?? nextConnectors.find(c => c.id === "default");
      if (!priorId && !original) {
        throw new Error("无法确定原连接器。保留无标识的连接器，或将它明确标为 default。");
      }
      primaryConnector = priorId ?? original?.id;
      if (priorId && !nextConnectors.some(c => c.id === priorId)) {
        throw new Error("升级时须保留原连接器的标识，避免已有账号绑定到其他平台。");
      }
    }
    if (oldConnectors.length > 1 && nextConnectors.length) {
      const oldPrimary = oldConnectors.find(c => !c.id || c.id === primaryConnector);
      const matching = nextConnectors.find(c => (c.id ?? "default") === (oldPrimary?.id ?? "default"));
      if ((oldPrimary && !matching) || (!oldPrimary && (nextConnectors.length === 1 || nextConnectors.some(c => !c.id)))) {
        throw new Error("升级或降级不能把原平台指派给其他连接器。");
      }
      if (oldPrimary) primaryConnector = matching?.id;
    }
    if (nextConnectors.length > 1 &&
        new Set(nextConnectors.map(c => !c.id || c.id === primaryConnector ? "" : c.id)).size !== nextConnectors.length) {
      throw new Error("同一插件的连接器平台标识必须唯一。");
    }
    if (previous && (manifest.schemaVersion >= 2 || previous.schemaVersion >= 2) && previous.author !== manifest.author) {
      throw new Error("插件发布者发生变化，请核实来源后重新安装。");
    }

    mkdirSync(this.pluginsRoot, { recursive: true, mode: 0o700 });
    const pkgDir = this.packageDirFor(manifest.slug);
    const stageDir = join(this.pluginsRoot, `.stage-${manifest.slug}-${randomUUID()}`);
    const backupDir = stageDir + ".previous";
    const legacyProviderSlug = OFFICIAL_RESERVED_PLATFORMS[manifest.slug] ? legacyProviderSlugFor(manifest.slug) : undefined;
    const legacyEntry = legacyProviderSlug ? this.state.get(legacyProviderSlug) : undefined;
    const legacyManifest = legacyProviderSlug ? this.manifests.get(legacyProviderSlug) : undefined;
    const existing = this.state.get(manifest.slug);
    let detached = false;
    let swapped = false;
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });

    try {
      for (const entry of parsed.entries) {
        const dest = join(stageDir, entry.name);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, entry.data);
        const skillFile = parsed.skillDigest && entry.name.startsWith("skills/");
        const mode = !skillFile && (entry.executable || entry.name === manifest.runtime.sidecar?.command) ? 0o755 : 0o644;
        try { chmodSync(dest, mode); } catch { /* ignore */ }
      }
      if (parsed.publisherFingerprint) verifyPluginPublisher(collectPluginDirectoryEntries(stageDir), parsed.publisherFingerprint);
      // Finish writing the replacement before interrupting a working installed connector.
      const prevHost = this.hosts.get(manifest.slug);
      if (prevHost) {
        await prevHost.stop({ preserveDetachedSidecar: false });
        this.hosts.delete(manifest.slug);
      }
      const hotSwap = previous && previous.schemaVersion >= 2 && manifest.schemaVersion >= 2 &&
        (source.enable ?? existing?.enabled) === true &&
        previous.contributes.eventSources?.every(event => manifest.contributes.eventSources?.some(next =>
          next.id === event.id && next.resource === event.resource && next.delivery.includes("webhook"))) &&
        oldConnectors.every(c => nextConnectors.some(n => n.id === c.id));
      await this.unregisterPluginConnectors(manifest.slug, Boolean(hotSwap));
      detached = true;
      if (existsSync(pkgDir)) renameSync(pkgDir, backupDir);
      renameSync(stageDir, pkgDir);
      swapped = true;
      const now = Math.max(Date.now(), (existing?.updatedAt ?? legacyEntry?.updatedAt ?? 0) + 1);
      const enabled = source.enable ?? existing?.enabled ?? legacyEntry?.enabled ?? true;
      this.state.set(manifest.slug, {
        slug: manifest.slug,
        packageInstallId: randomUUID(),
        ...(parsed.panelDigests || parsed.skillDigest || parsed.uiDigest || parsed.publisherFingerprint || primaryConnector
          ? { installDigest: installedPackageDigest(parsed.entries) } : {}),
        ...(parsed.panelDigests ? { panelDigests: parsed.panelDigests } : {}),
        ...(parsed.skillDigest ? { skillDigest: parsed.skillDigest } : {}),
        ...(parsed.uiDigest ? { uiDigest: parsed.uiDigest } : {}),
        ...(primaryConnector ? { primaryConnector } : {}),
        enabled,
        installedAt: existing?.installedAt ?? legacyEntry?.installedAt ?? now,
        updatedAt: now,
        checksumVerified: parsed.checksumVerified,
        ...(parsed.publisherFingerprint ? { publisherFingerprint: parsed.publisherFingerprint } : {}),
        fileCount: parsed.entries.length,
        totalBytes: parsed.totalBytes,
      });
      if (legacyProviderSlug && legacyEntry) {
        this.state.delete(legacyProviderSlug);
        this.manifests.delete(legacyProviderSlug);
      }
      this.saveRegistryFile();

      this.manifests.set(manifest.slug, manifest);
      if (legacyProviderSlug && legacyEntry) {
        const legacyDataDir = this.dataDirFor(legacyProviderSlug);
        const newDataDir = this.dataDirFor(manifest.slug);
        if (existsSync(legacyDataDir) && !existsSync(newDataDir)) {
          try { renameSync(legacyDataDir, newDataDir); } catch { /* ignore */ }
        }
      }
      mkdirSync(this.dataDirFor(manifest.slug), { recursive: true, mode: 0o700 });
      if (enabled) {
        this.activatePluginExtension(manifest.slug, manifest, { restartEndpoints: true });
      } else {
        replacePluginExtension(manifest.slug);
      }
      if (manifest.contributes.islandWidgets?.length) {
        this.notifyIslandSnapshotChanged(manifest.slug, undefined, "plugin_installed");
      }

      const record = this.getPlugin(manifest.slug);
      if (!record) throw new Error(`插件「${manifest.slug}」导入后读取失败。`);
      const retiredManifest = previous ?? legacyManifest;
      if (retiredManifest && (retiredManifest.schemaVersion >= 2 || manifest.schemaVersion >= 2)) {
        await this.onCapabilityRetired?.(retiredManifest, false, false, true);
      }
      if (legacyProviderSlug && legacyEntry) {
        try { rmSync(this.packageDirFor(legacyProviderSlug), { recursive: true, force: true }); } catch { /* ignore */ }
      }
      try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* Keep backup on cleanup failure. */ }
      return record;
    } catch (err) {
      rmSync(stageDir, { recursive: true, force: true });
      if (detached) {
        await this.deactivatePluginExtension(manifest.slug, true);
        if (swapped) rmSync(pkgDir, { recursive: true, force: true });
        if (existsSync(backupDir)) renameSync(backupDir, pkgDir);
        if (existing) this.state.set(manifest.slug, existing);
        else this.state.delete(manifest.slug);
        if (previous) this.manifests.set(manifest.slug, previous);
        else this.manifests.delete(manifest.slug);
        if (legacyProviderSlug && legacyEntry) this.state.set(legacyProviderSlug, legacyEntry);
        if (legacyProviderSlug && legacyManifest) this.manifests.set(legacyProviderSlug, legacyManifest);
        if (existing?.enabled && previous) {
          this.activatePluginExtension(manifest.slug, previous, { restartEndpoints: true });
        }
        this.saveRegistryFile();
      }
      throw err;
    }
  }

  async togglePlugin(slug: string, enabled: boolean): Promise<KeylinePluginRecord> {
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry || !manifest) {
      throw new Error(`未找到已安装的插件：${slug}`);
    }
    this.legacyInstallKeys.delete(entry);
    entry.enabled = enabled;
    entry.updatedAt = Date.now();
    this.saveRegistryFile();
    if (!enabled && manifest.schemaVersion >= 2) await this.onCapabilityRetired?.(manifest, false);

    if (enabled) {
      this.activatePluginExtension(slug, manifest, { restartEndpoints: true });
    } else {
      await this.deactivatePluginExtension(slug);
      this.purgePluginIslandState(slug);
    }
    if (manifest.contributes.islandWidgets?.length) {
      this.notifyIslandSnapshotChanged(slug, undefined, enabled ? "plugin_enabled" : "plugin_disabled");
    }
    return this.getPlugin(slug)!;
  }

  private disposeSidecarInstallJob(slug: string): void {
    const job = this.sidecarInstallJobs.get(slug);
    if (!job) return;
    job.dispose();
    this.sidecarInstallJobs.delete(slug);
  }

  async uninstallPlugin(slug: string, options?: { purgeData?: boolean }): Promise<{ removed: boolean }> {
    const manifest = this.manifests.get(slug);
    if (manifest && manifest.schemaVersion >= 2) await this.onCapabilityRetired?.(manifest, true, options?.purgeData);
    this.disposeSidecarInstallJob(slug);
    await this.deactivatePluginExtension(slug);
    this.purgePluginIslandState(slug);
    const hadIsland = Boolean(this.manifests.get(slug)?.contributes.islandWidgets?.length);
    this.manifests.delete(slug);
    const existed = this.state.delete(slug);
    this.saveRegistryFile();
    rmSync(this.packageDirFor(slug), { recursive: true, force: true });
    if (options?.purgeData) {
      rmSync(this.dataDirFor(slug), { recursive: true, force: true });
    }
    if (hadIsland) {
      this.notifyIslandSnapshotChanged(slug, undefined, "plugin_uninstalled");
    }
    return { removed: existed };
  }

  private buildSidecarStatus(slug: string, manifest: KeylinePluginManifest): KeylinePluginSidecarStatus | undefined {
    const spec = manifest.runtime.sidecar;
    if (!spec) return undefined;
    const pkgDir = this.packageDirFor(slug);
    const dataDir = this.dataDirFor(slug);
    const probe = resolveSidecarExecutable(pkgDir, dataDir, spec.command, this.nodePath);
    const host = this.hosts.get(slug);
    const connectorSidecar = this.connectorAdapters.get(slug)?.[0]?.getSidecarStatus();
    const jobHandle = this.sidecarInstallJobs.get(slug);
    const source = connectorSidecar?.source ?? probe.source;
    const resolvedPath = connectorSidecar?.resolvedPath ?? probe.resolvedPath;
    const pid = connectorSidecar?.pid ?? host?.getSidecarPid();
    return {
      slug,
      configured: true,
      command: spec.command,
      detached: Boolean(spec.detached),
      installed: connectorSidecar ? connectorSidecar.installed : probe.found,
      running: Boolean(connectorSidecar?.running) || Boolean(pid) || (Boolean(spec.detached) && Boolean(host?.isRunning())),
      ...(source ? { source } : {}),
      ...(pid ? { pid } : {}),
      ...(resolvedPath ? { resolvedPath } : {}),
      ...(host?.resolveSidecarSocketPath() ? { socketPath: host.resolveSidecarSocketPath() } : {}),
      canAutoInstall: Boolean(spec.install && !(process.platform === "win32" && spec.install.manager === "homebrew")),
      ...(spec.install ? {
        installManager: spec.install.manager,
        installPackage: spec.install.packageName,
        ...(spec.install.description ? { installDescription: spec.install.description } : {}),
      } : {}),
      ...(connectorSidecar?.lastError || host?.getLastError()
        ? { lastError: connectorSidecar?.lastError ?? host?.getLastError() }
        : {}),
      ...(jobHandle ? { job: jobHandle.snapshot() } : {}),
    };
  }

  getPlugin(slug: string): KeylinePluginRecord | null {
    const entry = this.state.get(slug);
    const rawManifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry || !rawManifest) return null;
    const manifest = localizePluginManifest(rawManifest, this.currentLocale);
    const host = this.hosts.get(slug);
    const connectorPlatforms = this.connectorPlatformsForManifest(slug, manifest);
    const connectorEndpointCount = this.connectorManager && connectorPlatforms.length > 0
      ? connectorPlatforms.reduce((sum, p) => sum + this.connectorManager!.store.listEndpoints(p).length, 0)
      : undefined;
    const sidecar = manifest.runtime.sidecar ? this.buildSidecarStatus(slug, manifest) : undefined;
    return {
      slug,
      enabled: entry.enabled,
      ...(entry.packageInstallId ? { packageInstallId: entry.packageInstallId } : {}),
      installedAt: entry.installedAt,
      updatedAt: entry.updatedAt,
      packageDir: this.packageDirFor(slug),
      dataDir: this.dataDirFor(slug),
      checksumVerified: entry.checksumVerified,
      ...(entry.publisherFingerprint ? {publisherFingerprint:entry.publisherFingerprint} : {}),
      fileCount: entry.fileCount,
      totalBytes: entry.totalBytes,
      iconDataUrl: this.readInstalledIconDataUrl(slug, manifest),
      manifest,
      running: Boolean(host?.isRunning()) || Boolean(sidecar?.running),
      ...(host?.getLastError() ? { lastError: host.getLastError() } : {}),
      ...(sidecar ? { sidecar } : {}),
      ...(connectorPlatforms.length > 0 ? { connectorPlatforms } : {}),
      ...(connectorEndpointCount !== undefined ? { connectorEndpointCount } : {}),
    };
  }

  listPlugins(): KeylinePluginRecord[] {
    const out: KeylinePluginRecord[] = [];
    for (const slug of this.state.keys()) {
      const rec = this.getPlugin(slug);
      if (rec) out.push(rec);
    }
    return out.sort((a, b) => b.installedAt - a.installedAt);
  }

  cancelSidecarInstall(slug: string): PluginSidecarInstallJob | null {
    const job = this.sidecarInstallJobs.get(slug);
    if (!job) return null;
    return job.cancel("已取消安装。");
  }

  listSidecarInstallJobs(options?: { activeOnly?: boolean }): PluginSidecarInstallJob[] {
    const activeOnly = Boolean(options?.activeOnly);
    const items: PluginSidecarInstallJob[] = [];
    for (const handle of this.sidecarInstallJobs.values()) {
      if (activeOnly && handle.record.status !== "running") continue;
      items.push(handle.snapshot());
    }
    return items.sort((a, b) => {
      if (a.status === "running" && b.status !== "running") return -1;
      if (b.status === "running" && a.status !== "running") return 1;
      return b.startedAt - a.startedAt;
    });
  }

  async startSidecarInstall(slug: string): Promise<PluginSidecarInstallJob> {
    const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!manifest?.runtime.sidecar?.install) {
      throw new Error(`插件「${slug}」未声明可自动安装的 Sidecar。`);
    }
    const sidecarSpec = manifest.runtime.sidecar;
    const spec = sidecarSpec.install!;
    const existing = this.sidecarInstallJobs.get(slug);
    if (existing?.record.status === "running") return existing.snapshot();
    if (this.preparingSidecarInstalls.has(slug)) throw new Error("此 Sidecar 的安装任务正在准备，请稍后重试。");

    const toolsDir = sidecarManagedToolsDir(this.dataDirFor(slug));
    mkdirSync(toolsDir, { recursive: true, mode: 0o700 });
    this.preparingSidecarInstalls.add(slug);
    let plan: CliInstallPlan;
    try {
      plan = await resolveCliPackageInstallPlan({
        manager: spec.manager,
        packageName: spec.packageName,
        action: "install",
        npmMode: "isolated_prefix",
        managedPrefixDir: toolsDir,
        managedPrefixLabel: "<Keyline 插件隔离目录>",
        managedPackageJsonName: `keyline-plugin-sidecar-${slug}`,
      });
    } finally {
      this.preparingSidecarInstalls.delete(slug);
    }
    const iconDataUrl = this.readInstalledIconDataUrl(slug, manifest);
    const connectorPlatforms = this.connectorPlatformsForManifest(slug, manifest);
    const record: PluginSidecarInstallJob = {
      jobId: `plugin-sidecar:${randomUUID().slice(0, 12)}`,
      slug,
      ...(connectorPlatforms[0] ? { platform: connectorPlatforms[0] } : {}),
      pluginName: manifest.name,
      pluginShortName: manifest.shortName?.trim() || manifest.name,
      ...(iconDataUrl ? { iconDataUrl } : {}),
      command: sidecarSpec.command,
      manager: spec.manager,
      packageName: spec.packageName,
      ...(plan.installScope ? { installScope: plan.installScope } : {}),
      commandLine: plan.commandLine,
      status: "running",
      logs: [`$ ${plan.commandLine}`],
      startedAt: Date.now(),
    };
    const handle = spawnCliInstallJob<PluginSidecarInstallJob>({
      record,
      plan,
      timeoutMs: CLI_INSTALL_TIMEOUT_MS,
      maxLogLines: CLI_INSTALL_MAX_LOG_LINES,
      onVerifyAfterExit: async () => {
        clearLoginShellPathCache();
        const probe = resolveSidecarExecutable(
          this.packageDirFor(slug),
          this.dataDirFor(slug),
          sidecarSpec.command,
          this.nodePath,
        );
        if (!probe.found) {
          return {
            ok: false,
            error: `安装包已下载，但未检测到可执行命令「${sidecarSpec.command}」，请检查上方安装日志。`,
          };
        }
        const detectedVersion = await runVersionProbe(probe.command, [...probe.argsPrefix, "--version"]).catch(() => undefined);
        this.onLog?.(slug, "info", `Sidecar CLI installed: ${sidecarSpec.command} -> ${probe.resolvedPath ?? ""}`);
        return {
          ok: true,
          installedPath: probe.resolvedPath,
          ...(detectedVersion ? { detectedVersion } : {}),
          finalLogLine: `✓ 已安装 ${sidecarSpec.command}（${probe.resolvedPath ?? sidecarSpec.command}）`,
        };
      },
    });
    this.sidecarInstallJobs.set(slug, handle);
    return handle.snapshot();
  }

  async getSidecarStatus(slug: string): Promise<KeylinePluginSidecarStatus> {
    const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!manifest) throw new Error(`未找到已安装的插件：${slug}`);
    const base = this.buildSidecarStatus(slug, manifest) ?? {
      slug,
      configured: false,
      installed: false,
      running: false,
      canAutoInstall: false,
    };
    const host = this.hosts.get(slug);
    if (host && base.configured) {
      base.running = await host.isSidecarAlive();
    }
    return base;
  }

  private getEnabledHost(slug: string): PluginProcessHost {
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry || !manifest) throw new Error(`未找到已安装的插件：${slug}`);
    if (!entry.enabled) throw new Error(`插件「${manifest.name}」当前未启用。`);
    let host = this.hosts.get(slug);
    if (!host) {
      host = this.createHostForPlugin(slug, manifest);
    }
    return host;
  }

  async invokePluginRpc<T = unknown>(
    slug: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const host = this.getEnabledHost(slug);
    const projectId = typeof params.projectId === "string" && params.projectId.trim() ? params.projectId.trim() : "";
    const enrichedParams = projectId && params.projectConfig === undefined
      ? { ...params, projectConfig: this.getProjectPluginSettings(projectId, slug) }
      : params;
    return host.request<T>(method, enrichedParams, timeoutMs);
  }

  // ── Per-project plugin settings & execution backend bindings ──

  getProjectPluginSettings(projectId: string, pluginSlug?: string): Record<string, Record<string, unknown>> {
    if (!projectId) return {};
    const projectMap = this.bindings.projectPluginSettings[projectId] ?? {};
    if (pluginSlug) {
      return projectMap[pluginSlug] ?? {};
    }
    return projectMap as unknown as Record<string, Record<string, unknown>>;
  }

  setProjectPluginSettings(
    projectId: string,
    pluginSlug: string,
    sectionId: string,
    values: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!projectId) throw new Error("缺少 projectId。");
    if (!this.bindings.projectPluginSettings[projectId]) {
      this.bindings.projectPluginSettings[projectId] = {};
    }
    if (!this.bindings.projectPluginSettings[projectId]![pluginSlug]) {
      this.bindings.projectPluginSettings[projectId]![pluginSlug] = {};
    }
    this.bindings.projectPluginSettings[projectId]![pluginSlug]![sectionId] = { ...values };
    this.saveBindingsFile();
    return this.bindings.projectPluginSettings[projectId]![pluginSlug]![sectionId]!;
  }

  listProjectSettingsSections(projectId?: string): ResolvedProjectSettingsSection[] {
    const sections: ResolvedProjectSettingsSection[] = [];
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const rawManifest = this.manifests.get(slug);
      if (!rawManifest?.contributes.projectSettings?.length) continue;
      const manifest = localizePluginManifest(rawManifest, this.currentLocale);
      for (const sec of manifest.contributes.projectSettings ?? []) {
        const stored = projectId
          ? (this.bindings.projectPluginSettings[projectId]?.[slug]?.[sec.id] ?? {})
          : {};
        const merged: Record<string, unknown> = {};
        for (const f of sec.fields) {
          if (f.defaultValue !== undefined) merged[f.key] = f.defaultValue;
        }
        Object.assign(merged, stored);
        sections.push({
          pluginSlug: slug,
          pluginName: manifest.name,
          sectionId: sec.id,
          title: sec.title,
          description: sec.description,
          fields: sec.fields,
          values: merged,
        });
      }
    }
    return sections;
  }

  getExecutionBackendBinding(query: { projectId?: string; agentId?: string }): {
    backendId: string;
    backendConfig: Record<string, unknown>;
    source: "project" | "partner" | "default";
  } {
    if (query.projectId) {
      const proj = this.bindings.projectExecutionBackends[query.projectId];
      if (proj && proj.backendId && proj.backendId !== LOCAL_EXECUTION_BACKEND_ID) {
        return { backendId: proj.backendId, backendConfig: proj.backendConfig ?? {}, source: "project" };
      }
    }
    if (query.agentId) {
      const partner = this.bindings.partnerExecutionBackends[query.agentId];
      if (partner && partner.backendId && partner.backendId !== LOCAL_EXECUTION_BACKEND_ID) {
        return { backendId: partner.backendId, backendConfig: partner.backendConfig ?? {}, source: "partner" };
      }
    }
    return { backendId: LOCAL_EXECUTION_BACKEND_ID, backendConfig: {}, source: "default" };
  }

  setProjectExecutionBackend(projectId: string, backendId: string, backendConfig: Record<string, unknown> = {}): ProjectExecutionBinding {
    const next: ProjectExecutionBinding = {
      projectId,
      backendId: backendId.trim() || LOCAL_EXECUTION_BACKEND_ID,
      backendConfig,
      updatedAt: Date.now(),
    };
    if (next.backendId === LOCAL_EXECUTION_BACKEND_ID) {
      delete this.bindings.projectExecutionBackends[projectId];
    } else {
      this.bindings.projectExecutionBackends[projectId] = next;
    }
    this.saveBindingsFile();
    return next;
  }

  setPartnerExecutionBackend(agentId: string, backendId: string, backendConfig: Record<string, unknown> = {}): PartnerExecutionBinding {
    const next: PartnerExecutionBinding = {
      agentId,
      backendId: backendId.trim() || LOCAL_EXECUTION_BACKEND_ID,
      backendConfig,
      updatedAt: Date.now(),
    };
    if (next.backendId === LOCAL_EXECUTION_BACKEND_ID) {
      delete this.bindings.partnerExecutionBackends[agentId];
    } else {
      this.bindings.partnerExecutionBackends[agentId] = next;
    }
    this.saveBindingsFile();
    return next;
  }

  // ── Workspace Lifecycle & Diff SPI Hooks ──

  invalidateWorkspaceContextCache(): void {
    this.workspaceContextCache.clear();
  }

  private sanitizeContextVars(raw: unknown): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    if (!isPlainObject(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        out[k] = typeof v === "string" ? v.slice(0, 128) : v;
      }
    }
    return out;
  }

  private listPluginsWithHookEvent(event: PluginWorkspaceHookEvent): Array<{ slug: string; priority: number }> {
    const hookPlugins: Array<{ slug: string; priority: number }> = [];
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const manifest = this.manifests.get(slug);
      const hooks = manifest?.contributes.workspaceHooks;
      if (!hooks?.length) continue;
      const matched = hooks.filter((h) => h.events.includes(event));
      if (matched.length === 0) continue;
      const priority = Math.max(...matched.map((h) => h.priority ?? 0));
      hookPlugins.push({ slug, priority });
    }
    hookPlugins.sort((a, b) => b.priority - a.priority);
    return hookPlugins;
  }

  private listPluginsWithWorkspaceDiff(): Array<{ slug: string; priority: number }> {
    const providers: Array<{ slug: string; priority: number }> = [];
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const manifest = this.manifests.get(slug);
      const diffs = manifest?.contributes.workspaceDiff;
      if (!diffs?.length) continue;
      const priority = Math.max(...diffs.map((d) => d.priority ?? 0));
      providers.push({ slug, priority });
    }
    providers.sort((a, b) => b.priority - a.priority);
    return providers;
  }

  hasWorkspaceDiffProviders(): boolean {
    return this.listPluginsWithWorkspaceDiff().length > 0;
  }

  async runWorkspaceResolveHooks(input: WorkspaceHookResolveInput): Promise<AggregatedWorkspaceResolveResult> {
    const aggregated: AggregatedWorkspaceResolveResult = {
      handled: false,
      contextVars: {},
      statusBadges: [],
      warnings: [],
    };
    const hookPlugins = this.listPluginsWithHookEvent("onResolve");
    for (const item of hookPlugins) {
      try {
        const host = this.getEnabledHost(item.slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, item.slug)
          : {};
        const res = await host.request<WorkspaceHookResolveResult>(
          "workspace.onResolve",
          { ...input, projectConfig },
          4_000,
        );
        if (!res || typeof res !== "object") continue;
        Object.assign(aggregated.contextVars, this.sanitizeContextVars(res.contextVars));
        if (Array.isArray(res.statusBadges)) {
          for (const badge of res.statusBadges) {
            if (badge && typeof badge.label === "string" && badge.label.trim()) {
              aggregated.statusBadges.push({ ...badge, pluginSlug: item.slug });
            }
          }
        }
        if (Array.isArray(res.warnings)) {
          for (const w of res.warnings) {
            if (typeof w === "string" && w.trim()) aggregated.warnings.push(w.trim());
          }
        }
        if (res.skipSnapshot === true) {
          aggregated.skipSnapshot = true;
        }
        if (res.handled && !aggregated.handled) {
          const candidateCwd = typeof res.cwd === "string" && res.cwd.trim() ? resolve(res.cwd.trim()) : undefined;
          if (!candidateCwd || (existsSync(candidateCwd) && lstatSync(candidateCwd).isDirectory())) {
            aggregated.handled = true;
            aggregated.pluginSlug = item.slug;
            if (candidateCwd) aggregated.cwd = candidateCwd;
            if (typeof res.baseCwd === "string" && res.baseCwd.trim() && existsSync(res.baseCwd.trim())) {
              aggregated.baseCwd = resolve(res.baseCwd.trim());
            }
            if (typeof res.usedWorktree === "boolean") aggregated.usedWorktree = res.usedWorktree;
            if (typeof res.persistent === "boolean") aggregated.persistent = res.persistent;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(item.slug, "warn", `workspace.onResolve failed: ${msg}`);
      }
    }
    return aggregated;
  }

  async runWorkspaceContextHooks(
    input: WorkspaceHookContextInput,
    opts?: { bypassCache?: boolean },
  ): Promise<AggregatedWorkspaceContextResult> {
    const hookPlugins = this.listPluginsWithHookEvent("onContext");
    if (hookPlugins.length === 0) {
      return { contextVars: {}, statusBadges: [] };
    }
    const cacheKey = `${this.currentLocale}|${input.projectId ?? ""}|${input.rootTaskId ?? input.taskId ?? ""}|${input.baseCwd ?? ""}|${input.cwd ?? ""}|${input.activity?.signature ?? ""}`;
    const cached = this.workspaceContextCache.get(cacheKey);
    if (!opts?.bypassCache && cached && Date.now() - cached.at < 10_000) {
      return {
        ...(cached.value.usedWorktree !== undefined ? { usedWorktree: cached.value.usedWorktree } : {}),
        contextVars: { ...cached.value.contextVars },
        statusBadges: [...cached.value.statusBadges],
      };
    }

    const aggregated: AggregatedWorkspaceContextResult = {
      contextVars: {},
      statusBadges: [],
    };
    for (const item of hookPlugins) {
      try {
        const host = this.getEnabledHost(item.slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, item.slug)
          : {};
        const res = await host.request<WorkspaceHookContextResult>(
          "workspace.onContext",
          { ...input, projectConfig },
          1_500,
        );
        if (!res || typeof res !== "object") continue;
        if (typeof res.usedWorktree === "boolean" && aggregated.usedWorktree === undefined) {
          aggregated.usedWorktree = res.usedWorktree;
        }
        Object.assign(aggregated.contextVars, this.sanitizeContextVars(res.contextVars));
        if (Array.isArray(res.statusBadges)) {
          for (const badge of res.statusBadges) {
            if (badge && typeof badge.label === "string" && badge.label.trim()) {
              aggregated.statusBadges.push({ ...badge, pluginSlug: item.slug });
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(item.slug, "warn", `workspace.onContext failed: ${msg}`);
      }
    }
    if (this.workspaceContextCache.size > 128) {
      this.workspaceContextCache.clear();
    }
    this.workspaceContextCache.set(cacheKey, { at: Date.now(), value: aggregated });
    return {
      ...(aggregated.usedWorktree !== undefined ? { usedWorktree: aggregated.usedWorktree } : {}),
      contextVars: { ...aggregated.contextVars },
      statusBadges: [...aggregated.statusBadges],
    };
  }

  async runWorkspaceDiffProvider(input: WorkspaceDiffProviderInput): Promise<WorkspaceDiffSummary | null> {
    for (const item of this.listPluginsWithWorkspaceDiff()) {
      try {
        const host = this.getEnabledHost(item.slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, item.slug)
          : {};
        const res = await host.request<WorkspaceDiffProviderResponse>(
          "workspace.diff",
          { ...input, projectConfig },
          15_000,
        );
        if (res?.handled && res.summary && Array.isArray(res.summary.files)) {
          return res.summary;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(item.slug, "warn", `workspace.diff failed: ${msg}`);
      }
    }
    return null;
  }

  async runWorkspaceDiffHasChangesProvider(input: WorkspaceDiffProviderInput): Promise<boolean | null> {
    for (const item of this.listPluginsWithWorkspaceDiff()) {
      try {
        const host = this.getEnabledHost(item.slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, item.slug)
          : {};
        const res = await host.request<WorkspaceDiffProviderResponse>(
          "workspace.diffHasChanges",
          { ...input, projectConfig },
          6_000,
        );
        if (res?.handled && typeof res.hasChanges === "boolean") {
          return res.hasChanges;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(item.slug, "warn", `workspace.diffHasChanges failed: ${msg}`);
      }
    }
    return null;
  }

  async runWorkspaceDiffApplyProvider(input: WorkspaceDiffApplyProviderInput): Promise<ApplyWorkspaceChangesResult | null> {
    for (const item of this.listPluginsWithWorkspaceDiff()) {
      try {
        const host = this.getEnabledHost(item.slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, item.slug)
          : {};
        const res = await host.request<WorkspaceDiffProviderResponse>(
          "workspace.diffApply",
          { ...input, projectConfig },
          30_000,
        );
        if (res?.handled && res.result && "appliedFiles" in res.result) {
          return res.result;
        }
      } catch (err) {
        // Explicit apply errors (like branch conflict) should propagate clearly to the user
        throw err;
      }
    }
    return null;
  }

  async runWorkspaceDiffDiscardProvider(input: WorkspaceDiffProviderInput): Promise<{ discarded: boolean; removedWorktree: boolean } | null> {
    for (const item of this.listPluginsWithWorkspaceDiff()) {
      try {
        const host = this.getEnabledHost(item.slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, item.slug)
          : {};
        const res = await host.request<WorkspaceDiffProviderResponse>(
          "workspace.diffDiscard",
          { ...input, projectConfig },
          20_000,
        );
        if (res?.handled && res.result && "discarded" in res.result) {
          return res.result;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(item.slug, "warn", `workspace.diffDiscard failed: ${msg}`);
      }
    }
    return null;
  }

  async runWorkspacePrepareHooks(input: WorkspaceHookPrepareInput): Promise<AggregatedWorkspacePrepareResult> {
    const aggregated: AggregatedWorkspacePrepareResult = {
      env: {},
      extraWritableDirs: [],
      promptNotes: [],
      metadata: {},
      statusBadges: [],
      warnings: [],
    };

    const hookPlugins = this.listPluginsWithHookEvent("onPrepare");

    for (const item of hookPlugins) {
      try {
        const host = this.getEnabledHost(item.slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, item.slug)
          : {};
        const res = await host.request<WorkspaceHookPrepareResult>(
          "workspace.onPrepare",
          {
            ...input,
            projectConfig,
            accumulatedEnv: { ...aggregated.env },
          },
          90_000,
        );
        if (!res || typeof res !== "object") continue;
        if (res.env && isPlainObject(res.env)) {
          for (const [k, v] of Object.entries(res.env)) {
            if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === "string") {
              aggregated.env[k] = v;
            }
          }
        }
        if (Array.isArray(res.extraWritableDirs)) {
          for (const dir of res.extraWritableDirs) {
            if (typeof dir === "string" && dir.trim() && !aggregated.extraWritableDirs.includes(dir)) {
              aggregated.extraWritableDirs.push(dir);
            }
          }
        }
        if (Array.isArray(res.promptNotes)) {
          for (const note of res.promptNotes) {
            if (typeof note === "string" && note.trim()) aggregated.promptNotes.push(note.trim());
          }
        }
        if (res.metadata && isPlainObject(res.metadata)) {
          aggregated.metadata[item.slug] = res.metadata;
        }
        if (Array.isArray(res.statusBadges)) {
          for (const badge of res.statusBadges) {
            if (badge && typeof badge.label === "string" && badge.label.trim()) {
              aggregated.statusBadges.push({
                ...badge,
                pluginSlug: item.slug,
              });
            }
          }
        }
        if (Array.isArray(res.warnings)) {
          for (const w of res.warnings) {
            if (typeof w === "string" && w.trim()) aggregated.warnings.push(w.trim());
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        aggregated.warnings.push(`插件 ${item.slug} 工作区准备钩子执行失败：${msg}`);
        this.onLog?.(item.slug, "warn", `workspace.onPrepare failed: ${msg}`);
      }
    }

    return aggregated;
  }

  async runWorkspaceTeardownHooks(input: WorkspaceHookTeardownInput): Promise<void> {
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const manifest = this.manifests.get(slug);
      const hooks = manifest?.contributes.workspaceHooks;
      if (!hooks?.some((h) => h.events.includes("onTeardown"))) continue;
      try {
        const host = this.getEnabledHost(slug);
        const projectConfig = input.projectId
          ? this.getProjectPluginSettings(input.projectId, slug)
          : {};
        await host.request(
          "workspace.onTeardown",
          {
            ...input,
            projectConfig,
            pluginMetadata: input.metadata?.[slug] ?? null,
          },
          20_000,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog?.(slug, "warn", `workspace.onTeardown failed: ${msg}`);
      }
    }
  }

  // ── UI Contributions & Sandboxed WebView Panels (Stage 2) ──

  resolveWorkspaceContributions(snapshot: WorkspaceContextSnapshot): WorkspacePluginContributionsResponse {
    const panels: ResolvedWorkspacePanelContribution[] = [];
    const actions: Record<PluginContextActionSlot, ResolvedContextActionContribution[]> = {
      "async_command.actions": [],
      "workspace_diff.actions": [],
      "run_step.actions": [],
      "desk.header": [],
    };
    const badges: WorkspaceStatusBadge[] = [...snapshot.statusBadges];

    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const rawManifest = this.manifests.get(slug);
      if (!rawManifest) continue;
      const manifest = localizePluginManifest(rawManifest, this.currentLocale);

      for (const panel of manifest.contributes.workspacePanels ?? []) {
        if (!evaluateWhenClause(panel.when, snapshot)) continue;
        panels.push({
          pluginSlug: slug,
          pluginName: manifest.name,
          panelId: panel.id,
          title: panel.title,
          icon: panel.icon,
          slot: panel.slot,
          ui: panel.ui,
          entry: panel.entry,
          shortcut: panel.shortcut,
          defaultHeight: panel.defaultHeight,
          priority: panel.priority ?? 0,
        });
      }

      for (const act of manifest.contributes.contextActions ?? []) {
        if (!evaluateWhenClause(act.when, snapshot)) continue;
        actions[act.slot].push({
          pluginSlug: slug,
          pluginName: manifest.name,
          actionId: act.id,
          label: act.label,
          icon: act.icon,
          slot: act.slot,
          targetPanelId: act.targetPanelId,
          rpcMethod: act.rpcMethod ?? "action.invoke",
          tone: act.tone ?? "default",
        });
      }

      for (const badge of manifest.contributes.statusBadges ?? []) {
        if (!badge.targetPanelId) continue;
        if (!evaluateWhenClause(badge.when, snapshot)) continue;
        const alreadyDynamic = badges.some(
          (existing) => existing.pluginSlug === slug && (
            existing.id === badge.id
            || existing.id.startsWith(`${badge.id}:`)
            || (existing.action?.kind === "open_panel"
              && existing.action.pluginSlug === slug
              && existing.action.panelId === badge.targetPanelId)
          ),
        );
        if (alreadyDynamic) continue;
        const rawLabel = badge.label || manifest.shortName || manifest.name;
        const pluginCtx = snapshot.pluginContext ?? {};
        const label = rawLabel
          .replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_match, key: string) => {
            const val = pluginCtx[key];
            return val !== undefined && val !== null ? String(val) : "";
          })
          .replace(/\s+·\s*$/, "")
          .trim();
        if (!label) continue;
        badges.push({
          id: badge.id,
          pluginSlug: slug,
          label,
          tone: badge.tone ?? (snapshot.usedWorktree ? "accent" : "neutral"),
          action: {
            kind: "open_panel",
            pluginSlug: slug,
            panelId: badge.targetPanelId,
          },
        });
      }
    }

    panels.sort((a, b) => b.priority - a.priority || a.title.localeCompare(b.title));
    return {
      context: snapshot,
      panels,
      actions,
      badges,
    };
  }

  /**
   * Builds a self-contained HTML document for a plugin's WebView panel by inlining local
   * relative `<link rel="stylesheet">` and `<script src="...">` assets from inside the plugin
   * package and injecting the `window.keylinePlugin` postMessage bridge. Works identically
   * in Tauri Desktop (`SandboxedHtmlFrame`) and remote Web/PWA (`iframe`).
   */
  buildPluginPanelHtml(slug: string, panelId: string): { html: string; title: string; slot: PluginWorkspacePanelSlot } {
    const entry = this.state.get(slug);
    const rawManifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry?.enabled || !rawManifest) {
      throw new Error(`插件「${slug}」未安装或未启用。`);
    }
    const manifest = localizePluginManifest(rawManifest, this.currentLocale);
    const panel = manifest.contributes.workspacePanels?.find((p) => p.id === panelId);
    if (!panel || panel.ui !== "webview" || !panel.entry) {
      throw new Error(`插件「${slug}」不存在 WebView 面板：${panelId}`);
    }

    const pkgRoot = realpathSync(this.packageDirFor(slug));
    const entryFull = realpathSync(join(pkgRoot, panel.entry));
    if (!isPackageFile(pkgRoot, entryFull)) {
      throw new Error("WebView 入口路径越界。");
    }
    const entryDir = dirname(entryFull);
    let html = readFileSync(entryFull, "utf8");

    const readSafeLocalAsset = (href: string): string | null => {
      if (!href || /^https?:|^data:|^\/\//i.test(href)) return null;
      const clean = href.split(/[?#]/)[0]!.trim();
      const target = resolve(entryDir, clean);
      if (!existsSync(target)) return null;
      const real = realpathSync(target);
      if (!isPackageFile(pkgRoot, real)) return null;
      return readFileSync(real, "utf8");
    };

    html = html.replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi, (match, href: string) => {
      const css = readSafeLocalAsset(href);
      return css !== null ? `<style>\n${css.replace(/<\/style/gi, "<\\/style")}\n</style>` : match;
    });
    html = html.replace(/<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (match, src: string) => {
      const js = readSafeLocalAsset(src);
      return js !== null ? `<script>\n${js.replace(/<\/script/gi, "<\\/script")}\n</script>` : match;
    });

    const bridgeTag = buildWebviewBridgeScript(slug, panelId);
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${bridgeTag}`);
    } else {
      html = `${bridgeTag}\n${html}`;
    }

    return {
      html,
      title: panel.title,
      slot: panel.slot,
    };
  }

  // ── Dynamic Island Plugin SPI ──

  private notifyIslandSnapshotChanged(
    sourceSlug: string,
    widgetId: string | undefined,
    kind: string,
  ): void {
    this.emitPluginEvent({
      pluginSlug: "__host__",
      event: "island.snapshot_changed",
      payload: {
        sourceSlug,
        ...(widgetId ? { widgetId } : {}),
        kind,
      },
      timestamp: Date.now(),
    });
  }

  private purgePluginIslandState(slug: string): void {
    const prefix = `${slug}:`;
    for (const key of this.islandStates.keys()) {
      if (key.startsWith(prefix)) {
        this.islandStates.delete(key);
      }
    }
    this.islandAlerts = this.islandAlerts.filter((item) => item.pluginSlug !== slug);
  }

  private pruneExpiredIslandEntries(now = Date.now()): void {
    for (const [key, state] of this.islandStates.entries()) {
      if (state.expiresAt !== undefined && state.expiresAt <= now) {
        this.islandStates.delete(key);
      }
    }
    this.islandAlerts = this.islandAlerts.filter((alert) => {
      const ttl = alert.durationMs ?? 12_000;
      // Keep alert in store slightly longer than auto-dismiss so freshly opened windows can reconcile
      return alert.createdAt + Math.max(ttl, 60_000) > now;
    });
  }

  private handlePluginIslandEvent(slug: string, eventName: string, payload: unknown): void {
    if (!isPlainObject(payload)) return;
    if (eventName === "island.state") {
      this.ingestIslandState(slug, payload);
      return;
    }
    if (eventName === "island.alert") {
      this.ingestIslandAlert(slug, payload);
      return;
    }
    if (eventName === "island.clearAlert") {
      const id = typeof payload.id === "string" ? payload.id.trim() : undefined;
      this.clearIslandAlert(slug, id || undefined);
    }
  }

  ingestIslandState(slug: string, raw: Record<string, unknown>): boolean {
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry?.enabled || !manifest?.contributes.islandWidgets?.length) return false;
    const rawWidgetId = typeof raw.widgetId === "string" ? raw.widgetId.trim() : "";
    const widget = rawWidgetId
      ? manifest.contributes.islandWidgets.find((w) => w.id === rawWidgetId)
      : (manifest.contributes.islandWidgets.length === 1 ? manifest.contributes.islandWidgets[0] : undefined);
    if (!widget) return false;

    const now = Date.now();
    const compact = widget.compact ? sanitizeIslandCompactState(raw.compact) : undefined;
    const expanded = widget.expanded ? sanitizeIslandExpandedState(raw.expanded, widget.expanded.ui) : undefined;
    const active = typeof raw.active === "boolean" ? raw.active : Boolean(compact || expanded);
    const ttlMs = typeof raw.ttlMs === "number" && Number.isFinite(raw.ttlMs)
      ? Math.max(3_000, Math.min(24 * 60 * 60 * 1_000, Math.round(raw.ttlMs)))
      : undefined;
    const priority = typeof raw.priority === "number" && Number.isFinite(raw.priority)
      ? Math.max(-100, Math.min(1000, Math.round(raw.priority)))
      : widget.priority;

    const nextState: IslandWidgetRuntimeState = {
      pluginSlug: slug,
      widgetId: widget.id,
      active,
      updatedAt: now,
      ...(ttlMs !== undefined ? { expiresAt: now + ttlMs } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(compact ? { compact } : {}),
      ...(expanded ? { expanded } : {}),
    };
    this.islandStates.set(`${slug}:${widget.id}`, nextState);
    this.notifyIslandSnapshotChanged(slug, widget.id, "state");
    return true;
  }

  ingestIslandAlert(slug: string, raw: Record<string, unknown>): IslandPluginAlert | null {
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry?.enabled || !manifest?.contributes.islandWidgets?.length) return null;
    const rawWidgetId = typeof raw.widgetId === "string" ? raw.widgetId.trim() : "";
    const widget = rawWidgetId
      ? manifest.contributes.islandWidgets.find((w) => w.id === rawWidgetId && w.supportsAlerts)
      : manifest.contributes.islandWidgets.find((w) => w.supportsAlerts);
    if (!widget) return null;

    const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 80) : "";
    if (!title) return null;
    const id = typeof raw.id === "string" && raw.id.trim()
      ? `${slug}:${raw.id.trim().slice(0, 64)}`
      : `${slug}:${widget.id}:${Date.now()}`;
    const subtitle = typeof raw.subtitle === "string" && raw.subtitle.trim() ? raw.subtitle.trim().slice(0, 80) : undefined;
    const body = typeof raw.body === "string" && raw.body.trim() ? raw.body.trim().slice(0, 180) : undefined;
    const icon = typeof raw.icon === "string" && raw.icon.trim() ? raw.icon.trim().slice(0, 32) : widget.icon;
    const tone = normalizeIslandTone(raw.tone, "accent");
    const priority = typeof raw.priority === "number" && Number.isFinite(raw.priority)
      ? Math.max(0, Math.min(1000, Math.round(raw.priority)))
      : (widget.priority ?? 50);
    const durationMs = typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
      ? Math.max(2_000, Math.min(60_000, Math.round(raw.durationMs)))
      : 8_000;
    const actions = sanitizeIslandActionButtons(raw.actions, 3);

    const alert: IslandPluginAlert = {
      id,
      pluginSlug: slug,
      widgetId: widget.id,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(body ? { body } : {}),
      ...(icon ? { icon } : {}),
      tone,
      priority,
      durationMs,
      ...(actions ? { actions } : {}),
      createdAt: Date.now(),
    };
    this.islandAlerts = [
      alert,
      ...this.islandAlerts.filter((item) => item.id !== alert.id),
    ].slice(0, MAX_ISLAND_ALERTS);
    this.notifyIslandSnapshotChanged(slug, widget.id, "alert");
    return alert;
  }

  clearIslandAlert(slug: string, alertId?: string): boolean {
    const before = this.islandAlerts.length;
    if (alertId) {
      const qualified = alertId.startsWith(`${slug}:`) ? alertId : `${slug}:${alertId}`;
      this.islandAlerts = this.islandAlerts.filter(
        (item) => !(item.pluginSlug === slug && (item.id === alertId || item.id === qualified)),
      );
    } else {
      this.islandAlerts = this.islandAlerts.filter((item) => item.pluginSlug !== slug);
    }
    const changed = this.islandAlerts.length !== before;
    if (changed) {
      this.notifyIslandSnapshotChanged(slug, undefined, "clearAlert");
    }
    return changed;
  }

  listIslandWidgetsSnapshot(): PluginIslandSnapshotResponse {
    const now = Date.now();
    this.pruneExpiredIslandEntries(now);
    const widgets: ResolvedIslandWidgetDescriptor[] = [];

    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const rawManifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
      if (!rawManifest?.contributes.islandWidgets?.length) continue;
      if (rawManifest.os && !rawManifest.os.includes(currentOsTag())) continue;
      const manifest = localizePluginManifest(rawManifest, this.currentLocale);
      const iconDataUrl = this.readInstalledIconDataUrl(slug, manifest);
      const running = Boolean(this.hosts.get(slug)?.isRunning());

      for (const spec of manifest.contributes.islandWidgets ?? []) {
        const key = `plugin:${slug}:${spec.id}`;
        const state = this.islandStates.get(`${slug}:${spec.id}`);
        widgets.push({
          key,
          pluginSlug: slug,
          pluginName: manifest.shortName?.trim() || manifest.name,
          ...(iconDataUrl ? { pluginIconDataUrl: iconDataUrl } : {}),
          widgetId: spec.id,
          title: spec.title,
          ...(spec.description ? { description: spec.description } : {}),
          ...(spec.icon ? { icon: spec.icon } : {}),
          ...(spec.compact ? {
            compact: {
              preferredSide: spec.compact.preferredSide ?? "right",
              kind: spec.compact.kind,
            },
          } : {}),
          ...(spec.expanded ? {
            expanded: {
              ui: spec.expanded.ui,
              ...(spec.expanded.entry ? { entry: spec.expanded.entry } : {}),
              defaultSpan: spec.expanded.defaultSpan ?? "half",
              supportedSpans: [...(spec.expanded.supportedSpans ?? [spec.expanded.defaultSpan ?? "half"])],
              height: spec.expanded.height ?? "sm",
            },
          } : {}),
          supportsAlerts: Boolean(spec.supportsAlerts),
          when: spec.when ?? "always",
          priority: spec.priority ?? 0,
          running,
          ...(state ? { state } : {}),
        });
      }
    }

    widgets.sort((a, b) => b.priority - a.priority || a.key.localeCompare(b.key));
    return {
      widgets,
      alerts: [...this.islandAlerts].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || b.createdAt - a.createdAt),
      updatedAt: now,
    };
  }

  async refreshIslandWidgets(target?: { pluginSlug?: string; widgetId?: string }): Promise<PluginIslandSnapshotResponse> {
    const targets: Array<{ slug: string; widgetIds: string[] }> = [];
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      if (target?.pluginSlug && slug !== target.pluginSlug) continue;
      const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
      if (!manifest?.contributes.islandWidgets?.length) continue;
      if (manifest.os && !manifest.os.includes(currentOsTag())) continue;
      const widgetIds = manifest.contributes.islandWidgets
        .map((w) => w.id)
        .filter((id) => !target?.widgetId || id === target.widgetId);
      if (widgetIds.length > 0) {
        targets.push({ slug, widgetIds });
      }
    }

    await Promise.allSettled(
      targets.map(async ({ slug, widgetIds }) => {
        try {
          const res = await this.invokePluginRpc(slug, "island.refresh", { widgetIds, locale: this.currentLocale }, 5_000);
          if (!isPlainObject(res)) return;
          if (Array.isArray(res.states)) {
            for (const item of res.states) {
              if (isPlainObject(item)) this.ingestIslandState(slug, item);
            }
          } else if (isPlainObject(res.state)) {
            this.ingestIslandState(slug, res.state);
          } else if (typeof res.widgetId === "string" || res.compact !== undefined || res.expanded !== undefined) {
            this.ingestIslandState(slug, res);
          }
          if (Array.isArray(res.alerts)) {
            for (const alert of res.alerts) {
              if (isPlainObject(alert)) this.ingestIslandAlert(slug, alert);
            }
          }
        } catch (err) {
          this.onLog?.(slug, "debug", `island.refresh 跳过或失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    return this.listIslandWidgetsSnapshot();
  }

  async invokeIslandWidgetAction(
    slug: string,
    widgetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<{ result: unknown; snapshot: PluginIslandSnapshotResponse }> {
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry?.enabled || !manifest) {
      throw new Error(`插件「${slug}」未安装或未启用。`);
    }
    const widget = manifest.contributes.islandWidgets?.find((w) => w.id === widgetId);
    if (!widget) {
      throw new Error(`插件「${slug}」未注册灵动岛组件：${widgetId}`);
    }
    const rpcMethod = method.trim() || "island.action";
    const result = await this.invokePluginRpc(slug, rpcMethod, { widgetId, ...params }, 12_000);
    if (isPlainObject(result)) {
      if (isPlainObject(result.state)) {
        this.ingestIslandState(slug, { widgetId, ...result.state });
      }
      if (isPlainObject(result.alert)) {
        this.ingestIslandAlert(slug, { widgetId, ...result.alert });
      }
    }
    return {
      result,
      snapshot: this.listIslandWidgetsSnapshot(),
    };
  }

  buildPluginIslandWidgetHtml(
    slug: string,
    widgetId: string,
  ): { html: string; title: string; height: IslandWidgetHeight } {
    const entry = this.state.get(slug);
    const rawManifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
    if (!entry?.enabled || !rawManifest) {
      throw new Error(`插件「${slug}」未安装或未启用。`);
    }
    const manifest = localizePluginManifest(rawManifest, this.currentLocale);
    const widget = manifest.contributes.islandWidgets?.find((w) => w.id === widgetId);
    if (!widget || widget.expanded?.ui !== "webview" || !widget.expanded.entry) {
      throw new Error(`插件「${slug}」不存在 WebView 类型灵动岛组件：${widgetId}`);
    }

    const pkgRoot = realpathSync(this.packageDirFor(slug));
    const entryFull = realpathSync(join(pkgRoot, widget.expanded.entry));
    if (!isPackageFile(pkgRoot, entryFull)) {
      throw new Error("灵动岛 WebView 入口路径越界。");
    }
    const entryDir = dirname(entryFull);
    let html = readFileSync(entryFull, "utf8");

    const readSafeLocalAsset = (href: string): string | null => {
      if (!href || /^https?:|^data:|^\/\//i.test(href)) return null;
      const clean = href.split(/[?#]/)[0]!.trim();
      const target = resolve(entryDir, clean);
      if (!existsSync(target)) return null;
      const real = realpathSync(target);
      if (!isPackageFile(pkgRoot, real)) return null;
      return readFileSync(real, "utf8");
    };

    html = html.replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi, (match, href: string) => {
      const css = readSafeLocalAsset(href);
      return css !== null ? `<style>\n${css.replace(/<\/style/gi, "<\\/style")}\n</style>` : match;
    });
    html = html.replace(/<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (match, src: string) => {
      const js = readSafeLocalAsset(src);
      return js !== null ? `<script>\n${js.replace(/<\/script/gi, "<\\/script")}\n</script>` : match;
    });

    const bridgeTag = buildWebviewBridgeScript(slug, `island:${widgetId}`);
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${bridgeTag}`);
    } else {
      html = `${bridgeTag}\n${html}`;
    }

    return {
      html,
      title: widget.title,
      height: widget.expanded.height ?? "sm",
    };
  }

  readPluginReadme(slug: string, localeOverride?: unknown): { slug: string; markdown: string | null; filename?: string } {
    const entry = this.state.get(slug);
    if (!entry) {
      throw new Error(`插件「${slug}」未安装。`);
    }
    const pkgDir = this.packageDirFor(slug);
    if (!existsSync(pkgDir)) {
      return { slug, markdown: null };
    }
    const pkgRoot = realpathSync(pkgDir);
    const effectiveLocale = localeOverride !== undefined ? normalizePluginLocale(localeOverride) : this.currentLocale;
    const candidates = effectiveLocale === "en-US"
      ? ["README.en-US.md", "README.en.md", "README.md", "readme.md", "DOCS.md"]
      : ["README.zh-CN.md", "README.zh.md", "README.md", "readme.md", "DOCS.md"];
    const MAX_README_BYTES = 96 * 1024;
    for (const filename of candidates) {
      const candidatePath = join(pkgRoot, filename);
      if (!existsSync(candidatePath)) continue;
      const stat = lstatSync(candidatePath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const real = realpathSync(candidatePath);
      if (!isPackageFile(pkgRoot, real)) continue;
      const raw = readFileSync(real);
      const sliced = raw.byteLength > MAX_README_BYTES ? raw.subarray(0, MAX_README_BYTES) : raw;
      const markdown = sliced.toString("utf8").replace(/^\uFEFF/, "").trim();
      if (markdown) {
        return { slug, markdown, filename };
      }
    }
    return { slug, markdown: null };
  }

  async invokeContextAction(
    slug: string,
    actionId: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const manifest = this.manifests.get(slug);
    const act = manifest?.contributes.contextActions?.find((a) => a.id === actionId);
    const method = act?.rpcMethod ?? "action.invoke";
    return this.invokePluginRpc(slug, method, { actionId, ...payload });
  }

  // ── Execution Backends SPI (Stage 3) ──

  listExecutionBackends(): ExecutionBackendDescriptor[] {
    const list: ExecutionBackendDescriptor[] = [this.localBackend.descriptor];
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const rawManifest = this.manifests.get(slug);
      if (!rawManifest?.contributes.executionBackends?.length) continue;
      const manifest = localizePluginManifest(rawManifest, this.currentLocale);
      for (const spec of manifest.contributes.executionBackends ?? []) {
        list.push({
          id: `ext:${slug}:${spec.id}`,
          pluginSlug: slug,
          pluginName: manifest.name,
          backendSubId: spec.id,
          label: spec.label,
          description: spec.description ?? (this.currentLocale === "en-US" ? `Execution backend provided by ${manifest.name}` : `${manifest.name} 提供的执行后端`),
          isolationStrength: spec.isolationStrength,
          supportsPty: spec.supportsPty !== false,
          supportsPortForward: Boolean(spec.supportsPortForward),
          supportsHostTunnel: Boolean(spec.supportsHostTunnel),
          supportsMigration: Boolean(spec.supportsMigration),
          available: true,
          ...(spec.configFields ? { configFields: spec.configFields } : {}),
        });
      }
    }
    return list;
  }

  getExecutionBackend(backendId?: string): ExecutionBackendProvider {
    if (!backendId || backendId === LOCAL_EXECUTION_BACKEND_ID) {
      return this.localBackend;
    }
    const parts = backendId.split(":");
    if (parts.length !== 3 || parts[0] !== "ext") {
      return this.localBackend;
    }
    const [, slug, subId] = parts;
    if (!slug || !subId) return this.localBackend;
    const entry = this.state.get(slug);
    const manifest = this.manifests.get(slug);
    if (!entry?.enabled || !manifest) {
      throw new Error(`执行后端「${backendId}」所属插件未启用或未安装。`);
    }
    const spec = manifest.contributes.executionBackends?.find((b) => b.id === subId);
    if (!spec) {
      throw new Error(`插件「${slug}」未声明执行后端：${subId}`);
    }
    const host = this.getEnabledHost(slug);
    return new PluginExecutionBackendAdapter(slug, manifest.name, spec, host);
  }

  async probeExecutionBackend(backendId: string, config?: Record<string, unknown>) {
    const provider = this.getExecutionBackend(backendId);
    return provider.probe(config);
  }

  // ── Plugin Micro-Tools (Standalone A2UI / Schema / WebView Tools) ──

  listPluginMicroTools(): ResolvedPluginMicroTool[] {
    const out: ResolvedPluginMicroTool[] = [];
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const rawManifest = this.manifests.get(slug) ?? this.readInstalledManifest(slug);
      if (!rawManifest?.contributes.microTools?.length) continue;
      const manifest = localizePluginManifest(rawManifest, this.currentLocale);
      const packageDir = this.packageDirFor(slug);
      for (const spec of manifest.contributes.microTools ?? []) {
        const ui: "a2ui" | "schema" | "webview" = spec.ui ?? "a2ui";
        const id = `plugin:${slug}:${spec.slug}`;
        out.push({
          pluginSlug: slug,
          pluginName: manifest.name,
          toolSlug: spec.slug,
          packageDir,
          entry: spec.entry,
          ui,
          record: {
            id,
            slug: spec.slug,
            title: spec.title,
            description: spec.description || manifest.tagline,
            sourceKind: "plugin",
            version: manifest.version,
            scopeMode: "global",
            packageDir,
            hasCustomView: ui === "a2ui" || ui === "webview",
            uiKind: ui,
            pluginSlug: slug,
            pluginToolSlug: spec.slug,
            ...(spec.keywords?.length ? { keywords: [...spec.keywords] } : {}),
            ...(spec.triggers?.length ? { triggers: [...spec.triggers] } : {}),
            ...(spec.defaultWindowSize ? { defaultWindowSize: { ...spec.defaultWindowSize } } : {}),
            inputSchema: spec.inputSchema ?? { type: "object", properties: {} },
            outputSchema: {},
            permissions: spec.permissions ? [...spec.permissions] : [...manifest.runtime.permissions],
            showInLauncher: true,
            enabled: true,
            humanRunCount: 0,
            agentRunCount: 0,
            createdAt: entry.installedAt,
            updatedAt: entry.updatedAt,
          },
        });
      }
    }
    return out;
  }

  findPluginMicroTool(idOrSlug: string): ResolvedPluginMicroTool | undefined {
    const key = idOrSlug.trim().toLowerCase();
    if (!key) return undefined;
    const all = this.listPluginMicroTools();
    return all.find((item) =>
      item.record.id.toLowerCase() === key
      || item.toolSlug.toLowerCase() === key
      || `${item.pluginSlug}:${item.toolSlug}`.toLowerCase() === key
      || `tool:${item.toolSlug}`.toLowerCase() === key,
    );
  }

  buildPluginMicroToolHtml(
    pluginSlug: string,
    toolSlug: string,
  ): { html: string; title: string; pluginSlug: string; toolSlug: string } {
    const entry = this.state.get(pluginSlug);
    const rawManifest = this.manifests.get(pluginSlug) ?? this.readInstalledManifest(pluginSlug);
    if (!entry?.enabled || !rawManifest) {
      throw new Error(`插件「${pluginSlug}」未安装或未启用。`);
    }
    const manifest = localizePluginManifest(rawManifest, this.currentLocale);
    const spec = manifest.contributes.microTools?.find((t) => t.slug === toolSlug);
    if (!spec || spec.ui !== "webview" || !spec.entry) {
      throw new Error(`插件「${pluginSlug}」不存在 WebView 小工具：${toolSlug}`);
    }
    const pkgRoot = realpathSync(this.packageDirFor(pluginSlug));
    const entryFull = realpathSync(join(pkgRoot, spec.entry));
    if (!isPackageFile(pkgRoot, entryFull)) {
      throw new Error("小工具 WebView 入口路径越界。");
    }
    const entryDir = dirname(entryFull);
    let html = readFileSync(entryFull, "utf8");

    const readSafeLocalAsset = (href: string): string | null => {
      if (!href || /^https?:|^data:|^\/\//i.test(href)) return null;
      const clean = href.split(/[?#]/)[0]!.trim();
      const target = resolve(entryDir, clean);
      if (!existsSync(target)) return null;
      const real = realpathSync(target);
      if (!isPackageFile(pkgRoot, real)) return null;
      return readFileSync(real, "utf8");
    };

    html = html.replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi, (match, href: string) => {
      const css = readSafeLocalAsset(href);
      return css !== null ? `<style>\n${css}\n</style>` : match;
    });
    html = html.replace(/<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (match, src: string) => {
      const js = readSafeLocalAsset(src);
      return js !== null ? `<script>\n${js}\n</script>` : match;
    });

    const bridgeTag = buildWebviewBridgeScript(pluginSlug, `microtool:${toolSlug}`);
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${bridgeTag}`);
    } else {
      html = `${bridgeTag}\n${html}`;
    }

    return {
      html,
      title: spec.title,
      pluginSlug,
      toolSlug,
    };
  }

  // ── Plugin Agent Tools ──

  listPluginAgentTools() {
    const tools: Array<{ pluginSlug: string; pluginName: string; tool: PluginAgentToolContribution; legacyInstallKey?: string }> = [];
    for (const [slug, entry] of this.state.entries()) {
      if (!entry.enabled) continue;
      const rawManifest = this.manifests.get(slug);
      if (!rawManifest?.contributes.agentTools?.length) continue;
      const manifest = localizePluginManifest(rawManifest, this.currentLocale);
      // This key binds approvals to a package lifetime. A checksum identifies
      // the installed package, it never grants authority to execute a tool.
      let legacyInstallKey = this.legacyInstallKeys.get(entry);
      if (!legacyInstallKey && entry.checksumVerified) {
        legacyInstallKey = randomUUID();
        this.legacyInstallKeys.set(entry, legacyInstallKey);
      }
      for (const tool of manifest.contributes.agentTools ?? []) {
        tools.push({ pluginSlug: slug, pluginName: manifest.name, tool, legacyInstallKey });
      }
    }
    return tools;
  }

  async callPluginAgentTool(
    pluginSlug: string,
    toolName: string,
    args: Record<string, unknown>,
    context?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.invokePluginRpc(pluginSlug, "agentTool.call", {
      name: toolName,
      arguments: args,
      context: context ?? {},
    }, 30_000);
  }

  // ── Lifecycle ──

  async stopAll(options?: { preserveDetachedSidecars?: boolean }): Promise<void> {
    for (const slug of [...this.sidecarInstallJobs.keys()]) {
      this.disposeSidecarInstallJob(slug);
    }
    for (const slug of this.manifests.keys()) {
      replacePluginExtension(slug);
    }
    const tasks: Promise<void>[] = [];
    for (const host of this.hosts.values()) {
      tasks.push(host.stop({ preserveDetachedSidecar: Boolean(options?.preserveDetachedSidecars) }));
    }
    for (const adapters of this.connectorAdapters.values()) {
      for (const adapter of adapters) {
        tasks.push(adapter.dispose());
      }
    }
    this.hosts.clear();
    this.connectorAdapters.clear();
    await Promise.allSettled(tasks);
  }
}
