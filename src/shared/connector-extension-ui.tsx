import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, CapsuleSelect, Switch } from "../../packages/ui/index.js";
import "./connector-extension-ui.css";
import type {
  ConnectorExtensionPermission,
  ConnectorFieldSpec,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorSecretFieldSpec,
  ConnectorSidecarInstallJob,
  ConnectorSidecarInstallManager,
} from "../../packages/agent/protocol.ts";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

interface SidecarInstallStatusResponse {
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

export const SIDECAR_MANAGER_LABELS: Record<ConnectorSidecarInstallManager, string> = {
  npm: "npm（隔离目录，无需 sudo）",
  pypi: "Python / uv",
  homebrew: "Homebrew",
};

export const CONNECTOR_EXTENSION_PERMISSION_LABELS: Record<
  ConnectorExtensionPermission,
  { label: string; elevated: boolean }
> = {
  "net:localhost": { label: "本机回环网络 (127.0.0.1)", elevated: false },
  "net:all": { label: "访问本机与外部网络", elevated: false },
  "fs:data": { label: "读写扩展私有数据目录", elevated: false },
  "process:sidecar": { label: "托管后台服务进程 (Sidecar)", elevated: true },
};

export function normalizeDisplayPermissions(
  permissions: readonly ConnectorExtensionPermission[],
): ConnectorExtensionPermission[] {
  const hasNetAll = permissions.includes("net:all");
  return permissions.filter((p) => !(hasNetAll && p === "net:localhost"));
}

export function formatExtensionBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
      <div className="klconn-callout" data-tone="warn">
        <div className="klconn-callout-head">
          <CalloutAlertIcon tone="warn" />
          <span>扩展不可用</span>
        </div>
        <div className="klconn-callout-copy">
          当前扩展尚未安装或已停用，无法读取其配置项定义；请先在「设置 → 外部连接」中重新启用扩展。
        </div>
      </div>
    );
  }

  return (
    <>
      {meta.riskNotice && (
        <div className="klconn-callout" data-tone={meta.riskLevel === "elevated" ? "warn" : "info"}>
          <div className="klconn-callout-head">
            <CalloutAlertIcon tone={meta.riskLevel === "elevated" ? "warn" : "info"} />
            <span>{meta.riskLevel === "elevated" ? "扩展安全与风控提示" : "使用说明"}</span>
          </div>
          <div className="klconn-callout-copy">{meta.riskNotice}</div>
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
  slug,
  command,
  manager,
  packageName,
  description,
  autoStart = false,
  skipLabel,
  onSkip,
  onInstalled,
}: {
  slug: string;
  command: string;
  manager: ConnectorSidecarInstallManager;
  packageName: string;
  description?: string;
  autoStart?: boolean;
  skipLabel?: string;
  onSkip?: () => void;
  onInstalled?: (installedPath?: string) => void;
}) {
  const [job, setJob] = useState<ConnectorSidecarInstallJob | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const autoStartedRef = useRef(false);
  const notifiedJobIdRef = useRef<string | null>(null);
  const onInstalledRef = useRef(onInstalled);
  onInstalledRef.current = onInstalled;

  const startInstall = useCallback(async () => {
    setStarting(true);
    setStartError(null);
    try {
      const started = await workspaceRpc<ConnectorSidecarInstallJob>("connector_extension_sidecar_install", { slug });
      setJob(started);
    } catch (err) {
      setStartError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }, [slug]);

  // Check if an install job is already running / finished when mounted (or auto-start if requested)
  useEffect(() => {
    let cancelled = false;
    void workspaceRpc<SidecarInstallStatusResponse>("connector_extension_sidecar_install_status", { slug })
      .then((snap) => {
        if (cancelled) return;
        if (snap.job) {
          setJob(snap.job);
          if (snap.installed && snap.job.status === "succeeded" && notifiedJobIdRef.current !== snap.job.jobId) {
            notifiedJobIdRef.current = snap.job.jobId;
            onInstalledRef.current?.(snap.resolvedPath ?? snap.job.installedPath);
          }
        } else if (autoStart && !autoStartedRef.current && !snap.installed) {
          autoStartedRef.current = true;
          void startInstall();
        }
      })
      .catch(() => {
        if (!cancelled && autoStart && !autoStartedRef.current) {
          autoStartedRef.current = true;
          void startInstall();
        }
      });
    return () => { cancelled = true; };
  }, [autoStart, slug, startInstall]);

  // Poll live status & logs while installing
  useEffect(() => {
    if (!job || job.status !== "running") return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void workspaceRpc<SidecarInstallStatusResponse>("connector_extension_sidecar_install_status", { slug })
        .then((snap) => {
          if (cancelled || !snap.job) return;
          setJob(snap.job);
          if (snap.job.status === "succeeded" && notifiedJobIdRef.current !== snap.job.jobId) {
            notifiedJobIdRef.current = snap.job.jobId;
            onInstalledRef.current?.(snap.resolvedPath ?? snap.job.installedPath);
          }
        })
        .catch(() => { /* retry next tick */ });
    }, 700);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [job?.jobId, job?.status, slug]);

  // Auto-scroll streaming install logs
  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [job?.logs.length]);

  const isRunning = starting || job?.status === "running";
  const isSucceeded = job?.status === "succeeded";
  const isFailed = Boolean(startError) || job?.status === "failed";
  const tone: "info" | "ok" | "error" = isSucceeded ? "ok" : isFailed ? "error" : "info";

  return (
    <div className="klconn-callout" data-tone={tone}>
      <div className="klconn-callout-head">
        <CalloutAlertIcon tone={tone} />
        <span>
          {isSucceeded
            ? `已安装本地依赖「${command}」`
            : isRunning
              ? `正在安装「${command}」(${packageName})…`
              : isFailed
                ? `安装「${command}」失败`
                : `未检测到本地依赖「${command}」`}
        </span>
      </div>

      <div className="klconn-callout-copy">
        {isSucceeded
          ? `已安装至 Keyline 扩展隔离目录${job?.installedPath ? `（${job.installedPath}）` : ""}，现可自动托管启动后台服务。`
          : isFailed
            ? (startError || job?.error || "安装过程出现异常，请检查网络或本机环境后重试。")
            : (description || `支持一键将 ${packageName} 安装到 Keyline 扩展隔离目录，无需手动配置终端或 sudo。`)}
      </div>

      <div className="klconn-install-meta-row">
        <span>安装方式：{SIDECAR_MANAGER_LABELS[manager] ?? manager}</span>
        <span>·</span>
        <code className="klconn-code">{packageName}</code>
      </div>

      {job && job.logs.length > 0 && (
        <pre ref={logBoxRef} className="klconn-install-log" aria-live="polite">
          {job.logs.join("\n")}
        </pre>
      )}

      {!isSucceeded && (
        <div className="klconn-install-actions">
          <Button
            variant="filled"
            size="small"
            disabled={isRunning}
            onClick={() => { void startInstall(); }}
          >
            {isRunning
              ? "正在安装…"
              : isFailed
                ? `重试安装 ${command}`
                : `一键安装 ${command}`}
          </Button>
          {onSkip && !isRunning && (
            <Button variant="text" size="small" onClick={onSkip}>
              {skipLabel || "我已在 Docker / 终端启动，直接连接"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
