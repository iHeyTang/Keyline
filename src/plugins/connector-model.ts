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
