import { WEB_SEARCH_TOOL_NAME } from "./protocol.ts";

export { WEB_SEARCH_TOOL_NAME };
export const REFERENCE_READ = "reference_read";
export const HISTORY_SEARCH = "history_search";
export const MEMORY_SEARCH = "memory_search";
export const MEMORY_READ = "memory_read";
export const MEMORY_MANAGE = "memory_manage";
export const WEB_READ = "web_read";
export const EXTENSION_LIST = "extension_list";
export const EXTENSION_USE = "extension_use";
export const TOOL_CATALOG = "tool_catalog";
export const CAPABILITY_OVERVIEW = "capability_overview";
export const BUILTIN_NAMES = new Set([
  REFERENCE_READ, MEMORY_SEARCH, MEMORY_READ, MEMORY_MANAGE, WEB_SEARCH_TOOL_NAME, WEB_READ, EXTENSION_LIST, EXTENSION_USE,
  TOOL_CATALOG, HISTORY_SEARCH, CAPABILITY_OVERVIEW,
]);

const legacyNames = new Map([
  ["keyline_read_reference", REFERENCE_READ], ["keyline_list_memory", MEMORY_READ],
  ["keyline_manage_memory", MEMORY_MANAGE], ["keyline_web_search", WEB_SEARCH_TOOL_NAME],
  ["keyline_read_web_page", WEB_READ],
]);

export function canonicalToolName(name: string) {
  return legacyNames.get(name) ?? name;
}

export const WEB_SEARCH_HISTORY_NAMES = [WEB_SEARCH_TOOL_NAME, "keyline_web_search"] as const;
