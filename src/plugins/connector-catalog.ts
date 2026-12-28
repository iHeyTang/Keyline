import type { ConnectorPlatformMeta } from "../../packages/agent/connectors/types.ts";
import type { ConnectorPlatform } from "../../packages/agent/protocol.ts";
import type { tr } from "../shared/i18n";
import { provider, providers, providerCatalog, message, onProviderChange } from "./provider-ui";
export {accountPlugin} from "./connectors";

export const sharesAccountBridge = (platform:string) => provider(platform)?.ui.endpoint?.shareBridge;
export let defaultSettingsPlatform: ConnectorPlatform;
export let defaultPartnerPlatform: ConnectorPlatform;
export let PLATFORM_LOGOS: Record<string,string> = {};
onProviderChange(() => {
  defaultSettingsPlatform = providerCatalog("settings")[0]?.platform ?? "" as ConnectorPlatform;
  defaultPartnerPlatform = providerCatalog("partner")[0]?.platform ?? "" as ConnectorPlatform;
  PLATFORM_LOGOS = Object.fromEntries(providers().filter(p=>p.iconDataUrl).map(p=>[p.platform,p.iconDataUrl!]));
});
export const getPlatformLabels = (t: typeof tr):Record<string,string> =>
  Object.fromEntries(providers().map(p=>[p.platform,message(p.ui.settings.name,t)]));
export const getPlatformShortLabels = (t: typeof tr):Record<string,string> =>
  ({desktop:t("本机","Local"),...Object.fromEntries(providers().map(p=>[p.platform,message(p.ui.name,t)]))});

export interface PlatformCatalogItem {
  platform: ConnectorPlatform;
  name: string;
  category: string;
  tagline: string;
  capabilities: readonly string[];
}

// Old hosts reported the same platform IDs as built-ins. A packaged provider
// owns its own tile and must not also appear as a generic ext: connector.
export function usesProviderUi(meta?: ConnectorPlatformMeta) {
  return Boolean(meta?.hasConnectorUi || meta?.isBuiltin || provider(meta?.platform ?? "")?.ui);
}
// A provider can also publish generic fields for older hosts. Render and
// serialize one credential source, giving the current package UI priority.
export function usesGenericFields(platform: ConnectorPlatform, meta?: ConnectorPlatformMeta) {
  return !provider(platform)?.ui.endpoint &&
    Boolean(platform.startsWith("ext:") || meta?.configFields || meta?.secretFields);
}
export function pluginVersionLabel(meta: ConnectorPlatformMeta | undefined, t: typeof tr) {
  if (!meta || (meta.isBuiltin && !meta.hasConnectorUi && !meta.pluginSlug)) return "";
  const version = meta.pluginVersion?.trim().replace(/^v(?=\d)/i, "");
  return version ? t(" · 插件 v{version}", " · Plugin v{version}", {version}) : t(" · 插件", " · Plugin");
}
export function mergePlatformCatalog(
  declared: readonly PlatformCatalogItem[],
  metadata: readonly ConnectorPlatformMeta[],
  t: typeof tr,
  extensionTile?: (meta: ConnectorPlatformMeta) => PlatformCatalogItem | undefined,
): PlatformCatalogItem[] {
  const items = new Map(declared.map(tile => [tile.platform, tile]));
  for (const meta of metadata) {
    if (items.has(meta.platform) || usesProviderUi(meta)) continue;
    const tile = extensionTile ? extensionTile(meta) : {
      platform: meta.platform,
      name: meta.name,
      category: meta.category || t("连接器插件", "Connector Plugin"),
      tagline: meta.tagline,
      capabilities: meta.capabilities,
    };
    if (tile) items.set(tile.platform, tile);
  }
  return [...items.values()];
}

function tiles(t: typeof tr, slot:"settings"|"partner"):PlatformCatalogItem[] {
  return providerCatalog(slot).map(({platform,ui})=>{
    const tile = ui[slot]!;
    return {platform,name:message(tile.name,t),category:message(tile.category,t),tagline:message(tile.tagline,t),
      capabilities:tile.capabilities.map(label=>message(label,t))};
  });
}
export const getPlatformCatalog = (t:typeof tr) => tiles(t,"settings");
export const getPartnerCatalog = (t:typeof tr) => tiles(t,"partner");
export const settingsDescription = (t:typeof tr) => t(
  "在这里管理已启用插件的账号与机器人。可为同一平台添加多个账号，接入我的伙伴并在「外部消息」中统一收发。",
  "Manage accounts and bots from enabled plugins. Add multiple accounts per service and connect them to your Partner via External Messages.",
);
export const connectionLabelExample = (t:typeof tr) => t("例如，个人账号或公司机器人","Personal account or work bot");
export function directMessageScanHint(t:typeof tr,platform:string) {
  const hint=provider(platform)?.ui.qr?.directMessageHint;
  return hint ? message(hint,t) : t("请使用相应客户端扫码确认","Scan and confirm in your client");
}
