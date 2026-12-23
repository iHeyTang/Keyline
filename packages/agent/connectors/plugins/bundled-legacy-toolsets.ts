import {
  declaredWantsBrowserForUrl,
  getDeclaredLegacyAliases,
  getDeclaredLegacyToolsets,
  normalizeDeclaredLegacyTool,
  observePluginExtensions,
  type DeclaredLegacyToolset,
} from "../../plugins/plugin-extensions.ts";

export const bundledLegacyToolsets: Record<string, DeclaredLegacyToolset> = Object.create(null);
export const bundledLegacyAliases: Record<string, string> = Object.create(null);

observePluginExtensions(() => {
  for (const obj of [bundledLegacyToolsets, bundledLegacyAliases]) {
    for (const k of Object.keys(obj)) delete obj[k];
  }
  Object.assign(bundledLegacyToolsets, getDeclaredLegacyToolsets());
  Object.assign(bundledLegacyAliases, getDeclaredLegacyAliases());
});

export function normalizeLegacyConnectorTool(
  name: string,
  args: Record<string, unknown>,
): { handlerToolName: string; handlerArgs: Record<string, unknown> } | undefined {
  return normalizeDeclaredLegacyTool(name, args);
}

export const wantsBrowserForUrl = (url: string): boolean => declaredWantsBrowserForUrl(url);
