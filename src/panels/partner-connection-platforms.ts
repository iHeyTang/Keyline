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
    const candidates = metadata.filter(meta => meta.pluginSlug === plugin.slug);
    // A single connector can share a row. Plugins that bundle multiple
    // platforms or MCP accounts keep an entry for their combined permissions.
    const platform = candidates.length === 1 && plugin.accounts.length > 0 &&
      plugin.accounts.every(account => account.connectorId)
      ? candidates[0].platform : undefined;
    if (platform) {
      forPlatform(platform).access = plugin;
    } else {
      const key = "plugin:" + plugin.slug;
      rows.set(key, { key, access: plugin, bindings: [] });
    }
  }
  return Array.from(rows.values());
}
