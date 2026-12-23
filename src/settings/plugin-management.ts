import type { ConnectorPlatform, KeylinePluginRecord } from "../../packages/agent/protocol.ts";
import type { InstalledTemplateRecord } from "../../packages/agent/template-pack.ts";
import type {
  MarketplaceCatalogItem,
  MarketplaceCatalogListResult,
  SpaceTemplateUpdateAvailable,
} from "../../packages/agent/template-marketplace-client.ts";
import { matchesPluginAcquisition } from "../../packages/agent/plugins/acquisition.ts";
import { resolvePluginVersionState } from "../panels/plugin-version-state.ts";

type PluginRpc = <T>(method: string, args?: Record<string, unknown>) => Promise<T>;
export type PluginUpdate = { slug: string; templateId: string; version: string; spaceId?: string };
const catalogLimit = 100;

// The marketplace slug may differ from the installed plugin slug. A later
// bundle, local import, or team install supersedes an older public source.
export async function checkPluginUpdates(plugins: KeylinePluginRecord[], rpc: PluginRpc) {
  const updates = new Map<string, PluginUpdate>();
  const { records } = await rpc<{ records: InstalledTemplateRecord[] }>("marketplace_installed_list");
  const sources = new Map<string, InstalledTemplateRecord>();
  for (const record of records) {
    for (const slug of record.entityIds.plugins ?? []) {
      const previous = sources.get(slug);
      if (!previous || previous.installedAt < record.installedAt) sources.set(slug, record);
    }
  }
  const installed = plugins.flatMap(plugin => {
    const source = sources.get(plugin.slug);
    if (!source || source.source !== "cloud" || source.templateKind !== "plugin"
      || !source.templateId || !source.originServerUrl || !source.templateSlug
      || !matchesPluginAcquisition(source, plugin)) return [];
    return [{ plugin, source }];
  });
  const publicPlugins = installed.filter(({ source }) => source.originScope === "public" && !source.originSpaceId);
  const teamPlugins = installed.filter(({ source }) => source.originScope === "space" && source.originSpaceId);
  const [catalog, team] = await Promise.all([
    publicPlugins.length
      ? rpc<MarketplaceCatalogListResult>("marketplace_catalog_list", { kind: "plugin", limit: catalogLimit }).catch(() => null)
      : null,
    teamPlugins.length
      ? rpc<{ updates: SpaceTemplateUpdateAvailable[]; detachedSpaceIds: string[] }>("marketplace_check_updates").catch(() => null)
      : null,
  ]);
  let failed = (publicPlugins.length > 0 && !catalog?.cloudReachable) || (teamPlugins.length > 0 && !team);
  if (catalog?.cloudReachable) {
    for (const { plugin, source } of publicPlugins) {
      if (source.originServerUrl?.replace(/\/+$/, "") !== catalog.serverUrl.replace(/\/+$/, "")) continue;
      let item = catalog.items.find(item => item.slug === source.templateSlug);
      // A popular-items page is capped by the server. Look up older listings
      // by their original public slug only when that page may be incomplete.
      if (!item && catalog.items.length >= catalogLimit) {
        const result = await rpc<{ template: MarketplaceCatalogItem }>("marketplace_template_detail", {
          slug: source.templateSlug,
        }).catch(() => null);
        if (!result) failed = true;
        item = result?.template;
      }
      if (item?.source !== "cloud" || item.id !== source.templateId || item.slug !== source.templateSlug
        || item.kind !== "plugin" || item.visibility !== "public"
        || item.spaceId || item.moderationStatus !== "approved") continue;
      if (resolvePluginVersionState(item.version, plugin.manifest.version) === "upgrade") {
        updates.set(plugin.slug, { slug: item.slug, templateId: item.id, version: item.version });
      }
    }
  }
  // The host filters team records by their origin server before querying each space.
  if (team) {
    for (const { plugin, source } of teamPlugins) {
      const item = team.updates.find(item => item.spaceId === source.originSpaceId && item.kind === "plugin"
        && item.templateId === source.templateId && item.slug === source.templateSlug);
      if (!item || team.detachedSpaceIds.includes(item.spaceId)
        || (item.installedVersion && item.installedVersion !== source.version)
        || (item.installedSha256 && item.installedSha256 !== source.packSha256)) continue;
      if (resolvePluginVersionState(item.latestVersion, plugin.manifest.version) === "upgrade") {
        updates.set(plugin.slug, { slug: item.slug, templateId: item.templateId, version: item.latestVersion, spaceId: item.spaceId });
      }
    }
  }
  return { updates, failed };
}

// A disabled provider is absent from the active catalogue. Its platform ID
// need not match its plugin slug, and ext: connectors can have multiple IDs.
export function connectorRecovery(platform: ConnectorPlatform, plugins?: KeylinePluginRecord[]) {
  if (!plugins) return { kind: "unknown" as const };
  const plugin = plugins.find(item =>
    item.connectorPlatforms?.some(id => id === platform)
    || item.manifest.contributes.connectors?.some(c => c.platformId === platform),
  );
  if (!plugin) return { kind: "missing" as const };
  return { kind: "installed" as const, slug: plugin.slug, enabled: plugin.enabled };
}
