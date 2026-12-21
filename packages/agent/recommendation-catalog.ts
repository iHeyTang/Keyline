import type { MarketplaceCatalogItem } from "./template-marketplace-client.ts";
import type { MaterialInput } from "./material-input.ts";
import type { ToolRegistryRecord } from "./protocol.ts";
import type { InstalledTemplateRecord } from "./template-pack.ts";

export type RecommendationListing = Pick<MarketplaceCatalogItem,
  "id" | "slug" | "kind" | "title" | "summary" | "tags" | "category" | "counts" | "official" | "authorName" | "version"
> & Partial<Pick<MarketplaceCatalogItem, "visibility" | "moderationStatus" | "spaceId">> & {
  localKitId?: string;
  materialInput?: MaterialInput;
  keywords?: string[];
  recommendation?: { intents: string[]; exclude?: string[] };
};

export function officialKitArchive(_id: unknown): never {
  throw new Error("请从广场获取套装，或导入已有安装包。");
}

// Keep disabled or deliberately hidden tools out of acquisition prompts too.
// A receipt alone does not mean its resources still exist.
export function availableListings(
  tools: Pick<ToolRegistryRecord, "id" | "slug">[],
  partners: { id: string }[],
  receipts: InstalledTemplateRecord[],
  publicItems: MarketplaceCatalogItem[],
): RecommendationListing[] {
  const ids = new Set(tools.map(t => t.id));
  const agentIds = new Set(partners.map(a => a.id));
  const slugs = new Set(tools.map(t => t.slug));
  const installed = receipts.filter(r => r.entityIds.tools.some(id => ids.has(id))
    || (!r.entityIds.tools.length && r.entityIds.partners.some(id => agentIds.has(id))));
  const result: RecommendationListing[] = [];
  for (const item of publicItems) {
    if (!item.official || item.visibility !== "public" || item.moderationStatus !== "approved"
      || item.spaceId || !["partner", "bundle", "tool"].includes(item.kind)
      || slugs.has(item.slug)
      || installed.some(r => r.templateId === item.id || r.templateSlug === item.slug)) continue;
    const { id, slug, kind, title, summary, tags, category, counts, official, authorName, version, visibility, moderationStatus } = item;
    result.push({ id, slug, kind, title, summary, tags, category, counts, official, authorName, version, visibility, moderationStatus });
  }
  return result;
}
