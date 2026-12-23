import { platformDisplayName } from "../outbound-renderer.ts";
import { BUILTIN_CONNECTOR_PLATFORM_CATALOG } from "../platform-catalog.ts";
import {
  getConnectorContributionForPlatform,
  getDeclaredQrSpec,
  renderDeclaredQrCardFields,
} from "../../plugins/plugin-extensions.ts";
import {
  isValidConnectorPlatformId,
  type ConnectorFieldSpec,
  type ConnectorPlatform,
  type ConnectorPlatformMeta,
  type ConnectorSecretPayload,
  type PartnerConnectorUpsertInput,
  type PlatformEndpointUpsertInput,
} from "../types.ts";
import type { BundledQrOptions } from "./bundled-qr.ts";

function platformMetaFor(platform: ConnectorPlatform) {
  return getConnectorContributionForPlatform(platform)?.meta;
}

function qrSpec(platform: unknown) {
  return typeof platform === "string" ? getDeclaredQrSpec(platform.trim()) : undefined;
}

// Some clients supply public identity and configuration fields in "secrets".
// Only an installed plugin may opt in to these aliases for its own fields.
export function allowedSecretKeysFor(platform: ConnectorPlatform, meta = platformMetaFor(platform)) {
  if (!meta) return [];
  const keys = new Set(meta.secretFields?.map((f) => f.key));
  if (meta.identityField) keys.add(meta.identityField);
  const legacySecrets = meta.legacyConfigSecrets ?? getConnectorContributionForPlatform(platform)?.connector?.legacyConfigSecrets ?? [];
  for (const key of legacySecrets) {
    if (meta.configFields?.some((f) => f.key === key)) keys.add(key);
  }
  return [...keys];
}

export function usesProviderApi(meta: ConnectorPlatformMeta) {
  return Boolean(meta.legacyFlatConfig || meta.hasConnectorUi || meta.isBuiltin);
}

function flatFields(meta: ConnectorPlatformMeta) {
  return usesProviderApi(meta) ? meta.configFields?.filter((f) => f.key !== meta.identityField) ?? [] : [];
}

function fieldSchema(field: ConnectorFieldSpec) {
  return {
    type: field.type === "boolean" || field.type === "number" ? field.type : "string",
    description: field.label,
    ...(field.type === "select" && field.options?.length ? { enum: field.options.map((o) => o.value) } : {}),
  };
}

// Build fresh per-session schemas so disabling a plugin also removes its
// options from MCP. At dispatch the selected manifest validates the input.
export function connectorSchemas(catalog: readonly ConnectorPlatformMeta[] = BUILTIN_CONNECTOR_PLATFORM_CATALOG) {
  const platforms = catalog.map((p) => p.platform);
  const qr = catalog.filter((p) => p.supportsQrOnboarding).map((p) => p.platform);
  const fields = catalog.flatMap((p) => p.configFields ?? []);
  const keys = catalog.flatMap((meta) => allowedSecretKeysFor(meta.platform, meta));
  const properties = Object.fromEntries(fields.map((f) => [f.key, { type: fieldSchema(f).type, description: f.label }]));
  const qrProperties = Object.fromEntries(qr.flatMap((platform) =>
    Object.entries(qrSpec(platform)?.options ?? {}).map(([key, option]) => [key, { type: "string", ...option }])));
  const flatConfig = Object.fromEntries(catalog.flatMap(flatFields).map((field) => [field.key, fieldSchema(field)]));
  if (catalog.some((p) => usesProviderApi(p) && p.role === "feed")) {
    Object.assign(flatConfig, {
      keywords: { type: "array", items: { type: "string" } },
      pollIntervalSec: { type: "integer" },
    });
  }
  return {
    platforms,
    qr,
    qrProperties,
    flatConfig,
    bindable: catalog.filter((p) => !usesProviderApi(p) || p.role !== "account_bridge").map((p) => p.platform),
    config: { type: "object", properties, additionalProperties: false },
    secrets: { type: "object", properties: Object.fromEntries(keys.map((key) => [key, { type: "string" }])), additionalProperties: false },
  };
}

export function declaredConfig(meta: ConnectorPlatformMeta | undefined, value: unknown) {
  if (!meta) return {};
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("连接配置必须是对象。");
  const config: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const field = meta.configFields?.find((f) => f.key === key);
    if (!field || ["__proto__", "constructor", "prototype"].includes(key)) throw new Error("该连接未声明此配置字段。");
    const expected = ["boolean", "number"].includes(field.type) ? field.type : "string";
    if (typeof v !== expected || (typeof v === "number" && !Number.isFinite(v)) ||
        (field.type === "select" && !field.options?.some((o) => v === o.value))) throw new Error("连接配置值无效。");
    config[key] = v;
  }
  return config;
}

export interface BundledQrInput extends BundledQrOptions {
  agentId?: string;
  platform: ConnectorPlatform;
  config?: Record<string, unknown>;
}

export function normalizeQrOptions(input: Record<string, unknown>): BundledQrOptions {
  const fields = qrSpec(input.platform)?.options ?? {};
  return Object.fromEntries(Object.entries(fields).map(([key, option]) => {
    const value = input[key];
    return [key, typeof value === "string" && option.enum.includes(value) ? value : option.default];
  }));
}

export function parseQrInput(input: Record<string, unknown>, catalog: readonly ConnectorPlatformMeta[] = BUILTIN_CONNECTOR_PLATFORM_CATALOG): BundledQrInput {
  const provider = catalog.find((p) => p.platform === input.platform && p.supportsQrOnboarding);
  if (!provider) throw new Error("该平台未安装、已停用或不支持扫码接入。");
  return {
    platform: provider.platform,
    ...normalizeQrOptions(input),
    ...(input.config ? { config: declaredConfig(provider, input.config) } : {}),
  };
}

export const qrDescription = "Run QR onboarding for an installed connector. `action='begin'` starts a NEW connection for a declared platform. Never use onboarding to request document access for an existing account. Use only tools authorized in this session. `action='poll'` (space retries >=5-10s) saves & starts the binding.";

export function qrCardFields(input: BundledQrInput, agentName: string) {
  return renderDeclaredQrCardFields(input.platform, normalizeQrOptions(input), agentName) ?? {
    title: `扫码接入${platformDisplayName(input.platform)}`,
    description: `请用对应客户端扫码，确认后将连接绑定到「${agentName}」。`,
  };
}

// Legacy top-level inputs remain supported for the matching platform only.
// Marketplace connectors continue to use their manifest's nested config.
export function connectorConfig(
  args: Record<string, unknown>,
  cleanSecrets: ConnectorSecretPayload,
  platform = connectorLinkPlatform(args.platform),
): NonNullable<PartnerConnectorUpsertInput["config"]> {
  const info = platform ? getConnectorContributionForPlatform(platform) : undefined;
  if (!info?.meta) return {};
  const meta = info.meta;
  const legacySecrets = meta.legacyConfigSecrets ?? info.connector?.legacyConfigSecrets ?? [];
  const out: Record<string, unknown> = {};
  for (const field of flatFields(meta)) {
    const key = field.key;
    const alias = legacySecrets.includes(key) ? cleanSecrets[key] : undefined;
    const raw = alias ?? args[key];
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (value == null || value === "") continue;
    if (field.type === "select" && !field.options?.some((o) => o.value === value)) continue;
    Object.assign(out, declaredConfig(meta, { [key]: value }));
  }
  if (meta.role === "feed") {
    if (Array.isArray(args.keywords)) out.keywords = args.keywords.map((s) => String(s).trim()).filter(Boolean);
    if (typeof args.pollIntervalSec === "number" && Number.isFinite(args.pollIntervalSec)) {
      out.pollIntervalSec = Math.max(30, Math.floor(args.pollIntervalSec));
    }
  }
  return out;
}

export function externalAppId(platform: ConnectorPlatform, secrets: ConnectorSecretPayload) {
  const field = platformMetaFor(platform)?.identityField;
  return field ? secrets[field]?.trim() || undefined : undefined;
}

export function defaultConnectorScope(platform: ConnectorPlatform): PartnerConnectorUpsertInput["scope"] {
  const meta = platformMetaFor(platform);
  return {
    allowDm: true,
    dmPolicy: "owner_only",
    groupPolicy: meta?.supportsGroups ? "mention_only" : "disabled",
    ...(meta?.role === "im_chat" ? { typingReaction: true } : {}),
  };
}

export function connectorLinkPlatform(platform: unknown): ConnectorPlatform | undefined {
  return typeof platform === "string" && isValidConnectorPlatformId(platform) ? platform : undefined;
}

// Only for existing clients that predate the platform catalog.
export function legacyConnectorDefaults(input: PlatformEndpointUpsertInput) {
  const meta = platformMetaFor(input.platform);
  return {
    identityKind: input.config?.useRssFallback ? "feed_public" as const : meta?.identities?.[0] ?? "bot" as const,
    externalAppId: input.secrets ? externalAppId(input.platform, input.secrets) : undefined,
  };
}
