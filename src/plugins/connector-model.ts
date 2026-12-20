import { feishuConnection } from "./feishu/connection.ts";

// Only bundled extensions may map a QR card to privileged workspace RPCs.
// Values provided by user messages are never used as method names.
export const connectorModels = [feishuConnection];
export const connectorModel = (platform?: string) => connectorModels.find(plugin => plugin.platform === platform);
export type PluginQrCard = Partial<ReturnType<(typeof connectorModels)[number]["regionArgs"]>>;
export type PluginQrFlow = (typeof connectorModels)[number]["qrFlow"];
export type PluginQrPlatform = (typeof connectorModels)[number]["platform"];

export function parsePluginQr(type: string, flow?: string, platform?: string) {
  const plugin = connectorModels.find(p => type === p.legacyQrAlias || flow === p.qrFlow);
  if (plugin && platform && plugin.platform !== platform) return null;
  return plugin ? { platform: plugin.platform, flow: plugin.qrFlow } : undefined;
}

import { BUILTIN_CONNECTOR_PLATFORM_CATALOG } from "../../packages/agent/connectors/plugins/bundled-catalog.ts";
import { isExternalConnectorPlatform } from "../../packages/agent/connectors/types.ts";

export function onboardingPlatform(id?: string) {
  if (!id) return null;
  if (isExternalConnectorPlatform(id)) return id;
  return BUILTIN_CONNECTOR_PLATFORM_CATALOG.find(p => p.platform === id && p.supportsQrOnboarding)?.platform ?? null;
}

export const qrPresentation = (id: string) => {
  const fast = BUILTIN_CONNECTOR_PLATFORM_CATALOG.find(m => m.platform === id)?.shortQrPoll;
  return { browser: !fast, initialDelay: fast ? 400 : 1800, pollDelay: fast ? 1000 : undefined };
};
