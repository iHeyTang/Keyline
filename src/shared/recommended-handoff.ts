import { MAX_TOOL_FILES, type MaterialInput } from "../../packages/agent/material-input.ts";
import type { RecommendationListing } from "../../packages/agent/recommendation-catalog.ts";
import type { InstallContinuation } from "./install-continuation.ts";
import type { MaterialItem } from "./tool-materials.ts";
import { toolReturnRoute } from "./tool-return.ts";

/** Unknown formats must still pass through the installation preview before delivery. */
export function candidateInput(listing: RecommendationListing, items: readonly MaterialItem[]): MaterialInput {
  return listing.materialInput ?? {
    extensions: items.flatMap(i => /\.([a-z0-9_-]+)$/i.exec(i.name)?.[1]?.toLowerCase() ?? ""),
    acceptsText: true, maxFiles: MAX_TOOL_FILES,
  };
}

export function installationHandoff(
  listing: RecommendationListing, question: string, materials: InstallContinuation["materials"],
  returnOrgId: string, returnScope?: string,
): InstallContinuation {
  return {
    ...(listing.localKitId ? { localKitId: listing.localKitId }
      : { slug: listing.slug, expectedTemplateId: listing.id, ...(listing.spaceId ? { spaceId: listing.spaceId } : {}) }),
    question, materials, returnOrgId, ...(toolReturnRoute(returnScope) ? { returnScope } : {}),
  };
}
