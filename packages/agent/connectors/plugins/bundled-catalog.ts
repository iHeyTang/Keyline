import type { ConnectorPlatformMeta } from "../types.ts";
import {
  isDeclaredLegacyThreadReference,
  listRegisteredPlatformCatalog,
  observePluginExtensions,
} from "../../plugins/plugin-extensions.ts";

// Kept for callers that read the catalog of registered official/legacy platform IDs.
export const BUILTIN_CONNECTOR_PLATFORM_CATALOG: ConnectorPlatformMeta[] = [];
observePluginExtensions(() => {
  BUILTIN_CONNECTOR_PLATFORM_CATALOG.splice(
    0,
    Infinity,
    ...listRegisteredPlatformCatalog().filter((m) => !m.platform.startsWith("ext:")),
  );
});

export function legacyThreadReference(context?: Record<string, unknown>, id?: string): boolean {
  return isDeclaredLegacyThreadReference(context, id);
}
