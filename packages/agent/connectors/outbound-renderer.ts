import { getDynamicPlatformMetadata, isExternalConnectorPlatform, type ConnectorPlatform } from "./types.ts";
import { BUILTIN_CONNECTOR_PLATFORM_CATALOG } from "./plugins/bundled-catalog.ts";

// Stable imports for previously bundled connector implementations.
export { chunkText } from "./chunk-text.ts";
export * from "./plugins/bundled-payloads.ts";

export function platformDisplayName(platform: ConnectorPlatform): string {
  const metadata = getDynamicPlatformMetadata(platform) ?? BUILTIN_CONNECTOR_PLATFORM_CATALOG.find(p => p.platform === platform);
  return metadata?.shortName || metadata?.name || (isExternalConnectorPlatform(platform) ? platform.slice(4) : String(platform));
}
