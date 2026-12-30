import type { InstalledTemplateRecord } from "../../packages/agent/template-pack.ts";
import type {
  MarketplaceCatalogItem,
  MarketplaceLibraryAvailability,
  MarketplaceLibraryItem,
  SpaceTemplateUpdateAvailable,
} from "../../packages/agent/template-marketplace-client.ts";
import { compareSemver } from "../../packages/agent/version-compat.ts";
import {
  catalogResources,
  isCurrentSource,
  recordResources,
  type ManagedResource,
  type indexResources,
} from "./marketplace-resources.ts";

export type MarketplaceOwnershipState = "not_acquired" | "acquired";
export type MarketplaceDeviceInstallState = "unknown_offline" | "not_installed" | "installed";
export type MarketplaceUpdateState = "up_to_date" | "update_available" | "local_newer" | "unknown";
export type MarketplaceEnabledState = "enabled" | "disabled" | "partial" | "n_a";

export type MarketplacePrimaryAction =
  | "get"
  | "cloud_install"
  | "update"
  | "enable"
  | "manage"
  | "add_to_library"
  | "readonly_not_installed"
  | "offline";

export type LibraryFilterKey = "all" | "installed" | "not_installed" | "updates" | "local";

export interface MarketplaceResolvedState {
  ownership: MarketplaceOwnershipState;
  libraryId?: string;
  availability: MarketplaceLibraryAvailability;
  compatible: boolean;
  deviceState: MarketplaceDeviceInstallState;
  installedVersion?: string;
  latestVersion?: string;
  updateState: MarketplaceUpdateState;
  enabledState: MarketplaceEnabledState;
  enabledCount: number;
  totalCount: number;
  partialInstall: boolean;
  resources: ManagedResource[];
  latestResources: ManagedResource[];
  localPlugin?: ManagedResource;
  localOnly: boolean;
  record?: InstalledTemplateRecord;
  primaryAction: MarketplacePrimaryAction;
}

export interface LibraryViewEntry {
  key: string;
  sourceKind: "cloud_library" | "local_file";
  slug: string;
  title: string;
  summary: string;
  icon?: string;
  kind: string;
  authorName?: string;
  originScope: "public" | "space" | "file";
  spaceId?: string;
  spaceName?: string;
  templateId?: string;
  acquiredAt: number;
  lastAcquiredAt: number;
  lastAcquiredDeviceName?: string;
  libraryItem?: MarketplaceLibraryItem;
  record?: InstalledTemplateRecord;
  state: MarketplaceResolvedState;
}

export function marketplaceIdentityKey(
  originScope: "public" | "space",
  spaceId: string | undefined,
  slug: string,
): string {
  return `${originScope}:${originScope === "space" ? (spaceId ?? "") : ""}:${slug.trim().toLowerCase()}`;
}

export function indexLibraryByIdentity(items: readonly MarketplaceLibraryItem[]): Map<string, MarketplaceLibraryItem> {
  const map = new Map<string, MarketplaceLibraryItem>();
  for (const item of items) {
    map.set(marketplaceIdentityKey(item.originScope, item.spaceId, item.slug), item);
  }
  return map;
}

function resolveEnabledSummary(resources: readonly ManagedResource[]): {
  enabledState: MarketplaceEnabledState;
  enabledCount: number;
  totalCount: number;
} {
  const toggleable = resources.filter((r) => typeof r.enabled === "boolean");
  if (toggleable.length === 0) {
    return { enabledState: "n_a", enabledCount: 0, totalCount: resources.length };
  }
  const enabledCount = toggleable.filter((r) => r.enabled === true).length;
  if (enabledCount === toggleable.length) {
    return { enabledState: "enabled", enabledCount, totalCount: toggleable.length };
  }
  if (enabledCount === 0) {
    return { enabledState: "disabled", enabledCount: 0, totalCount: toggleable.length };
  }
  return { enabledState: "partial", enabledCount, totalCount: toggleable.length };
}

function resolveUpdateState(params: {
  installedVersion?: string;
  latestVersion?: string;
  installedSha256?: string;
  latestSha256?: string;
  explicitSpaceUpdate?: SpaceTemplateUpdateAvailable;
}): MarketplaceUpdateState {
  if (params.explicitSpaceUpdate) return "update_available";
  const cur = params.installedVersion?.trim();
  const latest = params.latestVersion?.trim();
  if (cur && latest) {
    const cmp = compareSemver(cur, latest);
    if (cmp < 0) return "update_available";
    if (cmp > 0) return "local_newer";
    if (
      params.installedSha256
      && params.latestSha256
      && params.installedSha256.toLowerCase() !== params.latestSha256.toLowerCase()
    ) {
      return "update_available";
    }
    return "up_to_date";
  }
  if (
    params.installedSha256
    && params.latestSha256
    && params.installedSha256.toLowerCase() !== params.latestSha256.toLowerCase()
  ) {
    return "update_available";
  }
  return "unknown";
}

function expectedEntityCount(record?: InstalledTemplateRecord): number {
  if (!record) return 0;
  const e = record.entityIds;
  return (
    (e.partners?.length ?? 0)
    + (e.playbooks?.length ?? 0)
    + (e.tools?.length ?? 0)
    + (e.skills?.length ?? 0)
    + (e.automations?.length ?? 0)
    + (e.plugins?.length ?? 0)
  );
}

export function resolveMarketplaceItemState(params: {
  catalogItem?: MarketplaceCatalogItem;
  libraryItem?: MarketplaceLibraryItem;
  record?: InstalledTemplateRecord;
  installedRecords: InstalledTemplateRecord[];
  index: ReturnType<typeof indexResources>;
  availableUpdates?: readonly SpaceTemplateUpdateAvailable[];
  serverUrl?: string;
  deviceOnline: boolean;
  canInstall: boolean;
  cloudSignedIn: boolean;
}): MarketplaceResolvedState {
  const {
    catalogItem,
    libraryItem,
    installedRecords,
    index,
    availableUpdates = [],
    serverUrl,
    deviceOnline,
    canInstall,
    cloudSignedIn,
  } = params;

  const ownership: MarketplaceOwnershipState =
    libraryItem || catalogItem?.acquiredByMe ? "acquired" : "not_acquired";
  const availability: MarketplaceLibraryAvailability = libraryItem?.availability ?? "available";
  const compatible = libraryItem ? libraryItem.compatible !== false : true;

  // Match local installation record
  let matchedRecord = params.record;
  if (!matchedRecord && catalogItem) {
    matchedRecord = installedRecords.find(
      (rec) =>
        isCurrentSource(rec, serverUrl)
        && (rec.originSpaceId ?? "") === (catalogItem.spaceId ?? "")
        && (rec.originScope === "space") === Boolean(catalogItem.spaceId)
        && (rec.templateId ? rec.templateId === catalogItem.id : rec.templateSlug === catalogItem.slug),
    );
  }
  if (!matchedRecord && libraryItem) {
    matchedRecord = installedRecords.find(
      (rec) =>
        isCurrentSource(rec, serverUrl)
        && (rec.originSpaceId ?? "") === (libraryItem.spaceId ?? "")
        && (rec.originScope === "space") === (libraryItem.originScope === "space")
        && (libraryItem.templateId && rec.templateId
          ? rec.templateId === libraryItem.templateId
          : rec.templateSlug.toLowerCase() === libraryItem.slug.toLowerCase()),
    );
  }

  let latestResources: ManagedResource[] = [];
  let liveResources: ManagedResource[] = [];
  let localPlugin: ManagedResource | undefined;

  if (deviceOnline) {
    if (matchedRecord) {
      const resolved = recordResources(matchedRecord, index);
      latestResources = resolved.latest;
      liveResources = resolved.live;
      localPlugin = resolved.localPlugin;
    } else if (catalogItem) {
      const resolved = catalogResources(catalogItem, installedRecords, index, serverUrl);
      liveResources = resolved.live;
      localPlugin = resolved.localPlugin;
    } else if (libraryItem && libraryItem.kind === "plugin" && libraryItem.originScope === "public") {
      localPlugin = index.resources.get("plugin:" + libraryItem.slug);
    }
  }

  const resources = localPlugin ? [localPlugin] : liveResources;
  const isInstalled = deviceOnline && resources.length > 0;
  const deviceState: MarketplaceDeviceInstallState = !deviceOnline
    ? "unknown_offline"
    : isInstalled
      ? "installed"
      : "not_installed";

  const pluginRecord = resources.find((r) => r.kind === "plugin")
    ? index.plugins.get(resources.find((r) => r.kind === "plugin")!.id)
    : undefined;
  const installedVersion =
    pluginRecord?.manifest?.version
    || resources.find((r) => r.version)?.version
    || matchedRecord?.version;
  const latestVersion = libraryItem?.latestVersion ?? catalogItem?.version;

  const spaceId = libraryItem?.spaceId ?? catalogItem?.spaceId ?? matchedRecord?.originSpaceId;
  const slug = (libraryItem?.slug ?? catalogItem?.slug ?? matchedRecord?.templateSlug ?? "").toLowerCase();
  const explicitSpaceUpdate = spaceId
    ? availableUpdates.find(
        (u) =>
          u.spaceId === spaceId
          && (matchedRecord?.templateId ? u.templateId === matchedRecord.templateId : u.slug.toLowerCase() === slug),
      )
    : undefined;

  const updateState: MarketplaceUpdateState = isInstalled
    ? resolveUpdateState({
        installedVersion,
        latestVersion: explicitSpaceUpdate?.latestVersion ?? latestVersion,
        installedSha256: matchedRecord?.packSha256,
        latestSha256: explicitSpaceUpdate?.latestSha256 ?? libraryItem?.latestPackSha256 ?? catalogItem?.packSha256,
        explicitSpaceUpdate,
      })
    : "unknown";

  const { enabledState, enabledCount, totalCount } = isInstalled
    ? resolveEnabledSummary(resources)
    : { enabledState: "n_a" as const, enabledCount: 0, totalCount: 0 };

  const expectedCount = expectedEntityCount(matchedRecord);
  const partialInstall = isInstalled && expectedCount > 1 && latestResources.length > 0 && latestResources.length < expectedCount;
  const localOnly = Boolean(matchedRecord && matchedRecord.source === "file" && ownership === "not_acquired");

  let primaryAction: MarketplacePrimaryAction;
  if (!deviceOnline) {
    primaryAction = "offline";
  } else if (isInstalled) {
    if (updateState === "update_available" && canInstall && compatible && availability !== "removed" && availability !== "space_access_lost") {
      primaryAction = "update";
    } else if (enabledState === "disabled" && canInstall && resources.length === 1 && (resources[0].kind === "plugin" || resources[0].kind === "tool" || resources[0].kind === "skill")) {
      primaryAction = "enable";
    } else {
      primaryAction = "manage";
    }
  } else if (ownership === "acquired") {
    primaryAction = canInstall && compatible && availability !== "removed" && availability !== "space_access_lost"
      ? "cloud_install"
      : "readonly_not_installed";
  } else {
    if (canInstall) {
      primaryAction = "get";
    } else if (cloudSignedIn) {
      primaryAction = "add_to_library";
    } else {
      primaryAction = "readonly_not_installed";
    }
  }

  return {
    ownership,
    ...(libraryItem?.id ? { libraryId: libraryItem.id } : {}),
    availability,
    compatible,
    deviceState,
    ...(installedVersion ? { installedVersion } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    updateState,
    enabledState,
    enabledCount,
    totalCount,
    partialInstall,
    resources,
    latestResources,
    ...(localPlugin ? { localPlugin } : {}),
    localOnly,
    ...(matchedRecord ? { record: matchedRecord } : {}),
    primaryAction,
  };
}

export function buildLibraryViewEntries(params: {
  libraryItems: readonly MarketplaceLibraryItem[];
  installedRecords: InstalledTemplateRecord[];
  index: ReturnType<typeof indexResources>;
  availableUpdates?: readonly SpaceTemplateUpdateAvailable[];
  serverUrl?: string;
  deviceOnline: boolean;
  canInstall: boolean;
  cloudSignedIn: boolean;
}): {
  entries: LibraryViewEntry[];
  counts: Record<LibraryFilterKey, number>;
} {
  const {
    libraryItems,
    installedRecords,
    index,
    availableUpdates = [],
    serverUrl,
    deviceOnline,
    canInstall,
    cloudSignedIn,
  } = params;

  const entries: LibraryViewEntry[] = [];
  const consumedRecordIds = new Set<string>();

  for (const lib of libraryItems) {
    const state = resolveMarketplaceItemState({
      catalogItem: lib.liveTemplate,
      libraryItem: lib,
      installedRecords,
      index,
      availableUpdates,
      serverUrl,
      deviceOnline,
      canInstall,
      cloudSignedIn,
    });
    if (state.record) consumedRecordIds.add(state.record.id);
    const installedPlugin = lib.kind === "plugin" && state.resources[0]?.kind === "plugin"
      ? index.plugins.get(state.resources[0].id)
      : undefined;
    entries.push({
      key: `lib:${lib.id}`,
      sourceKind: "cloud_library",
      slug: lib.slug,
      title: lib.title,
      summary: lib.summary,
      icon: lib.icon || installedPlugin?.iconDataUrl,
      kind: lib.kind,
      authorName: lib.authorName,
      originScope: lib.originScope,
      ...(lib.spaceId ? { spaceId: lib.spaceId } : {}),
      ...(lib.spaceName ? { spaceName: lib.spaceName } : {}),
      ...(lib.templateId ? { templateId: lib.templateId } : {}),
      acquiredAt: lib.acquiredAt,
      lastAcquiredAt: lib.lastAcquiredAt,
      ...(lib.lastAcquiredDeviceName ? { lastAcquiredDeviceName: lib.lastAcquiredDeviceName } : {}),
      libraryItem: lib,
      ...(state.record ? { record: state.record } : {}),
      state,
    });
  }

  // Append local-only or un-synced records (e.g. local .kpack file imports or signed-out state)
  for (const rec of installedRecords) {
    if (consumedRecordIds.has(rec.id)) continue;
    const state = resolveMarketplaceItemState({
      record: rec,
      installedRecords,
      index,
      availableUpdates,
      serverUrl,
      deviceOnline,
      canInstall,
      cloudSignedIn,
    });
    const installedPlugin = rec.templateKind === "plugin" && state.resources[0]?.kind === "plugin"
      ? index.plugins.get(state.resources[0].id)
      : undefined;
    entries.push({
      key: `rec:${rec.id}`,
      sourceKind: rec.source === "file" ? "local_file" : "cloud_library",
      slug: rec.templateSlug,
      title: rec.templateTitle,
      summary: "",
      icon: installedPlugin?.iconDataUrl,
      kind: rec.templateKind,
      authorName: rec.authorName,
      originScope: rec.source === "file" ? "file" : (rec.originScope === "space" ? "space" : "public"),
      ...(rec.originSpaceId ? { spaceId: rec.originSpaceId } : {}),
      ...(rec.originSpaceName ? { spaceName: rec.originSpaceName } : {}),
      ...(rec.templateId ? { templateId: rec.templateId } : {}),
      acquiredAt: rec.installedAt,
      lastAcquiredAt: rec.installedAt,
      record: rec,
      state,
    });
  }

  entries.sort((a, b) => b.lastAcquiredAt - a.lastAcquiredAt);

  const counts: Record<LibraryFilterKey, number> = {
    all: entries.length,
    installed: entries.filter((e) => e.state.deviceState === "installed").length,
    not_installed: entries.filter(
      (e) => e.sourceKind === "cloud_library" && e.state.deviceState === "not_installed",
    ).length,
    updates: entries.filter(
      (e) => e.state.deviceState === "installed" && e.state.updateState === "update_available",
    ).length,
    local: entries.filter((e) => e.sourceKind === "local_file").length,
  };

  return { entries, counts };
}

export function filterLibraryEntries(entries: readonly LibraryViewEntry[], filter: LibraryFilterKey): LibraryViewEntry[] {
  switch (filter) {
    case "installed":
      return entries.filter((e) => e.state.deviceState === "installed");
    case "not_installed":
      return entries.filter((e) => e.sourceKind === "cloud_library" && e.state.deviceState === "not_installed");
    case "updates":
      return entries.filter((e) => e.state.deviceState === "installed" && e.state.updateState === "update_available");
    case "local":
      return entries.filter((e) => e.sourceKind === "local_file");
    case "all":
    default:
      return [...entries];
  }
}
