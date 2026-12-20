import { BUILTIN_CONNECTOR_PLATFORM_CATALOG, legacyChannelNames } from "./plugins/bundled-catalog.ts";
import { getDynamicPlatformMetadata, type ConnectorPlatform, type PartnerConnectorRecord } from "./types.ts";

const bundled = new Map(BUILTIN_CONNECTOR_PLATFORM_CATALOG.map(meta => [meta.platform, meta]));
export function pushInfo(platform: ConnectorPlatform) {
  const local = bundled.get(platform);
  const dynamic = getDynamicPlatformMetadata(platform);
  const slug = platform.replace(/^ext:(?:keyline-connector-)?/, "");
  const label = local?.shortName ?? dynamic?.shortName ?? slug;
  const aliases = [slug, label, dynamic?.name?.split(/[（(]/)[0], ...local?.pushAliases ?? [], ...legacyChannelNames[platform] ?? []]
    .filter((s): s is string => Boolean(s && s.trim().length > 1 && s.length <= 64));
  return { label, aliases, defaultTarget: local?.defaultPushTarget,
    allowed: local ? !!local.canSendProactive : dynamic ? dynamic.role === "im_chat" && dynamic.canSendProactive !== false : platform.startsWith("ext:") };
}

export function availablePushConnection(record: PartnerConnectorRecord) {
  return record.endpoint.enabled !== false && record.endpoint.status !== "disabled" &&
    record.binding.enabled && record.binding.outboundPolicy !== "read_only" && pushInfo(record.endpoint.platform).allowed;
}

// Longest explicit name wins. Never choose between two active providers sharing a name.
export function pushDirectory(connectors: readonly PartnerConnectorRecord[]) {
  const ids = new Set<ConnectorPlatform>([...bundled.keys(), ...connectors.map(c => c.endpoint.platform)]);
  const labels = new Map<string,ConnectorPlatform[]>();
  for (const id of ids) {
    const info = pushInfo(id);
    if (!info.allowed) continue;
    for (const name of new Set(info.aliases.map(s => s.toLowerCase().trim()))) {
      labels.set(name, [...labels.get(name) ?? [], id]);
    }
  }
  const names = [...labels.keys()].sort((a,b) => b.length-a.length);
  const pattern = names.map(s => s.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|");
  const regex = new RegExp(pattern, "iu");
  return {
    pattern,
    resolve(text:string) {
      const name = regex.exec(text)?.[0].toLowerCase();
      const matches = name ? labels.get(name) ?? [] : [];
      const enabled = matches.filter(id => connectors.some(c => c.endpoint.platform === id && availablePushConnection(c)));
      return { platform: enabled[0] ?? matches[0], ambiguous: enabled.length > 1 };
    },
  };
}
