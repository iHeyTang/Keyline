import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, CapsuleSelect, Switch } from "../../packages/ui/index.js";
import "./connector-extension-ui.css";
import type {
  ConnectorFieldSpec,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorSecretFieldSpec,
  ConnectorSidecarInstallManager,
  ExternalConnectorPlatform,
  KeylinePluginPermission,
  KeylinePluginRecord,
} from "../../packages/agent/protocol.ts";
import {
  findSidecarJob,
  isSidecarQueued,
  isSidecarRunning,
  runtimeInstallManager,
  type ConnectorSidecarInstallTarget,
} from "../settings/runtime-install-manager";
import {
  deriveInstallStageLabel,
  extractLatestActivityLine,
  formatElapsedClock,
} from "../settings/runtime-install-presentation";

export const SIDECAR_MANAGER_LABELS: Record<ConnectorSidecarInstallManager, string> = {
  npm: "npm（隔离目录，无需 sudo）",
  pypi: "Python / uv",
  homebrew: "Homebrew",
};

export function sidecarTargetFromPlatformMeta(meta?: ConnectorPlatformMeta): ConnectorSidecarInstallTarget | null {
  if (!meta?.pluginSlug || !meta.sidecarInstall || !isExternalPlatformId(meta.platform)) {
    return null;
  }
  return {
    slug: meta.pluginSlug,
    platform: meta.platform as ExternalConnectorPlatform,
    name: meta.name,
    shortName: meta.shortName || meta.name,
    command: meta.sidecarInstall.command,
    manager: meta.sidecarInstall.manager,
    packageName: meta.sidecarInstall.packageName,
    ...(meta.iconDataUrl ? { iconDataUrl: meta.iconDataUrl } : {}),
    ...(meta.sidecarInstall.description ? { description: meta.sidecarInstall.description } : {}),
  };
}

export function sidecarTargetFromPluginRecord(plugin: KeylinePluginRecord): ConnectorSidecarInstallTarget | null {
  const status = plugin.sidecar;
  if (!status?.configured || !status.canAutoInstall || !status.installManager || !status.installPackage) {
    return null;
  }
  return {
    slug: plugin.slug,
    ...(plugin.connectorPlatforms?.[0] ? { platform: plugin.connectorPlatforms[0] } : {}),
    name: plugin.manifest.name,
    shortName: plugin.manifest.shortName || plugin.manifest.name,
    command: status.command || plugin.slug,
    manager: status.installManager,
    packageName: status.installPackage,
    ...(plugin.iconDataUrl ? { iconDataUrl: plugin.iconDataUrl } : {}),
    ...(status.installDescription ? { description: status.installDescription } : {}),
  };
}

export const KEYLINE_PLUGIN_PERMISSION_LABELS: Record<
  KeylinePluginPermission,
  { label: string; elevated: boolean }
> = {
  "net:localhost": { label: "本机回环网络 (127.0.0.1)", elevated: false },
  "net:all": { label: "访问本机与外部网络", elevated: false },
  "fs:data": { label: "读写插件私有数据目录", elevated: false },
  "fs:project": { label: "读写项目工作区文件", elevated: true },
  "process:sidecar": { label: "托管后台服务进程 (Sidecar)", elevated: true },
  "process:exec": { label: "在工作区执行系统命令", elevated: true },
  "pty:spawn": { label: "启动交互式终端 (PTY)", elevated: true },
  "workspace:hooks": { label: "注册 Worktree 生命周期钩子", elevated: true },
  "workspace:backend": { label: "提供容器 / SSH 执行后端", elevated: true },
  "ui:webview": { label: "渲染沙箱 WebView 面板", elevated: true },
  storage: { label: "持久化键值存储", elevated: false },
  secrets: { label: "访问安全凭据", elevated: false },
};

export function normalizeDisplayPermissions(
  permissions: readonly KeylinePluginPermission[],
): KeylinePluginPermission[] {
  const hasNetAll = permissions.includes("net:all");
  return permissions.filter((p) => !(hasNetAll && p === "net:localhost"));
}

export function formatExtensionBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ModalTitleWithClose({
  title,
  onClose,
  closeLabel = "关闭",
}: {
  title: string;
  onClose: () => void;
  closeLabel?: string;
}) {
  return (
    <span className="klplugin-modal-title-row">
      <span className="klplugin-modal-title-text">{title}</span>
      <button
        type="button"
        className="klplugin-modal-close-btn"
        aria-label={closeLabel}
        title={closeLabel}
        onClick={onClose}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
          <path d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5" />
        </svg>
      </button>
    </span>
  );
}

export function CalloutAlertIcon({ tone = "warn" }: { tone?: "warn" | "error" | "ok" | "info" }) {
  if (tone === "ok") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" />
        <path d="m5.4 8.2 1.8 1.8 3.5-3.8" />
      </svg>
    );
  }
  if (tone === "info") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" />
        <path d="M8 7.2v3.6M8 5h.01" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.15 2.65a1 1 0 0 1 1.7 0l5.3 9.15a1 1 0 0 1-.85 1.5H2.7a1 1 0 0 1-.85-1.5l5.3-9.15Z" />
      <path d="M8 6.1v3.2M8 11.4h.01" />
    </svg>
  );
}

export function makeExtensionMonogramSvg(label: string): string {
  const clean = (label || "EXT").replace(/^ext:/i, "").trim();
  const glyph = (clean.charAt(0) || "E").toUpperCase();
  const palette = ["#0F766E", "#4F46E5", "#7C3AED", "#0284C7", "#059669", "#D97706"];
  let hash = 0;
  for (let i = 0; i < clean.length; i += 1) {
    hash = ((hash << 5) - hash + clean.charCodeAt(i)) | 0;
  }
  const color = palette[Math.abs(hash) % palette.length]!;
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="${color}"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">${glyph}</text></svg>`,
  )}`;
}

export function isExternalPlatformId(platform: string): boolean {
  return platform.startsWith("ext:");
}

export function resolvePlatformShortLabel(
  platform: ConnectorPlatform,
  catalogByPlatform?: Map<string, ConnectorPlatformMeta>,
  builtinShorts?: Record<string, string>,
): string {
  const meta = catalogByPlatform?.get(platform);
  if (meta?.shortName) return meta.shortName;
  if (builtinShorts?.[platform]) return builtinShorts[platform]!;
  if (isExternalPlatformId(platform)) return platform.slice(4);
  return platform;
}

export function resolvePlatformDisplayLabel(
  platform: ConnectorPlatform,
  catalogByPlatform?: Map<string, ConnectorPlatformMeta>,
  builtinLabels?: Record<string, string>,
): string {
  const meta = catalogByPlatform?.get(platform);
  if (meta?.name) return meta.name;
  if (builtinLabels?.[platform]) return builtinLabels[platform]!;
  if (isExternalPlatformId(platform)) return platform.slice(4);
  return platform;
}

export function resolvePlatformLogoSrc(
  platform: ConnectorPlatform,
  catalogByPlatform?: Map<string, ConnectorPlatformMeta>,
  builtinLogos?: Record<string, string>,
): string {
  const meta = catalogByPlatform?.get(platform);
  if (meta?.iconDataUrl) return meta.iconDataUrl;
  if (builtinLogos?.[platform]) return builtinLogos[platform]!;
  return makeExtensionMonogramSvg(meta?.shortName || meta?.name || platform);
}

const EXT_DRAFT_STORAGE_PREFIX = "keyline:ext-connector-draft:v1:";

export function resolveSidecarToggleKey(meta?: ConnectorPlatformMeta): string | undefined {
  if (!meta?.supportsSidecar) return undefined;
  return (
    meta.sidecarToggleConfigKey
    || meta.configFields?.find((f) => f.type === "boolean" && /sidecar/i.test(f.key))?.key
  );
}

export function formatSidecarDetectionBadge(
  meta?: ConnectorPlatformMeta,
): { label: string; tone: "ok" | "muted" } | null {
  if (!meta?.supportsSidecar) return null;
  const cmd = meta.sidecarCommand || meta.sidecarInstall?.command || "服务";
  if (meta.sidecarInstalled) {
    if (meta.sidecarSource === "managed") {
      return { label: `已检测到内置 ${cmd}`, tone: "ok" };
    }
    if (meta.sidecarSource === "host") {
      return { label: `已检测到本机 ${cmd}`, tone: "ok" };
    }
    if (meta.sidecarSource === "bundled") {
      return { label: `插件已内置 ${cmd}`, tone: "ok" };
    }
    return { label: `已检测到可用 ${cmd}`, tone: "ok" };
  }
  return {
    label: meta.sidecarInstall ? `未检测到 ${cmd}（可一键安装）` : `未检测到 ${cmd}`,
    tone: "muted",
  };
}

export function buildDefaultExternalConfig(fields?: ConnectorFieldSpec[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields ?? []) {
    if (field.defaultValue !== undefined) {
      out[field.key] = field.defaultValue;
    } else if (field.type === "boolean") {
      out[field.key] = false;
    } else if (field.type === "select" && field.options && field.options.length > 0) {
      out[field.key] = field.options[0]!.value;
    } else {
      out[field.key] = "";
    }
  }
  return out;
}

export function loadExternalConnectorDraft(
  platform: ConnectorPlatform,
  meta?: ConnectorPlatformMeta,
): Record<string, unknown> {
  const base = buildDefaultExternalConfig(meta?.configFields);
  // Sidecar-capable extensions default to managed mode ON so Keyline automatically
  // detects built-in / host-installed CLIs (and attaches if already running).
  const toggleKey = resolveSidecarToggleKey(meta);
  if (toggleKey) {
    base[toggleKey] = true;
  }
  if (!isExternalPlatformId(platform)) return base;
  try {
    if (typeof window === "undefined" || !window.localStorage) return base;
    const raw = window.localStorage.getItem(`${EXT_DRAFT_STORAGE_PREFIX}${platform}`);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return base;
    const stored = parsed as Record<string, unknown>;
    for (const field of meta?.configFields ?? []) {
      if (!(field.key in stored)) continue;
      const val = stored[field.key];
      if (field.type === "boolean" && typeof val === "boolean") {
        base[field.key] = val;
      } else if (field.type === "number" && (typeof val === "number" || typeof val === "string")) {
        base[field.key] = val;
      } else if (field.type !== "boolean" && typeof val === "string") {
        base[field.key] = val;
      }
    }
    if (toggleKey && typeof stored[toggleKey] === "boolean") {
      base[toggleKey] = stored[toggleKey];
    }
  } catch {
    // ignore storage failures
  }
  return base;
}

export function saveExternalConnectorDraft(
  platform: ConnectorPlatform,
  config: Record<string, unknown>,
  meta?: ConnectorPlatformMeta,
): void {
  if (!isExternalPlatformId(platform)) return;
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const allowedKeys = new Set<string>((meta?.configFields ?? []).map((f) => f.key));
    const toggleKey = resolveSidecarToggleKey(meta);
    if (toggleKey) allowedKeys.add(toggleKey);
    const snapshot: Record<string, unknown> = {};
    for (const key of allowedKeys) {
      if (key in config && config[key] !== undefined) {
        snapshot[key] = config[key];
      }
    }
    window.localStorage.setItem(`${EXT_DRAFT_STORAGE_PREFIX}${platform}`, JSON.stringify(snapshot));
  } catch {
    // ignore storage failures
  }
}

export function serializeExternalConfigPayload(
  rawConfig: Record<string, unknown>,
  fields?: ConnectorFieldSpec[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields ?? []) {
    const val = rawConfig[field.key];
    if (field.type === "boolean") {
      out[field.key] = Boolean(val);
    } else if (field.type === "number") {
      const n = Number(val);
      if (Number.isFinite(n)) out[field.key] = n;
    } else if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed || field.defaultValue !== undefined) {
        out[field.key] = trimmed;
      }
    } else if (val !== undefined && val !== null) {
      out[field.key] = val;
    }
  }
  // Preserve any extra keys already persisted on the endpoint (e.g. session tokens/ids from QR)
  for (const [k, v] of Object.entries(rawConfig)) {
    if (!(k in out) && v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function serializeExternalSecretsPayload(rawSecrets: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawSecrets)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

export function DynamicConnectorFields({
  meta,
  config,
  secrets,
  hasExistingSecret,
  onChangeConfig,
  onChangeSecret,
  layout = "stacked",
}: {
  meta?: ConnectorPlatformMeta;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  hasExistingSecret: boolean;
  onChangeConfig: (key: string, value: unknown) => void;
  onChangeSecret: (key: string, value: string) => void;
  layout?: "stacked" | "settings-row";
}) {
  const configFields: ConnectorFieldSpec[] = meta?.configFields ?? [];
  const secretFields: ConnectorSecretFieldSpec[] = meta?.secretFields ?? [];

  if (!meta) {
    return (
      <div className="klplugin-callout" data-tone="warn">
        <div className="klplugin-callout-head">
          <CalloutAlertIcon tone="warn" />
          <span>连接器插件不可用</span>
        </div>
        <div className="klplugin-callout-copy">
          当前连接器插件尚未安装或已停用，无法读取其配置项定义；请先在「设置 → 能力插件」中安装或重新启用该插件。
        </div>
      </div>
    );
  }

  return (
    <>
      {meta.riskNotice && (
        <div className="klplugin-callout" data-tone={meta.riskLevel === "elevated" ? "warn" : "info"}>
          <div className="klplugin-callout-head">
            <CalloutAlertIcon tone={meta.riskLevel === "elevated" ? "warn" : "info"} />
            <span>{meta.riskLevel === "elevated" ? "插件安全与风控提示" : "使用说明"}</span>
          </div>
          <div className="klplugin-callout-copy">{meta.riskNotice}</div>
        </div>
      )}

      {configFields.map((field) => {
        const currentVal = config[field.key];
        if (field.type === "boolean") {
          const checked = Boolean(currentVal);
          return (
            <div
              key={field.key}
              className={layout === "settings-row" ? "pp-set-row" : "pp-onboard-field"}
              style={
                layout === "stacked"
                  ? { display: "flex", flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }
                  : undefined
              }
            >
              <div className="pp-set-copy">
                <label className={layout === "settings-row" ? "pp-set-label" : "pp-onboard-label"}>
                  {field.label}
                </label>
                {field.help && <span className="pp-set-desc">{field.help}</span>}
              </div>
              <Switch
                checked={checked}
                onChange={(e) => onChangeConfig(field.key, e.target.checked)}
              />
            </div>
          );
        }

        if (field.type === "select" && field.options && field.options.length > 0) {
          const strVal = String(currentVal ?? field.defaultValue ?? field.options[0]!.value);
          const selectedOpt = field.options.find((o) => o.value === strVal) ?? field.options[0]!;
          return (
            <div key={field.key} className={layout === "settings-row" ? "pp-set-row" : "pp-onboard-field"}>
              <div className="pp-set-copy">
                <label className={layout === "settings-row" ? "pp-set-label" : "pp-onboard-label"}>
                  {field.label}
                  {!field.required && <span className="pp-onboard-optional">选填</span>}
                </label>
                {field.help && <span className="pp-set-desc">{field.help}</span>}
              </div>
              <CapsuleSelect
                variant="compact"
                value={strVal}
                selectedLabel={selectedOpt.label}
                onChange={(e) => onChangeConfig(field.key, e.target.value)}
              >
                {field.options.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </CapsuleSelect>
            </div>
          );
        }

        if (field.type === "textarea") {
          return (
            <div key={field.key} className={layout === "settings-row" ? "pp-set-row pp-set-row-stack" : "pp-onboard-field"}>
              <label className={layout === "settings-row" ? "pp-set-label" : "pp-onboard-label"}>
                {field.label}
                {!field.required && <span className="pp-onboard-optional">选填</span>}
              </label>
              <textarea
                className={layout === "settings-row" ? "pp-set-input pp-conn-full-input" : "pp-onboard-input"}
                rows={3}
                value={String(currentVal ?? "")}
                placeholder={field.placeholder}
                onChange={(e) => onChangeConfig(field.key, e.target.value)}
              />
              {field.help && <span className="pp-set-desc">{field.help}</span>}
            </div>
          );
        }

        const inputType = field.type === "url" ? "url" : field.type === "number" ? "number" : "text";
        return (
          <div key={field.key} className={layout === "settings-row" ? "pp-set-row" : "pp-onboard-field"}>
            <div className="pp-set-copy">
              <label className={layout === "settings-row" ? "pp-set-label" : "pp-onboard-label"}>
                {field.label}
                {!field.required && <span className="pp-onboard-optional">选填</span>}
              </label>
              {field.help && <span className="pp-set-desc">{field.help}</span>}
            </div>
            <input
              type={inputType}
              className={layout === "settings-row" ? "pp-set-input pp-set-input-mono" : "pp-onboard-input"}
              value={String(currentVal ?? "")}
              placeholder={field.placeholder}
              onChange={(e) => onChangeConfig(field.key, e.target.value)}
            />
          </div>
        );
      })}

      {secretFields.map((field) => (
        <div key={field.key} className={layout === "settings-row" ? "pp-set-row" : "pp-onboard-field"}>
          <div className="pp-set-copy">
            <label className={layout === "settings-row" ? "pp-set-label" : "pp-onboard-label"}>
              {field.label}
              {hasExistingSecret ? (
                <span className="pp-onboard-optional">留空保留现有密钥</span>
              ) : !field.required ? (
                <span className="pp-onboard-optional">选填</span>
              ) : null}
            </label>
            {field.help && <span className="pp-set-desc">{field.help}</span>}
          </div>
          <input
            type="password"
            className={layout === "settings-row" ? "pp-set-input pp-set-input-mono" : "pp-onboard-input"}
            value={secrets[field.key] ?? ""}
            placeholder={hasExistingSecret ? "已加密保存在系统钥匙串（留空不变）" : (field.placeholder || "")}
            onChange={(e) => onChangeSecret(field.key, e.target.value)}
          />
        </div>
      ))}
    </>
  );
}

export function SidecarInstallerBanner({
  target,
  skipLabel,
  onSkip,
  onBackgrounded,
  onInstalled,
}: {
  target: ConnectorSidecarInstallTarget;
  skipLabel?: string;
  onSkip?: () => void;
  onBackgrounded?: () => void;
  onInstalled?: (installedPath?: string) => void;
}) {
  const snapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const [logsOpen, setLogsOpen] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const notifiedJobIdRef = useRef<string | null>(null);
  const onInstalledRef = useRef(onInstalled);
  onInstalledRef.current = onInstalled;

  const job = findSidecarJob(snapshot, target.slug);
  const isRunning = isSidecarRunning(snapshot, target.slug);
  const isQueued = isSidecarQueued(snapshot, target.slug);
  const isSucceeded = job?.status === "succeeded";
  const isFailed = job?.status === "failed";
  const isCancelled = job?.status === "cancelled";

  // Smooth 1s elapsed timer while installing
  useEffect(() => {
    if (!isRunning) return;
    setClockNow(Date.now());
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, job?.jobId]);

  // Auto-expand logs on failure so user can immediately see root cause
  useEffect(() => {
    if (isFailed) setLogsOpen(true);
  }, [isFailed, job?.jobId]);

  // Auto-scroll streaming install logs when expanded
  useEffect(() => {
    if (logsOpen && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [job?.logs.length, logsOpen]);

  // Notify caller once when this sidecar's install finishes cleanly
  useEffect(() => {
    if (isSucceeded && job && notifiedJobIdRef.current !== job.jobId) {
      notifiedJobIdRef.current = job.jobId;
      onInstalledRef.current?.(job.installedPath);
    }
  }, [isSucceeded, job]);

  const elapsedMs = job ? Math.max(0, (job.finishedAt ?? clockNow) - job.startedAt) : 0;
  const stageLabel = job ? deriveInstallStageLabel(job) : "";
  const latestActivity = job ? extractLatestActivityLine(job.logs) : undefined;
  const tone: "info" | "ok" | "error" = isSucceeded ? "ok" : isFailed ? "error" : "info";

  const handleStart = () => {
    void runtimeInstallManager.startSidecarInstall(target, {
      openModal: false,
      inlineHosted: true,
    });
  };

  const handleMinimizeToBackground = () => {
    runtimeInstallManager.minimizeToBackground();
    onBackgrounded?.();
  };

  return (
    <div className="klplugin-callout" data-tone={tone}>
      <div className="klplugin-callout-head">
        <CalloutAlertIcon tone={tone} />
        <span>
          {isSucceeded
            ? `已安装本地依赖「${target.command}」`
            : isRunning
              ? `正在安装「${target.command}」(${target.packageName})…`
              : isQueued
                ? `已加入后台安装队列（等待安装「${target.command}」）`
                : isFailed
                  ? `安装「${target.command}」失败`
                  : isCancelled
                    ? `已取消安装「${target.command}」`
                    : `未检测到本地依赖「${target.command}」`}
        </span>
      </div>

      {!isRunning && !isQueued && (
        <div className="klplugin-callout-copy">
          {isSucceeded
            ? `已安装至 Keyline 插件隔离目录${job?.installedPath ? `（${job.installedPath}）` : ""}，现可自动托管启动后台服务。`
            : isFailed
              ? (job?.error || "安装过程出现异常，请检查网络或本机环境后重试。")
              : isCancelled
                ? "本次安装已取消，随时可重新点击一键安装。"
                : (target.description || `支持一键将 ${target.packageName} 安装到 Keyline 插件隔离目录，无需手动配置终端或 sudo。`)}
        </div>
      )}

      <div className="klplugin-install-meta-row">
        <span>安装方式：{SIDECAR_MANAGER_LABELS[target.manager] ?? target.manager}</span>
        <span>·</span>
        <code className="klplugin-code">{target.packageName}</code>
      </div>

      {isRunning && job && (
        <div className="klplugin-install-progress">
          <div className="klplugin-install-progress-head">
            <span className="klplugin-install-stage">{stageLabel}</span>
            <span className="klplugin-install-clock">{formatElapsedClock(elapsedMs)}</span>
          </div>
          <div className="klplugin-install-track" role="progressbar" aria-label={stageLabel}>
            <div className="klplugin-install-track-fill" />
          </div>
          {latestActivity && (
            <div className="klplugin-install-live-line" title={latestActivity}>
              <span className="klplugin-install-live-dot" aria-hidden="true" />
              <span className="klplugin-install-live-text">{latestActivity}</span>
            </div>
          )}
        </div>
      )}

      {logsOpen && job && job.logs.length > 0 && (
        <pre ref={logBoxRef} className="klplugin-install-log" aria-live="polite">
          {job.logs.join("\n")}
        </pre>
      )}

      {!isSucceeded && (
        <div className="klplugin-install-actions">
          {job && job.logs.length > 0 && (
            <button
              type="button"
              className="klplugin-install-log-toggle"
              aria-expanded={logsOpen}
              onClick={() => setLogsOpen((prev) => !prev)}
            >
              <span>{logsOpen ? "收起输出" : "终端输出"}</span>
              {job.logs.length > 1 && (
                <span className="klplugin-install-log-count">{job.logs.length}</span>
              )}
            </button>
          )}
          {isRunning ? (
            <>
              <span className="klplugin-install-actions-spacer" />
              <Button
                variant="text"
                size="small"
                onClick={() => { void runtimeInstallManager.cancelCurrent(); }}
              >
                取消
              </Button>
              <Button
                variant="filled"
                size="small"
                onClick={handleMinimizeToBackground}
              >
                后台安装
              </Button>
            </>
          ) : isQueued ? (
            <>
              <span className="klplugin-install-actions-spacer" />
              <Button
                variant="capsule"
                size="small"
                onClick={() => {
                  runtimeInstallManager.openModal();
                  onBackgrounded?.();
                }}
              >
                查看后台队列
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="filled"
                size="small"
                onClick={handleStart}
              >
                {isFailed || isCancelled ? `重试安装 ${target.command}` : `一键安装 ${target.command}`}
              </Button>
              {onSkip && (
                <Button variant="text" size="small" onClick={onSkip}>
                  {skipLabel || "我已在 Docker / 终端启动，直接连接"}
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
