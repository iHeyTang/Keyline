import type {
  ConnectorPlatform, ConnectorPlatformMeta, PartnerConnectorRecord,
} from "../../packages/agent/protocol.ts";
import type { CapabilityPlugin } from "../../packages/agent/plugins/capability-types.ts";
import type { PlatformCatalogItem } from "../plugins/connector-catalog";

interface PartnerPlatformRow {
  key: string;
  platform?: ConnectorPlatform;
  channel?: PlatformCatalogItem;
  access?: CapabilityPlugin;
  bindings: PartnerConnectorRecord[];
}

/** Join platform entries by their declared connector, never by translated names. */
export function partnerPlatformRows(
  channels: readonly PlatformCatalogItem[],
  metadata: readonly ConnectorPlatformMeta[],
  bindings: readonly PartnerConnectorRecord[],
  access: readonly CapabilityPlugin[],
): PartnerPlatformRow[] {
  const rows = new Map<string, PartnerPlatformRow>();
  const forPlatform = (platform: ConnectorPlatform) => {
    const key = "platform:" + platform;
    let row = rows.get(key);
    if (!row) {
      row = { key, platform, bindings: [] };
      rows.set(key, row);
    }
    return row;
  };
  for (const channel of channels) forPlatform(channel.platform).channel = channel;
  for (const binding of bindings) forPlatform(binding.endpoint.platform).bindings.push(binding);
  for (const plugin of access) {
    const connectorIds = new Set(plugin.accounts.map(account => account.connectorId));
    const connectorId = connectorIds.size === 1 ? plugin.accounts[0]?.connectorId : undefined;
    if (connectorId) {
      const candidates = metadata.filter(meta => meta.pluginSlug === plugin.slug);
      // Built-in grants can keep their historical namespace after the provider
      // is moved into a plugin. Their canonical connector ID stays the same.
      const declared = metadata.find(meta =>
        meta.platform === connectorId || meta.platform === "ext:" + plugin.slug + ":" + connectorId);
      const platform = declared?.platform ?? channels.find(item => item.platform === connectorId)?.platform
        ?? (candidates.length === 1 ? candidates[0].platform : undefined);
      if (platform) {
        const row = forPlatform(platform);
        if (!row.access) {
          row.access = plugin;
          continue;
        }
      }
    }
    const key = "plugin:" + plugin.slug;
    rows.set(key, { key, access: plugin, bindings: [] });
  }
  return Array.from(rows.values());
}
