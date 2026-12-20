import { BUILTIN_CONNECTOR_PLATFORM_CATALOG } from "./plugins/bundled-catalog.ts";
export { BUILTIN_CONNECTOR_PLATFORM_CATALOG };
import type { KeylinePluginManifest } from "../plugins/types.ts";
import {
  getDynamicPlatformMetadata,
  isExternalConnectorPlatform,
  type BuiltinConnectorPlatform,
  type ConnectorPlatform,
  type ConnectorPlatformMeta,
  type ConnectorSidecarSource,
  type ExternalConnectorPlatform,
  type PluginConnectorContribution,
} from "./types.ts";

const BUILTIN_CATALOG_BY_PLATFORM = new Map<BuiltinConnectorPlatform, ConnectorPlatformMeta>(
  BUILTIN_CONNECTOR_PLATFORM_CATALOG.map((item) => [item.platform as BuiltinConnectorPlatform, item]),
);

export function getBuiltinPlatformMeta(platform: BuiltinConnectorPlatform): ConnectorPlatformMeta {
  return BUILTIN_CATALOG_BY_PLATFORM.get(platform)!;
}

export function buildExternalPlatformMeta(
  manifest: KeylinePluginManifest,
  connector: PluginConnectorContribution,
  platform: ExternalConnectorPlatform,
  iconDataUrl?: string,
  sidecarInstalled?: boolean,
  sidecarSource?: ConnectorSidecarSource,
): ConnectorPlatformMeta {
  const caps = connector.capabilities;
  const supportsQrOnboarding = Boolean(caps.supportsQrOnboarding);
  const supportsGroups = Boolean(caps.supportsGroups);
  const supportsRemoteApproval = caps.supportsRemoteApproval ?? (connector.role === "im_chat" && caps.outbound.canReply);
  const sidecarSpec = manifest.runtime.sidecar;
  const supportsSidecar = Boolean(sidecarSpec);

  const badges: string[] = [];
  if (supportsQrOnboarding) badges.push("扫码接入");
  if (supportsGroups) badges.push("私聊 / 群聊");
  else if (connector.role === "im_chat") badges.push("私聊对话");
  if (supportsRemoteApproval) badges.push("远程拍板");
  if (supportsSidecar) badges.push("支持托管服务");
  if (badges.length === 0) {
    badges.push(caps.ingestion.includes("push_ws") ? "长连接" : "定时拉取");
  }

  return {
    platform,
    name: manifest.name,
    shortName: manifest.shortName?.trim() || manifest.name,
    category: manifest.category || "能力插件",
    tagline: manifest.tagline,
    capabilities: badges.slice(0, 4),
    role: connector.role,
    canSendProactive: connector.role === "im_chat" && caps.outbound.canSendProactive,
    identities: caps.identities,
    isBuiltin: false,
    ...(iconDataUrl ? { iconDataUrl } : {}),
    supportsQrOnboarding,
    supportsRemoteApproval,
    supportsGroups,
    supportsSidecar,
    ...(sidecarSpec ? { sidecarCommand: sidecarSpec.command } : {}),
    ...(sidecarSpec?.toggleConfigKey ? { sidecarToggleConfigKey: sidecarSpec.toggleConfigKey } : {}),
    ...(typeof sidecarInstalled === "boolean" ? { sidecarInstalled } : {}),
    ...(sidecarSource ? { sidecarSource } : {}),
    ...(sidecarSpec?.install ? {
      sidecarInstall: {
        command: sidecarSpec.command,
        manager: sidecarSpec.install.manager,
        packageName: sidecarSpec.install.packageName,
        ...(sidecarSpec.install.description ? { description: sidecarSpec.install.description } : {}),
      },
    } : {}),
    riskLevel: manifest.riskLevel,
    ...(manifest.riskNotice ? { riskNotice: manifest.riskNotice } : {}),
    pluginSlug: manifest.slug,
    pluginVersion: manifest.version,
    ...(manifest.author ? { pluginAuthor: manifest.author } : {}),
    ...(connector.configFields ? { configFields: connector.configFields } : {}),
    ...(connector.secretFields ? { secretFields: connector.secretFields } : {}),
    ...(connector.defaultPolicies ? { defaultPolicies: connector.defaultPolicies } : {}),
  };
}

export function fallbackExternalPlatformLabel(platform: ConnectorPlatform): string {
  const dynamic = getDynamicPlatformMetadata(platform);
  if (dynamic) return dynamic.shortName || dynamic.name;
  if (isExternalConnectorPlatform(platform)) {
    return platform.slice(4);
  }
  return platform;
}
