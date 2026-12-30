import { matchesPluginAcquisition } from "../../packages/agent/plugins/acquisition.ts";
import type { KeylinePluginRecord } from "../../packages/agent/plugins/types.ts";
import type { InstalledTemplateRecord, InstallKpackResult, KpackCounts } from "../../packages/agent/template-pack.ts";
import type { MarketplaceCatalogItem } from "../../packages/agent/template-marketplace-client.ts";

export type ResourceKind = "partner" | "playbook" | "skill" | "tool" | "plugin" | "automation";
export type ResourceTarget = { kind: ResourceKind; id: string };
export type ManagedResource = ResourceTarget & {
  name: string;
  enabled?: boolean;
  version?: string;
};

type Named = { id: string; name: string; enabled?: boolean; version?: string };
type Titled = { id: string; title: string; enabled?: boolean; version?: string };
export interface WorkspaceResources {
  partners: readonly Named[];
  playbooks: readonly Titled[];
  skills: readonly Named[];
  tools: readonly Titled[];
  automations: readonly Titled[];
  plugins: readonly { slug: string; name: string; enabled?: boolean; version?: string }[];
}

const collections = {
  partners: "partner", playbooks: "playbook", skills: "skill",
  tools: "tool", automations: "automation", plugins: "plugin",
} as const;
const keys = Object.keys(collections) as (keyof typeof collections)[];

export function resourcesFrom(items: WorkspaceResources): ManagedResource[] {
  return keys.flatMap(key => (items[key] ?? []).map(item => ({
    kind: collections[key],
    id: "id" in item ? item.id : item.slug,
    name: "name" in item ? item.name : item.title,
    ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
    ...(typeof item.version === "string" && item.version ? { version: item.version } : {}),
  })));
}

export function createdResources(result: InstallKpackResult) {
  return resourcesFrom(result.created);
}

export function indexResources(items: WorkspaceResources, installedPlugins: KeylinePluginRecord[]) {
  return {
    resources: new Map(resourcesFrom(items).map(item => [item.kind + ":" + item.id, item])),
    plugins: new Map(installedPlugins.map(plugin => [plugin.slug, plugin])),
  };
}

export function recordResources(record: InstalledTemplateRecord, index: ReturnType<typeof indexResources>) {
  // A repeat Remix can create new local IDs. Keep prior copies reachable without
  // including them in a new share of the latest acquisition.
  const resolve = (ids: InstalledTemplateRecord["entityIds"]) => keys.flatMap(key =>
    (ids[key] ?? []).flatMap(id => {
      if (key === "plugins") {
        const plugin = index.plugins.get(id);
        if (!plugin || !matchesPluginAcquisition(record, plugin)) return [];
      }
      return index.resources.get(collections[key] + ":" + id) ?? [];
    }));
  const latest = resolve(record.entityIds);
  const previous = record.previousEntityIds ? resolve(record.previousEntityIds) : [];
  const live = [...new Set([...latest, ...previous])];
  // A local reimport can replace a plugin without removing its old receipt.
  // Keep that management shortcut separate from the resources eligible for Remix.
  const slugs = record.entityIds.plugins;
  const localPlugin = !live.length && record.templateKind === "plugin" && slugs?.length === 1
    ? index.resources.get("plugin:" + slugs[0])
    : undefined;
  return { latest, live, localPlugin };
}

export function isCurrentSource(record: InstalledTemplateRecord, serverUrl?: string) {
  return record.source === "cloud" && (!record.originServerUrl ||
    record.originServerUrl.replace(/\/+$/, "") === serverUrl?.replace(/\/+$/, ""));
}

export function catalogResources(
  item: MarketplaceCatalogItem,
  records: InstalledTemplateRecord[],
  index: ReturnType<typeof indexResources>,
  serverUrl?: string,
) {
  const record = records.find(rec => isCurrentSource(rec, serverUrl)
    && (rec.originSpaceId ?? "") === (item.spaceId ?? "")
    && (rec.originScope === "space") === Boolean(item.spaceId)
    && (rec.templateId ? rec.templateId === item.id : rec.templateSlug === item.slug));
  if (record) return recordResources(record, index);
  // Public listings default to the package slug. An exact match only links to
  // local settings. Official picks are editorial and do not establish origin.
  const localPlugin = item.kind === "plugin" && !item.spaceId
    ? index.resources.get("plugin:" + item.slug)
    : undefined;
  return { live: [], localPlugin };
}

export function shareFromRecord(record: InstalledTemplateRecord, resources: ManagedResource[]) {
  const ids = (kind: ResourceKind) => resources.filter(r => r.kind === kind).map(r => r.id);
  const start = record.start;
  return {
    ...(start && ids(start.kind).includes(start.key) ? { start } : {}),
    agentIds: ids("partner"), playbookIds: ids("playbook"), skillIds: ids("skill"),
    toolIds: ids("tool"), scheduleIds: ids("automation"), pluginSlugs: ids("plugin"),
    remixedFrom: {
      slug: record.templateSlug, title: record.templateTitle,
      authorName: record.authorName, version: record.version,
    },
  };
}

// Automations are shipped inside bundles. "automation" is only a UI filter.
export function filterCatalog(items: MarketplaceCatalogItem[], kind: string) {
  return kind === "automation" ? items.filter(item => item.counts.automations > 0) : items;
}

export function recordCounts(record: InstalledTemplateRecord): KpackCounts {
  const { partners, playbooks, skills, tools, automations, plugins } = record.entityIds;
  return {
    partners: partners?.length ?? 0, playbooks: playbooks?.length ?? 0, skills: skills?.length ?? 0,
    tools: tools?.length ?? 0, automations: automations?.length ?? 0, plugins: plugins?.length ?? 0,
  };
}
