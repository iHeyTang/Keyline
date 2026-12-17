import { CapsuleSelect, Switch } from "../../packages/ui/index.js";
import "./connector-extension-ui.css";
import type {
  ConnectorExtensionPermission,
  ConnectorFieldSpec,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorSecretFieldSpec,
} from "../../packages/agent/protocol.ts";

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
