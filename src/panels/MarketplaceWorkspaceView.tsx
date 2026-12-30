import { PackStartActions, type LaunchPack } from "./PackStartActions";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button, ConfirmModal, Menu } from "../../packages/ui/index.js";
import { KEYLINE_APP_VERSION } from "../../packages/agent/app-version.ts";
import { localizePluginManifest } from "../../packages/agent/plugins/plugin-i18n.ts";
import type { KeylinePluginRecord } from "../../packages/agent/protocol.ts";
import {
  extractMinAppVersion,
  formatMinAppVersionLabel,
  satisfiesVersionRequirement,
} from "../../packages/agent/version-compat.ts";
import type {
  InstalledTemplateRecord,
  KpackCategory,
  KpackCounts,
} from "../../packages/agent/template-pack.ts";
import type {
  MarketplaceCatalogItem,
  MarketplaceCatalogListResult,
  MarketplaceLibraryItem,
  MarketplaceLibraryListResult,
  MarketplaceSortMode,
  SpaceTemplateUpdateAvailable,
} from "../../packages/agent/template-marketplace-client.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { getIntlLocale, useI18n } from "../shared/i18n";
import { TeamResources, type useTeamDirectory } from "./TeamHub";
import { PersonalResources } from "./PersonalResources";
import { DeskHeader } from "./DeskHeader";
import { arrayBufferToBase64 } from "./MicroToolModals";
import {
  catalogResources, filterCatalog, indexResources, isCurrentSource, recordCounts,
  shareFromRecord, type ManagedResource, type ResourceTarget, type WorkspaceResources,
} from "./marketplace-resources";
import {
  buildLibraryViewEntries,
  filterLibraryEntries,
  indexLibraryByIdentity,
  marketplaceIdentityKey,
  resolveMarketplaceItemState,
  type LibraryFilterKey,
  type LibraryViewEntry,
  type MarketplaceResolvedState,
} from "./marketplace-state";
import type { TemplateInspectTarget } from "./TemplateRemixModal";
import type { TemplateShareInitialSelection } from "./TemplateShareModal";
import "./marketplace.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type MarketplaceTab = "discover" | "official" | "team" | "mine" | "installed";

const KIND_FILTERS: readonly { id: string; zh: string; en: string }[] = [
  { id: "all", zh: "全部", en: "All" },
  { id: "bundle", zh: "场景套件", en: "Bundles" },
  { id: "plugin", zh: "能力插件", en: "Plugins" },
  { id: "partner", zh: "AI 伙伴", en: "AI Partners" },
  { id: "playbook", zh: "快捷指令", en: "Quick Actions" },
  { id: "tool", zh: "小工具", en: "Micro-Tools" },
  { id: "skill", zh: "技能", en: "Skills" },
  { id: "automation", zh: "自动化", en: "Automations" },
];

const KIND_LABELS: Record<string, { zh: string; en: string }> = {
  bundle: { zh: "场景套件", en: "Bundle" },
  plugin: { zh: "能力插件", en: "Plugin" },
  partner: { zh: "AI 伙伴", en: "AI Partner" },
  playbook: { zh: "快捷指令", en: "Quick Action" },
  tool: { zh: "小工具", en: "Micro-Tool" },
  skill: { zh: "技能", en: "Skill" },
  automation: { zh: "自动化", en: "Automation" },
};

function getKindLabel(kind: string, tr: ReturnType<typeof useI18n>["tr"]): string {
  const entry = KIND_LABELS[kind];
  return entry ? tr(entry.zh, entry.en) : tr("套件", "Bundle");
}

const CATEGORY_FILTERS: readonly { value: "all" | KpackCategory; zh: string; en: string }[] = [
  { value: "all", zh: "全部分类", en: "All Categories" },
  { value: "engineering", zh: "研发与工程", en: "Engineering" },
  { value: "product", zh: "产品与协作", en: "Product & Collab" },
  { value: "research", zh: "调研与分析", en: "Research & Analysis" },
  { value: "design", zh: "设计与视觉", en: "Design & Visual" },
  { value: "writing", zh: "写作与内容", en: "Writing & Content" },
  { value: "ops", zh: "运维与自动化", en: "Ops & Automations" },
  { value: "personal", zh: "个人效率", en: "Personal Productivity" },
  { value: "other", zh: "其他", en: "Other" },
];

const KIND_FALLBACK_ICONS: Record<string, string> = {
  bundle: "🧩",
  plugin: "🔌",
  partner: "🤖",
  playbook: "⚡",
  tool: "🧰",
  skill: "📘",
};

function renderMarketplaceIcon(icon: string | undefined, kind: string) {
  if (icon && icon.startsWith("data:image/")) {
    return <img src={icon} alt="" className="kl-market-card-icon-img" />;
  }
  return icon || KIND_FALLBACK_ICONS[kind] || "🧩";
}

function resolveCatalogMinAppVersion(item: MarketplaceCatalogItem): string | undefined {
  const explicit = extractMinAppVersion({ minAppVersion: item.minAppVersion });
  if (explicit) return explicit;
  if (item.kind === "plugin") {
    return (item.compatibility?.pluginSchema ?? 1) >= 4 ? "0.4.3" : "0.4.0";
  }
  return undefined;
}

function summarizeCountsChips(
  counts: KpackCounts,
  tr: ReturnType<typeof useI18n>["tr"],
  kind?: string,
): string[] {
  const plugins = counts.plugins ?? 0;
  const total = counts.partners + counts.playbooks + counts.tools + plugins + counts.skills + counts.automations;
  if (
    total === 1 && (
      (kind === "plugin" && plugins === 1)
      || (kind === "tool" && counts.tools === 1)
      || (kind === "partner" && counts.partners === 1)
      || (kind === "playbook" && counts.playbooks === 1)
      || (kind === "skill" && counts.skills === 1)
      || (kind === "automation" && counts.automations === 1)
    )
  ) {
    return [];
  }
  const chips: string[] = [];
  if (counts.partners > 0) {
    chips.push(tr("{n} 伙伴", counts.partners === 1 ? "{n} Partner" : "{n} Partners", { n: counts.partners }));
  }
  if (counts.playbooks > 0) {
    chips.push(tr("{n} 指令", counts.playbooks === 1 ? "{n} Quick Action" : "{n} Quick Actions", { n: counts.playbooks }));
  }
  if (counts.tools > 0) {
    chips.push(tr("{n} 小工具", counts.tools === 1 ? "{n} Micro-Tool" : "{n} Micro-Tools", { n: counts.tools }));
  }
  if (plugins > 0) {
    chips.push(tr("{n} 能力插件", plugins === 1 ? "{n} Plugin" : "{n} Plugins", { n: plugins }));
  }
  if (counts.skills > 0) {
    chips.push(tr("{n} 技能", counts.skills === 1 ? "{n} Skill" : "{n} Skills", { n: counts.skills }));
  }
  if (counts.automations > 0) {
    chips.push(tr("{n} 自动化草稿", counts.automations === 1 ? "{n} Automation Draft" : "{n} Automation Drafts", { n: counts.automations }));
  }
  return chips;
}

function ManageResources({ items, onManage }: {
  items: ManagedResource[];
  onManage: (target: ResourceTarget) => void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const rulesOnly = items.every(item => item.kind === "automation");
  const label = rulesOnly ? tr("配置规则", "Configure rules") : tr("管理", "Manage");
  if (items.length === 1) {
    return (
      <Button size="small" variant="glass" onClick={() => onManage(items[0])}>
        {label}
      </Button>
    );
  }
  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      label={rulesOnly ? tr("选择要配置的规则", "Choose a rule") : tr("选择要管理的资源", "Choose a resource to manage")}
      align="end"
      groups={[{ actions: items.map(item => ({
        title: rulesOnly ? item.name : getKindLabel(item.kind, tr) + " · " + item.name,
        onSelect: () => onManage(item),
      })) }]}
      renderAnchor={props => (
        <Button {...props} size="small" variant="glass">
          {label}
          <span className="keyline-disclosure-chevron" data-direction="down" aria-hidden="true" />
        </Button>
      )}
    />
  );
}

function isUnsupportedRemoteMethodError(reason: unknown): boolean {
  const raw = reason instanceof Error ? reason.message : String(reason ?? "");
  return /无法远程执行此操作|仅限在本机桌面端执行|不支持远程网页调用|unknown.*(?:request|method)|unsupported|not supported/i.test(raw);
}

function isOfflineRemoteError(reason: unknown): boolean {
  const raw = reason instanceof Error ? reason.message : String(reason ?? "");
  return /offline|WORKSTATION_OFFLINE|DEVICE_OFFLINE|离线|未在线/i.test(raw);
}

export function useMarketplaceInventory(
  enabled: boolean,
  { partners, playbooks, tools, automations }: Omit<WorkspaceResources, "plugins" | "skills">,
  refreshSeq: number,
  serverUrl?: string,
) {
  const { locale } = useI18n();
  const [installedRecords, setInstalledRecords] = useState<InstalledTemplateRecord[]>([]);
  const [accountLibrary, setAccountLibrary] = useState<MarketplaceLibraryItem[]>([]);
  const [librarySupported, setLibrarySupported] = useState(true);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [plugins, setPlugins] = useState<KeylinePluginRecord[]>([]);
  const [skills, setSkills] = useState<WorkspaceResources["skills"]>([]);
  const [localLoading, setLocalLoading] = useState(true);
  const [localError, setLocalError] = useState(false);
  const [deviceOffline, setDeviceOffline] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const index = useMemo(() => indexResources({
    partners, playbooks, tools, automations,
    plugins: plugins.map(p => ({
      slug: p.slug,
      name: localizePluginManifest(p.manifest, locale).name,
      enabled: p.enabled,
      version: p.manifest?.version,
    })),
    skills,
  }, plugins), [partners, playbooks, tools, automations, skills, plugins, locale]);
  // Receipts, live device resources, and cloud account library are independent of catalog search.
  useEffect(() => {
    if (!enabled) {
      setInstalledRecords([]);
      setAccountLibrary([]);
      setPlugins([]);
      setSkills([]);
      setLocalLoading(true);
      return;
    }
    let cancelled = false;
    setLocalLoading(true);
    setLocalError(false);
    setDeviceOffline(false);
    setLibraryError(null);
    void Promise.allSettled([
      workspaceRpc<{ records: InstalledTemplateRecord[] }>("marketplace_installed_list"),
      workspaceRpc<KeylinePluginRecord[]>("plugins_list"),
      workspaceRpc<Array<{ id: string; name: string; enabled?: boolean }>>("skills_list"),
      workspaceRpc<MarketplaceLibraryListResult>("marketplace_library_list"),
    ]).then(([history, pluginList, skillList, libRes]) => {
      if (cancelled) return;
      setLocalLoading(false);
      setInstalledRecords(history.status === "fulfilled" ? history.value.records ?? [] : []);
      setPlugins(pluginList.status === "fulfilled" ? pluginList.value.filter(p => p.slug && p.manifest) : []);
      setSkills(
        skillList.status === "fulfilled"
          ? skillList.value.map(({ id, name, enabled: skillEnabled }) => ({
              id,
              name,
              ...(typeof skillEnabled === "boolean" ? { enabled: skillEnabled } : {}),
            }))
          : [],
      );
      if (libRes.status === "fulfilled") {
        setAccountLibrary(libRes.value.items ?? []);
        setLibrarySupported(libRes.value.supported !== false);
        setLibraryError(libRes.value.cloudError ?? null);
      } else if (!isUnsupportedRemoteMethodError(libRes.reason)) {
        setAccountLibrary([]);
        setLibraryError(libRes.reason instanceof Error ? libRes.reason.message : String(libRes.reason));
      } else {
        setAccountLibrary([]);
        setLibrarySupported(false);
      }

      const offlineDetected = !isTauri() && (
        (pluginList.status === "rejected" && isOfflineRemoteError(pluginList.reason))
        || (skillList.status === "rejected" && isOfflineRemoteError(skillList.reason))
        || (history.status === "rejected" && isOfflineRemoteError(history.reason))
      );
      setDeviceOffline(offlineDetected);
      const historyFailed = history.status === "rejected" && (isTauri() || !isUnsupportedRemoteMethodError(history.reason));
      setLocalError(!offlineDetected && (historyFailed || pluginList.status === "rejected" || skillList.status === "rejected"));
    });
    return () => { cancelled = true; };
  }, [enabled, refreshSeq, retrySeq, serverUrl]);

  return {
    installedRecords,
    accountLibrary,
    librarySupported,
    libraryError,
    index,
    localLoading,
    localError,
    deviceOffline,
    retry: () => setRetrySeq(n => n + 1),
  };
}

export function teamResourceManager(
  inventory: ReturnType<typeof useMarketplaceInventory>,
  onManage: (target: ResourceTarget) => void,
  serverUrl?: string,
) {
  return (item: MarketplaceCatalogItem) => {
    const { live } = catalogResources(item, inventory.installedRecords, inventory.index, serverUrl);
    return live.length ? <ManageResources items={live} onManage={onManage} /> : null;
  };
}

export interface MarketplaceDeviceContext {
  isRemote: boolean;
  deviceName: string;
  isHeadlessAdmin: boolean;
  online: boolean;
}

export interface MarketplaceWorkspaceViewProps {
  onStart?: LaunchPack;
  inventory: ReturnType<typeof useMarketplaceInventory>;
  serverUrl?: string;
  deviceContext?: MarketplaceDeviceContext;
  onManage: (target: ResourceTarget) => void;
  cloudSignedIn: boolean;
  canShare?: boolean;
  canRemoteInstall?: boolean;
  onOpenTeams: () => void;
  directory: ReturnType<typeof useTeamDirectory>;
  refreshSeq: number;
  initialKind?: string;
  onConsumeInitialKind?: () => void;
  onOpenInspect: (target: TemplateInspectTarget) => void;
  onOpenShare: (initial?: TemplateShareInitialSelection) => void;
  onOpenCloudSignIn?: () => void;
}

export function MarketplaceWorkspaceView({
  inventory,
  serverUrl,
  deviceContext,
  onManage,
  onStart,
  cloudSignedIn,
  canShare = true,
  canRemoteInstall = false,
  onOpenTeams,
  directory,
  refreshSeq,
  initialKind,
  onConsumeInitialKind,
  onOpenInspect,
  onOpenShare,
  onOpenCloudSignIn,
}: MarketplaceWorkspaceViewProps) {
  const { tr } = useI18n();
  const canLocalPack = isTauri();
  const canInstall = canLocalPack || canRemoteInstall;
  const {
    installedRecords,
    accountLibrary,
    libraryError,
    index,
    localLoading,
    localError,
    deviceOffline,
    retry,
  } = inventory;
  const deviceOnline = (deviceContext ? deviceContext.online : true) && !deviceOffline;
  const [tab, setTab] = useState<MarketplaceTab>("discover");
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilterKey>("all");
  const [teamId, setTeamId] = useState("");
  const team = directory.teams.find(t => t.id === teamId) ?? directory.teams[0];
  const [removeLibraryTarget, setRemoveLibraryTarget] = useState<LibraryViewEntry | null>(null);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState(initialKind || "all");
  const [categoryFilter, setCategoryFilter] = useState<"all" | KpackCategory>("all");
  const [sortMode, setSortMode] = useState<MarketplaceSortMode>("popular");

  useEffect(() => {
    if (!initialKind) return;
    setTab("discover");
    setKindFilter(initialKind);
    setCategoryFilter("all");
    setQuery("");
    onConsumeInitialKind?.();
  }, [initialKind, onConsumeInitialKind]);

  const [loading, setLoading] = useState(true);
  const [catalog, setCatalog] = useState<MarketplaceCatalogItem[]>([]);
  const [mineItems, setMineItems] = useState<MarketplaceCatalogItem[]>([]);
  const [availableUpdates, setAvailableUpdates] = useState<SpaceTemplateUpdateAvailable[]>([]);
  const [detachedSpaceIds, setDetachedSpaceIds] = useState<Set<string>>(() => new Set());
  const [cloudReachable, setCloudReachable] = useState(true);
  const [cloudNotice, setCloudNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [unpublishTarget, setUnpublishTarget] = useState<MarketplaceCatalogItem | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);


  const fileInputRef = useRef<HTMLInputElement>(null);

  const request = useRef(0);
  const loadData = useCallback(async () => {
    const seq = ++request.current;
    setLoading(true);
    setActionError(null);
    try {
      if (tab === "discover" || tab === "official") {
        const res = await workspaceRpc<MarketplaceCatalogListResult>("marketplace_catalog_list", {
          q: query.trim() || undefined,
          kind: kindFilter === "automation" ? "bundle" : kindFilter,
          ...(kindFilter === "automation" ? { withAutomations: true, limit: 100 } : {}),
          category: categoryFilter,
          officialOnly: tab === "official",
          sort: sortMode,
        });
        if (request.current !== seq) return;
        setCatalog(filterCatalog(res.items ?? [], kindFilter));
        setCloudReachable(res.cloudReachable !== false);
        setCloudNotice(res.cloudError ?? null);
      } else if (tab === "mine") {
        const res = await workspaceRpc<{ signedIn: boolean; items: MarketplaceCatalogItem[] }>("marketplace_mine_list");
        if (request.current === seq) setMineItems(res.items ?? []);
      }
    } catch (err) {
      if (request.current === seq) setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request.current === seq) setLoading(false);
    }
  }, [tab, query, kindFilter, categoryFilter, sortMode, cloudSignedIn, serverUrl]);

  // Background check for space template updates so badge stays fresh
  useEffect(() => {
    setAvailableUpdates([]);
    setDetachedSpaceIds(new Set());
    if (!cloudSignedIn) return;
    let cancelled = false;
    void workspaceRpc<{ updates: SpaceTemplateUpdateAvailable[]; detachedSpaceIds: string[] }>("marketplace_check_updates")
      .then((res) => {
        if (cancelled) return;
        setAvailableUpdates(res.updates ?? []);
        setDetachedSpaceIds(new Set(res.detachedSpaceIds ?? []));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cloudSignedIn, refreshSeq, serverUrl]);

  useEffect(() => {
    // Team resources are loaded by TeamResources and receipts by useMarketplaceInventory.
    if (tab === "team" || tab === "installed") {
      setActionError(null);
      return;
    }
    setCatalog([]);
    setLoading(true);
    const timer = window.setTimeout(() => {
      void loadData();
    }, query ? 220 : 0);
    return () => {
      window.clearTimeout(timer);
      ++request.current;
    };
  }, [loadData, refreshSeq, query]);

  const handleImportFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const archiveBase64 = arrayBufferToBase64(buf);
      onOpenInspect({ archiveBase64, filename: file.name });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : tr("读取 .kpack 文件失败。", "Failed to read .kpack file."));
    }
  };

  const handleCopyShare = async (item: MarketplaceCatalogItem) => {
    const text = item.shareUrl || item.deepLink;
    await copyTextToClipboard(text);
    setCopiedSlug(item.slug);
    window.setTimeout(() => setCopiedSlug((prev) => (prev === item.slug ? null : prev)), 1800);
  };

  const handleToggleStar = async (item: MarketplaceCatalogItem) => {
    if (item.source !== "cloud" || !cloudSignedIn) return;
    setBusySlug(item.slug);
    try {
      const res = await workspaceRpc<{ starred: boolean; starCount: number }>("marketplace_toggle_star", {
        slug: item.slug,
        ...(item.spaceId ? { spaceId: item.spaceId } : {}),
      });
      setCatalog((prev) =>
        prev.map((c) => (c.slug === item.slug ? { ...c, starredByMe: res.starred, starCount: res.starCount } : c)),
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };

  const handleToggleVisibility = async (item: MarketplaceCatalogItem) => {
    setBusySlug(item.slug);
    try {
      const nextVis = item.visibility === "public" ? "unlisted" : "public";
      const res = await workspaceRpc<{ template: MarketplaceCatalogItem }>("marketplace_update_published", {
        slug: item.slug,
        visibility: nextVis,
      });
      setMineItems((prev) => prev.map((m) => (m.slug === item.slug ? { ...m, ...res.template } : m)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };

  const handleDeletePublished = async (item: MarketplaceCatalogItem) => {
    setBusySlug(item.slug);
    try {
      await workspaceRpc("marketplace_delete_published", {
        slug: item.slug,
        ...(item.spaceId ? { spaceId: item.spaceId } : {}),
      });
      setMineItems((prev) => prev.filter((m) => m.slug !== item.slug));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };

  const handleAddToLibrary = async (item: MarketplaceCatalogItem) => {
    if (!cloudSignedIn) {
      onOpenCloudSignIn?.();
      return;
    }
    setBusySlug(item.slug);
    setActionError(null);
    try {
      await workspaceRpc("marketplace_library_record", {
        originScope: item.spaceId ? "space" : "public",
        ...(item.spaceId ? { spaceId: item.spaceId } : {}),
        slug: item.slug,
        version: item.version,
      });
      setCatalog((prev) =>
        prev.map((c) => (c.slug === item.slug ? { ...c, acquiredByMe: true, acquiredVersion: item.version } : c)),
      );
      retry();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };

  const handleRemoveFromLibrary = async (entry: LibraryViewEntry) => {
    if (!entry.libraryItem?.id) return;
    setBusySlug(entry.slug);
    setActionError(null);
    try {
      await workspaceRpc("marketplace_library_remove", { id: entry.libraryItem.id });
      retry();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };

  const handleQuickEnable = async (resource: ManagedResource, slugKey: string) => {
    setBusySlug(slugKey);
    setActionError(null);
    try {
      if (resource.kind === "plugin") {
        await workspaceRpc("plugin_toggle", { slug: resource.id, enabled: true });
      } else if (resource.kind === "tool") {
        await workspaceRpc("tool_set_enabled", { id: resource.id, enabled: true });
      } else if (resource.kind === "skill") {
        await workspaceRpc("skill_set_enabled", { id: resource.id, enabled: true });
      }
      retry();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };

  const libraryByIdentity = useMemo(() => indexLibraryByIdentity(accountLibrary), [accountLibrary]);

  const libraryView = useMemo(
    () =>
      buildLibraryViewEntries({
        libraryItems: accountLibrary,
        installedRecords,
        index,
        availableUpdates,
        serverUrl,
        deviceOnline,
        canInstall,
        cloudSignedIn,
      }),
    [accountLibrary, installedRecords, index, availableUpdates, serverUrl, deviceOnline, canInstall, cloudSignedIn],
  );

  const visibleLibraryEntries = useMemo(
    () => filterLibraryEntries(libraryView.entries, libraryFilter),
    [libraryView.entries, libraryFilter],
  );

  const totalUpdateCount = libraryView.counts.updates;
  const deviceLabel = deviceContext?.isRemote
    ? deviceContext.deviceName
    : tr("本机", "This device");

  const renderStateBadge = (state: MarketplaceResolvedState, isOfficial?: boolean) => {
    if (state.deviceState === "installed") {
      if (state.updateState === "update_available") {
        return (
          <span className="kl-market-badge" data-tone="warn">
            {state.latestVersion
              ? tr("可更新 v{v}", "Update v{v}", { v: state.latestVersion })
              : tr("可更新", "Update")}
          </span>
        );
      }
      if (state.enabledState === "disabled") {
        return <span className="kl-market-badge">{tr("已安装 · 已停用", "Installed · Off")}</span>;
      }
      if (state.partialInstall) {
        return <span className="kl-market-badge" data-tone="accent">{tr("已安装（部分）", "Partially Installed")}</span>;
      }
      return (
        <span className="kl-market-badge" data-tone="official">
          {state.installedVersion
            ? tr("已安装 v{v}", "Installed v{v}", { v: state.installedVersion })
            : tr("已安装", "Installed")}
        </span>
      );
    }
    if (state.deviceState === "unknown_offline" && state.ownership === "acquired") {
      return <span className="kl-market-badge" data-tone="cloud">{tr("已拥有 · 设备离线", "Owned · Offline")}</span>;
    }
    if (state.ownership === "acquired") {
      if (state.availability === "removed") {
        return <span className="kl-market-badge">{tr("已拥有 · 原条目下架", "Owned · Removed")}</span>;
      }
      if (state.availability === "space_access_lost") {
        return <span className="kl-market-badge">{tr("团队权限失效", "Access Lost")}</span>;
      }
      if (!state.compatible) {
        return <span className="kl-market-badge" data-tone="warn">{tr("已拥有 · 当前设备不兼容", "Owned · Incompatible")}</span>;
      }
      return <span className="kl-market-badge" data-tone="cloud">{tr("☁ 已拥有 · 未安装", "☁ Owned · Not Installed")}</span>;
    }
    if (isOfficial) {
      return <span className="kl-market-badge" data-tone="official">{tr("官方精选", "Official")}</span>;
    }
    return null;
  };

  return (
    <div className="kl-market-shell">
      {unpublishTarget && (
        <ConfirmModal
          open
          destructive
          title={tr("下架「{title}」？", "Unpublish “{title}”?", { title: unpublishTarget.title })}
          description={tr("这将移除该条目在所有平台上的已发布和待审核版本，现有分享链接也会失效。", "This removes all published and pending versions across every platform and disables existing share links.")}
          confirmLabel={tr("全部下架", "Unpublish all versions")}
          onCancel={() => setUnpublishTarget(null)}
          onConfirm={() => {
            setUnpublishTarget(null);
            void handleDeletePublished(unpublishTarget);
          }}
        />
      )}
      {removeLibraryTarget && (
        <ConfirmModal
          open
          title={tr("从账号持有库移除「{title}」？", "Remove “{title}” from Library?", { title: removeLibraryTarget.title })}
          description={tr(
            "这只会将该条目从你的云端「已拥有」列表中隐藏，不会卸载任何设备上已安装的插件、技能或工具。之后在广场重新获取可随时恢复。",
            "This only hides the item from your cloud account library and will not uninstall anything on your devices. You can re-acquire it anytime.",
          )}
          confirmLabel={tr("移出持有库", "Remove from Library")}
          onCancel={() => setRemoveLibraryTarget(null)}
          onConfirm={() => {
            const target = removeLibraryTarget;
            setRemoveLibraryTarget(null);
            void handleRemoveFromLibrary(target);
          }}
        />
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept=".kpack"
        style={{ display: "none" }}
        onChange={(e) => void handleImportFileChange(e)}
      />

      <DeskHeader
        title={tr("模板广场", "Marketplace")}
        subtitle={tr(
          "发现、获取和分享插件、技能、小工具、伙伴与自动化套件",
          "Discover, get, and share plugins, skills, micro-tools, partners, and automation bundles",
        )}
        actions={tab === "team" ? (
          team && canShare && canLocalPack ? (
            <Button size="small" variant="filled"
              onClick={() => onOpenShare({ defaultVisibility: "space", teamId: team.id })}>
              {tr("分享资源", "Share resources")}
            </Button>
          ) : undefined
        ) : canLocalPack ? (
          <div className="kl-market-header-actions">
            <Button size="small" variant="glass" onClick={() => fileInputRef.current?.click()}>
              {tr("导入 .kpack", "Import .kpack")}
            </Button>
            <Button
              size="small"
              variant="filled"
              onClick={() => onOpenShare()}
            >
              {tr("+ 打包分享 / 发布", "+ Package & Publish")}
            </Button>
          </div>
        ) : undefined}
      />

      <div className="kl-market-toolbar">
        <div className="kl-market-tabs" role="tablist" aria-label={tr("模板广场分区", "Marketplace sections")}>
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "discover" ? "true" : "false"}
            onClick={() => setTab("discover")}
          >
            {tr("发现广场", "Discover")}
          </button>
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "official" ? "true" : "false"}
            onClick={() => setTab("official")}
          >
            {tr("官方精选", "Official Picks")}
          </button>
          <button type="button" className="kl-market-tab" data-active={tab === "team" ? "true" : "false"}
            onClick={() => {
              setTab("team");
              directory.refresh();
            }}>
            {tr("团队分享", "Shared with teams")}
          </button>
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "mine" ? "true" : "false"}
            onClick={() => setTab("mine")}
          >
            {tr("我的发布", "My Published")}
          </button>
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "installed" ? "true" : "false"}
            onClick={() => setTab("installed")}
          >
            {totalUpdateCount > 0
              ? tr("我的资源库 ({n} 更新)", "My Library ({n} updates)", { n: totalUpdateCount })
              : tr("我的资源库", "My Library")}
          </button>
        </div>

        {tab === "team" && team && (
          directory.teams.length > 1 ? (
            <select className="kl-market-select kl-market-team" aria-label={tr("选择团队", "Select team")}
              value={team.id} onChange={e => setTeamId(e.target.value)}>
              {directory.teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          ) : <strong className="kl-market-team" title={team.name}>{team.name}</strong>
        )}
        {(tab === "discover" || tab === "official") && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <select
              className="kl-market-select"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as "all" | KpackCategory)}
              aria-label={tr("按分类筛选", "Filter by category")}
            >
              {CATEGORY_FILTERS.map((c) => (
                <option key={c.value} value={c.value}>{tr(c.zh, c.en)}</option>
              ))}
            </select>
            <select
              className="kl-market-select"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as MarketplaceSortMode)}
              aria-label={tr("排序方式", "Sort order")}
            >
              <option value="popular">{tr("按热门排序", "Most Popular")}</option>
              <option value="remixed">{tr("按最多 Remix", "Most Remixed")}</option>
              <option value="latest">{tr("按最新发布", "Newest")}</option>
            </select>
          </div>
        )}
      </div>

      {deviceContext?.isRemote && (
        <div
          className="kl-market-device-bar"
          data-tone={!deviceOnline ? "warn" : deviceContext.isHeadlessAdmin ? "accent" : "neutral"}
        >
          <span>
            {!deviceOnline
              ? tr(
                  "目标设备「{name}」当前离线 · 账号持有库与广场浏览照常可用，暂无法读取其实时安装态",
                  "Target device “{name}” is offline · Account library and catalog browsing remain available",
                  { name: deviceContext.deviceName },
                )
              : deviceContext.isHeadlessAdmin
                ? tr(
                    "正在管理：{name}（远程安装已开启）· 账号持有库跨设备共享",
                    "Managing: {name} (Remote install enabled) · Account library synced across devices",
                    { name: deviceContext.deviceName },
                  )
                : tr(
                    "正在查看：{name} 的安装态（只读）· 账号持有库跨设备共享，可先「加入持有库」再回目标机一键安装",
                    "Viewing {name} (read-only) · Account library is shared across devices; save items to Library for 1-click install on that device",
                    { name: deviceContext.deviceName },
                  )}
          </span>
        </div>
      )}

      {(tab === "discover" || tab === "official") && (
        <div className="kl-market-filters">
          <input
            type="search"
            className="kl-market-search"
            value={query}
            placeholder={tr("搜索资源、标签或作者…", "Search resources, tags, or authors…")}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="kl-market-pills">
            {KIND_FILTERS.map((k) => (
              <button
                key={k.id}
                type="button"
                className="kl-market-pill"
                data-active={kindFilter === k.id ? "true" : "false"}
                onClick={() => setKindFilter(k.id)}
              >
                {tr(k.zh, k.en)}
              </button>
            ))}
          </div>
        </div>
      )}

      <div key={tab === "team" ? team?.id ?? "team" : "catalog"} className="kl-market-scroll">
        {tab === "team" && (
          !cloudSignedIn ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">{tr("登录后查看成员分享的资源", "Sign in to see resources shared by members")}</div>
              <Button variant="filled" onClick={onOpenCloudSignIn}>{tr("登录 Keyline", "Sign in to Keyline")}</Button>
            </div>
          ) : team ? (
            <div className="kl-team-body">
              <TeamResources team={team} canShare={canShare} onInspect={canInstall ? onOpenInspect : undefined}
                renderManagement={teamResourceManager(inventory, onManage, serverUrl)} />
            </div>
          ) : directory.loading ? (
            <div className="kl-market-empty" role="status">{tr("正在读取团队…", "Loading teams…")}</div>
          ) : directory.error ? (
            <div className="kl-market-banner" data-tone="warn" role="alert">
              <span>{directory.error}</span>
              <Button variant="text" size="small" onClick={directory.refresh}>{tr("重试", "Retry")}</Button>
            </div>
          ) : (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">{tr("加入团队后，可在这里查看成员分享的伙伴配置、技能和工具。", "Join a team to see partner configurations, skills and tools shared by its members.")}</div>
              <Button variant="filled" onClick={onOpenTeams}>{tr("创建或加入团队", "Create or join a team")}</Button>
            </div>
          )
        )}
        {localError && tab !== "mine" && tab !== "team" && (
          <div className="kl-market-banner" data-tone="warn">
            <span>{tr("部分本地资源或获取记录读取失败。", "Some local resources or history could not be loaded.")}</span>
            <Button size="small" variant="text" onClick={retry}>{tr("重试", "Retry")}</Button>
          </div>
        )}
        {tab !== "team" && actionError && (
          <div className="kl-market-banner" data-tone="warn">
            <span>{actionError}</span>
            <Button size="small" variant="text" onClick={() => void loadData()}>{tr("重试", "Retry")}</Button>
          </div>
        )}

        {(tab === "discover" || tab === "official") && !cloudReachable && cloudNotice && (
          <div className="kl-market-banner" data-tone="warn">
            <span>
              {tr(
                "云端广场暂未连通（{notice}），离线 .kpack 导入与打包导出仍可正常使用。",
                "Cloud Marketplace is currently unreachable ({notice}). Offline .kpack import and export remain available.",
                { notice: cloudNotice },
              )}
            </span>
            <Button size="small" variant="text" onClick={() => void loadData()}>{tr("重试", "Retry")}</Button>
          </div>
        )}

        {(tab === "discover" || tab === "official") && (
          loading || localLoading ? (
            <div className="kl-market-empty">{tr("正在加载模板广场…", "Loading Marketplace…")}</div>
          ) : catalog.length === 0 ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">
                {!cloudReachable
                  ? tr("暂无法连接到云端模板广场", "Unable to reach Cloud Marketplace")
                  : tab === "official"
                    ? tr("暂无官方精选模板", "No official picks yet")
                    : kindFilter === "all"
                      ? tr("暂无匹配的资源", "No matching resources")
                      : tr("暂无匹配的{kind}", "No matches for {kind}", { kind: getKindLabel(kindFilter, tr) })}
              </div>
              <div>
                {!cloudReachable
                  ? tr("请检查网络或云端服务连接，也可以直接点击右上角导入本地 .kpack 文件。", "Check your network or cloud connection, or import a local .kpack file from the top right.")
                  : tab === "official"
                    ? tr("云端官方精选模板上架后会展示在这里，你也可以切到「发现广场」或导入本地 .kpack。", "Official picks will appear here once published. You can also browse Discover or import a local .kpack.")
                    : tr("可以调整筛选条件，或从右上角打包分享自己的资源。", "Try changing the filters or share your own resources from the top right.")}
              </div>
            </div>
          ) : (
            <div className="kl-market-grid">
              {catalog.map((item) => {
                const chips = summarizeCountsChips(item.counts, tr, item.kind);
                const minAppVersion = resolveCatalogMinAppVersion(item);
                const minAppIncompatible = Boolean(
                  minAppVersion && !satisfiesVersionRequirement(KEYLINE_APP_VERSION, minAppVersion),
                );
                const libEntry = libraryByIdentity.get(
                  marketplaceIdentityKey(item.spaceId ? "space" : "public", item.spaceId, item.slug),
                );
                const state = resolveMarketplaceItemState({
                  catalogItem: item,
                  libraryItem: libEntry,
                  installedRecords,
                  index,
                  availableUpdates,
                  serverUrl,
                  deviceOnline,
                  canInstall,
                  cloudSignedIn,
                });
                const statusBadge = renderStateBadge(state, item.official);
                const isInstalled = state.deviceState === "installed";
                return (
                  <article key={`${item.source}:${item.slug}`} className="kl-market-card">
                    <div className="kl-market-card-head">
                      <div
                        className="kl-market-card-icon"
                        data-has-image={item.icon?.startsWith("data:image/") ? "true" : "false"}
                        aria-hidden="true"
                      >
                        {renderMarketplaceIcon(item.icon, item.kind)}
                      </div>
                      <div className="kl-market-card-head-main">
                        <div className="kl-market-card-title-row">
                          {canInstall ? (
                            <button type="button" className="kl-market-card-title kl-market-source-link"
                              title={item.title} onClick={() => onOpenInspect({ slug: item.slug, expectedTemplateId: item.id })}>{item.title}</button>
                          ) : (
                            <span className="kl-market-card-title" title={item.title}>{item.title}</span>
                          )}
                          {statusBadge && (
                            <div className="kl-market-card-status">{statusBadge}</div>
                          )}
                        </div>
                        <div className="kl-market-card-byline">
                          <span className="kl-market-byline-author" title={`@${item.authorName}`}>@{item.authorName}</span>
                          <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                          <span className="kl-market-byline-ver">v{item.version}</span>
                          {(isInstalled || state.ownership === "acquired") && item.official && (
                            <>
                              <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                              <span className="kl-market-byline-official">{tr("官方", "Official")}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <p className="kl-market-card-summary">{item.summary}</p>

                    {item.remixedFrom && (
                      <div style={{ fontSize: 11, color: "var(--keyline-text-secondary)" }}>
                        {tr("Remix 自 ", "Remixed from ")}<strong>{item.remixedFrom.title}</strong>
                      </div>
                    )}

                    <div className="kl-market-chips">
                      <span className="kl-market-chip" data-kind="true">
                        {getKindLabel(item.kind, tr)}
                      </span>
                      {chips.map((c) => (
                        <span key={c} className="kl-market-chip">{c}</span>
                      ))}
                      {minAppVersion && (
                        minAppIncompatible ? (
                          <span
                            className="kl-market-badge"
                            data-tone="warn"
                            title={tr("需要 Keyline ≥ {req}（当前 {cur}）", "Requires Keyline ≥ {req} (current {cur})", {
                              req: minAppVersion,
                              cur: KEYLINE_APP_VERSION,
                            })}
                          >
                            {tr("需 Keyline ≥ {v}", "Requires Keyline ≥ {v}", { v: minAppVersion })}
                          </span>
                        ) : (
                          <span className="kl-market-chip is-mono">{formatMinAppVersionLabel(minAppVersion)}</span>
                        )
                      )}
                      {(item.security.elevatedToolPermissions.length > 0
                        || item.security.hasPluginDaemon
                        || item.security.hasPluginSidecar
                        || (item.security.pluginPermissions?.length ?? 0) > 0) && (
                        <span className="kl-market-badge" data-tone="warn">{tr("需权限审查", "Permissions Review")}</span>
                      )}
                    </div>

                    <div className="kl-market-card-footer">
                      <div className="kl-market-stats">
                        <span>↓ {item.installCount}</span>
                        <span>⑂ {item.remixCount}</span>
                        <button
                          type="button"
                          style={{
                            border: 0,
                            background: "transparent",
                            color: item.starredByMe ? "var(--keyline-accent)" : "inherit",
                            cursor: cloudSignedIn ? "pointer" : "default",
                            padding: 0,
                            fontSize: 11.5,
                          }}
                          disabled={!cloudSignedIn || busySlug === item.slug}
                          title={cloudSignedIn ? tr("点赞", "Star") : tr("登录后可点赞", "Sign in to star")}
                          onClick={() => void handleToggleStar(item)}
                        >
                          {item.starredByMe ? "★" : "☆"} {item.starCount}
                        </button>
                      </div>

                      <div className="kl-market-card-actions">
                        <Button size="small" variant="text" onClick={() => void handleCopyShare(item)}>
                          {copiedSlug === item.slug ? tr("已复制", "Copied") : tr("分享", "Share")}
                        </Button>
                        {state.primaryAction === "update" ? (
                          <Button size="small" variant="filled" onClick={() => onOpenInspect({ slug: item.slug, expectedTemplateId: item.id })}>
                            {tr("更新", "Update")}
                          </Button>
                        ) : state.primaryAction === "enable" && state.resources[0] ? (
                          <Button
                            size="small"
                            variant="glass"
                            disabled={busySlug === item.slug}
                            onClick={() => void handleQuickEnable(state.resources[0], item.slug)}
                          >
                            {tr("启用", "Enable")}
                          </Button>
                        ) : state.primaryAction === "manage" ? (
                          <ManageResources items={state.resources} onManage={onManage} />
                        ) : state.primaryAction === "cloud_install" ? (
                          <Button size="small" variant="filled" onClick={() => onOpenInspect({ slug: item.slug, expectedTemplateId: item.id })}>
                            {tr("☁ 安装", "☁ Install")}
                          </Button>
                        ) : state.primaryAction === "get" ? (
                          <Button size="small" variant="filled" onClick={() => onOpenInspect({ slug: item.slug, expectedTemplateId: item.id })}>
                            {tr("获取", "Get")}
                          </Button>
                        ) : state.primaryAction === "add_to_library" ? (
                          <Button
                            size="small"
                            variant="glass"
                            disabled={busySlug === item.slug}
                            onClick={() => void handleAddToLibrary(item)}
                          >
                            {tr("加入持有库", "Add to Library")}
                          </Button>
                        ) : state.primaryAction === "readonly_not_installed" ? (
                          <span
                            className="kl-market-readonly-hint"
                            title={tr("普通桌面设备不支持远程静默安装，请在目标设备上打开「我的资源库」一键安装。", "Desktop devices do not allow silent remote installs. Open My Library on the target device for 1-click install.")}
                          >
                            {tr("目标设备未装", "Not on device")}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )
        )}

        {tab === "mine" && cloudSignedIn && (
          <PersonalResources canShare={canShare} key={directory.identity} />
        )}

        {tab === "mine" && (
          !cloudSignedIn ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">{tr("登录后管理你发布的模板与分享链接", "Sign in to manage your published templates and share links")}</div>
              <p style={{ margin: "6px 0 14px" }}>
                {tr(
                  "不登录也可以随时使用右上角「导入 .kpack」或「打包分享 → 导出离线 .kpack」。",
                  "Without signing in, you can still use \"Import .kpack\" or \"Package & Publish → Export offline .kpack\" anytime.",
                )}
              </p>
              {onOpenCloudSignIn && (
                <Button variant="filled" onClick={onOpenCloudSignIn}>
                  {tr("登录 Keyline 官方云账号", "Sign in to Keyline Cloud")}
                </Button>
              )}
            </div>
          ) : loading && mineItems.length === 0 ? (
            <div className="kl-market-empty">{tr("正在读取你的发布列表…", "Loading your published templates…")}</div>
          ) : mineItems.length === 0 ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">{tr("暂无公开或链接分享的模板", "No public or unlisted templates yet")}</div>
              <p style={{ margin: "6px 0 14px" }}>
                {tr(
                  "将你调教好的伙伴、快捷指令或 A2UI 小工具打包分享，一键生成网页链接发给朋友或上架广场。",
                  "Package your Partners, Quick Actions, or A2UI Micro-Tools to share via web link or publish to the Marketplace.",
                )}
              </p>
              {canLocalPack && (
                <Button variant="filled" onClick={() => onOpenShare()}>
                  {tr("打包发布模板", "Package & publish template")}
                </Button>
              )}
            </div>
          ) : (
            <div className="kl-market-grid">
              {mineItems.map((item) => {
                const minAppVersion = resolveCatalogMinAppVersion(item);
                return (
                <article key={item.id} className="kl-market-card">
                  <div className="kl-market-card-head">
                    <div
                      className="kl-market-card-icon"
                      data-has-image={item.icon?.startsWith("data:image/") ? "true" : "false"}
                      aria-hidden="true"
                    >
                      {renderMarketplaceIcon(item.icon, item.kind)}
                    </div>
                    <div className="kl-market-card-head-main">
                      <div className="kl-market-card-title-row">
                        <span className="kl-market-card-title" title={item.title}>{item.title}</span>
                        <div className="kl-market-card-status">
                          <span className="kl-market-badge" data-tone={item.visibility === "public" ? "accent" : undefined}>
                            {item.visibility === "public" ? tr("公开广场", "Public") : tr("仅持链接可见", "Unlisted")}
                          </span>
                          {item.moderationStatus === "pending" && (
                            <span className="kl-market-badge" data-tone="warn">{tr("待审核", "Pending Review")}</span>
                          )}
                        </div>
                      </div>
                      <div className="kl-market-card-byline">
                        <span className="kl-market-byline-ver">v{item.version}</span>
                        {item.authorName && (
                          <>
                            <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                            <span className="kl-market-byline-author">@{item.authorName}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <p className="kl-market-card-summary">{item.summary}</p>
                  <div className="kl-market-chips">
                    <span className="kl-market-chip" data-kind="true">{getKindLabel(item.kind, tr)}</span>
                    {minAppVersion && (
                      <span className="kl-market-chip is-mono">{formatMinAppVersionLabel(minAppVersion)}</span>
                    )}
                  </div>
                  <div className="kl-market-card-footer">
                    <div className="kl-market-stats">
                      <span>↓ {item.installCount}</span>
                      <span>⑂ {item.remixCount}</span>
                      <span>★ {item.starCount}</span>
                    </div>
                    <div className="kl-market-card-actions">
                      <Button size="small" variant="glass" onClick={() => void handleCopyShare(item)}>
                        {copiedSlug === item.slug ? tr("已复制链接", "Link Copied") : tr("复制链接", "Copy Link")}
                      </Button>
                      <Button
                        size="small"
                        variant="text"
                        disabled={busySlug === item.slug}
                        onClick={() => void handleToggleVisibility(item)}
                      >
                        {item.visibility === "public" ? tr("转直链", "Unlist") : tr("公开", "Make Public")}
                      </Button>
                      <Button
                        size="small"
                        variant="text"
                        disabled={busySlug === item.slug}
                        onClick={() => setUnpublishTarget(item)}
                      >
                        {tr("下架", "Unpublish")}
                      </Button>
                    </div>
                  </div>
                </article>
                );
              })}
            </div>
          )
        )}

        {tab === "installed" && (
          <>
            {!cloudSignedIn && (
              <div className="kl-market-banner">
                <span>
                  {tr(
                    "登录 Keyline 账号即可开启跨设备资源持有库，换机或切换电脑时一键重装。",
                    "Sign in to Keyline Cloud to sync your account library across devices for 1-click reinstall.",
                  )}
                </span>
                {onOpenCloudSignIn && (
                  <Button size="small" variant="filled" onClick={onOpenCloudSignIn}>
                    {tr("登录 Keyline", "Sign in")}
                  </Button>
                )}
              </div>
            )}
            {libraryError && cloudSignedIn && (
              <div className="kl-market-banner" data-tone="warn">
                <span>{tr("云端账号持有库读取失败（{err}），当前先展示本机已装记录。", "Could not load account library ({err}). Showing local device inventory.", { err: libraryError })}</span>
                <Button size="small" variant="text" onClick={retry}>{tr("重试", "Retry")}</Button>
              </div>
            )}
            <div className="kl-market-library-filters" role="tablist" aria-label={tr("资源库筛选", "Library filters")}>
              {(
                [
                  { id: "all", label: tr("全部已拥有 ({n})", "All Owned ({n})", { n: libraryView.counts.all }) },
                  {
                    id: "installed",
                    label: tr("{device}已装 ({n})", "On {device} ({n})", {
                      device: deviceLabel,
                      n: libraryView.counts.installed,
                    }),
                  },
                  { id: "not_installed", label: tr("未装到此设备 ({n})", "Not Installed Here ({n})", { n: libraryView.counts.not_installed }) },
                  { id: "updates", label: tr("可更新 ({n})", "Updates ({n})", { n: libraryView.counts.updates }) },
                  { id: "local", label: tr("本地导入 ({n})", "Local Imports ({n})", { n: libraryView.counts.local }) },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="kl-market-pill"
                  data-active={libraryFilter === f.id ? "true" : "false"}
                  onClick={() => setLibraryFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>

            {localLoading ? (
              <div className="kl-market-empty">{tr("正在读取我的资源库…", "Loading My Library…")}</div>
            ) : !visibleLibraryEntries.length ? (
              <div className="kl-market-empty">
                <div className="kl-market-empty-title">
                  {libraryFilter === "not_installed"
                    ? tr("账号已拥有的资源均已安装到此设备", "Everything in your library is already installed here")
                    : libraryFilter === "updates"
                      ? tr("当前设备上的资源均已是最新版本", "All installed resources are up to date")
                      : libraryFilter === "local"
                        ? tr("暂无本地文件导入记录", "No local file imports")
                        : tr("资源库暂无条目", "Your Library is empty")}
                </div>
                {tr("从广场或团队获取资源后，会自动归档至你的账号持有库，支持跨设备随时重装。", "Resources you get from Marketplace or Teams are saved to your account library for 1-click install on any device.")}
              </div>
            ) : (
              <div className="kl-market-grid">
                {visibleLibraryEntries.map((entry) => {
                  const { state, record: rec, libraryItem } = entry;
                  const statusBadge = renderStateBadge(state);
                  const isTeam = entry.originScope === "space";
                  const detached = isTeam && (
                    state.availability === "space_access_lost"
                    || Boolean(entry.spaceId && detachedSpaceIds.has(entry.spaceId))
                  );
                  const canInspectEntry =
                    canInstall
                    && state.compatible
                    && entry.originScope !== "file"
                    && !detached
                    && state.availability !== "removed"
                    && (!isTeam || (cloudSignedIn && Boolean(entry.spaceId)))
                    && (!rec || isCurrentSource(rec, serverUrl));
                  const sourceLabel = entry.originScope === "file"
                    ? tr("本地文件", "Local file")
                    : isTeam
                      ? entry.spaceName || tr("团队分享", "Team share")
                      : tr("公开广场", "Marketplace");
                  const deviceStateText = state.deviceState === "unknown_offline"
                    ? tr("{device}离线，暂无法读取安装态", "{device} is offline", { device: deviceLabel })
                    : state.deviceState === "installed"
                      ? state.updateState === "update_available" && state.latestVersion
                        ? tr("{device}已装 v{cur} · 可更新至 v{next}", "On {device}: v{cur} → v{next} available", {
                            device: deviceLabel,
                            cur: state.installedVersion || "?",
                            next: state.latestVersion,
                          })
                        : state.enabledState === "disabled"
                          ? tr("{device}已装{ver} · 已停用", "On {device}{ver} · Disabled", {
                              device: deviceLabel,
                              ver: state.installedVersion ? ` v${state.installedVersion}` : "",
                            })
                          : state.enabledState === "enabled"
                            ? tr("{device}已装{ver} · 已启用", "On {device}{ver} · Enabled", {
                                device: deviceLabel,
                                ver: state.installedVersion ? ` v${state.installedVersion}` : "",
                              })
                            : tr("{device}已装{ver}", "Installed on {device}{ver}", {
                                device: deviceLabel,
                                ver: state.installedVersion ? ` v${state.installedVersion}` : "",
                              })
                      : tr("{device}未安装", "Not installed on {device}", { device: deviceLabel });
                  const installedPlugin = entry.kind === "plugin" && state.resources[0]?.kind === "plugin"
                    ? index.plugins.get(state.resources[0].id)
                    : undefined;
                  const installedMinAppVersion = installedPlugin
                    ? extractMinAppVersion({
                        minAppVersion: installedPlugin.manifest.minAppVersion,
                        enginesKeyline: installedPlugin.manifest.engines?.keyline,
                      })
                    : undefined;

                  return (
                    <article key={entry.key} className="kl-market-card">
                      <div className="kl-market-card-head">
                        <div
                          className="kl-market-card-icon"
                          data-has-image={entry.icon?.startsWith("data:image/") ? "true" : "false"}
                          aria-hidden="true"
                        >
                          {renderMarketplaceIcon(entry.icon, entry.kind)}
                        </div>
                        <div className="kl-market-card-head-main">
                          <div className="kl-market-card-title-row">
                            <span className="kl-market-card-title" title={entry.title}>{entry.title}</span>
                            {statusBadge && <div className="kl-market-card-status">{statusBadge}</div>}
                          </div>
                          <div className="kl-market-card-byline">
                            {entry.authorName && (
                              <>
                                <span className="kl-market-byline-author" title={`@${entry.authorName}`}>@{entry.authorName}</span>
                                <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                              </>
                            )}
                            <span className="kl-market-byline-ver">
                              v{state.latestVersion ?? state.installedVersion ?? libraryItem?.acquiredVersion ?? rec?.version ?? "1.0.0"}
                            </span>
                            <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                            <span className="kl-market-byline-author">{sourceLabel}</span>
                          </div>
                        </div>
                      </div>

                      {entry.summary && <p className="kl-market-card-summary">{entry.summary}</p>}

                      <div className="kl-market-dual-state">
                        <div className="kl-market-dual-row">
                          <span className="kl-market-dual-label">{tr("账号持有", "Account")}</span>
                          <span>
                            {entry.sourceKind === "local_file"
                              ? tr("仅本机导入 · {date}", "Local import · {date}", { date: new Date(entry.acquiredAt).toLocaleDateString(getIntlLocale()) })
                              : entry.lastAcquiredDeviceName
                                ? tr("已获取 · 上次于「{dev}」({date})", "Owned · last on {dev} ({date})", {
                                    dev: entry.lastAcquiredDeviceName,
                                    date: new Date(entry.lastAcquiredAt).toLocaleDateString(getIntlLocale()),
                                  })
                                : tr("已获取 · {date}", "Owned · {date}", {
                                    date: new Date(entry.acquiredAt).toLocaleDateString(getIntlLocale()),
                                  })}
                          </span>
                        </div>
                        <div className="kl-market-dual-row" data-state={state.deviceState}>
                          <span className="kl-market-dual-label">{tr("设备状态", "Device")}</span>
                          <span>{deviceStateText}</span>
                        </div>
                      </div>

                      <div className="kl-market-chips">
                        <span className="kl-market-chip" data-kind="true">{getKindLabel(entry.kind, tr)}</span>
                        {rec && summarizeCountsChips(recordCounts(rec), tr, entry.kind).map((chip) => (
                          <span key={chip} className="kl-market-chip">{chip}</span>
                        ))}
                        {installedMinAppVersion && (
                          <span className="kl-market-chip is-mono">{formatMinAppVersionLabel(installedMinAppVersion)}</span>
                        )}
                        {state.availability === "removed" && (
                          <span className="kl-market-badge">{tr("原条目已下架，保留快照", "Listing removed")}</span>
                        )}
                        {detached && <span className="kl-market-badge">{tr("分享已失效", "Share unavailable")}</span>}
                      </div>

                      <div className="kl-market-card-footer">
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          {canInspectEntry && state.deviceState === "installed" && state.primaryAction !== "update" && (
                            <Button
                              size="small"
                              variant="text"
                              onClick={() => onOpenInspect({
                                slug: entry.slug,
                                spaceId: entry.spaceId,
                                spaceName: entry.spaceName,
                                expectedTemplateId: entry.templateId,
                              })}
                            >
                              {state.partialInstall ? tr("补装缺失项", "Install missing") : tr("查看来源", "View source")}
                            </Button>
                          )}
                          {libraryItem && (
                            <Button
                              size="small"
                              variant="text"
                              disabled={busySlug === entry.slug}
                              onClick={() => setRemoveLibraryTarget(entry)}
                            >
                              {tr("移出持有库", "Remove")}
                            </Button>
                          )}
                        </div>
                        <div className="kl-market-card-actions">
                          {rec && !(rec.start?.kind === "automation" && state.resources.every((r) => r.kind === "automation")) && (
                            <PackStartActions start={rec.start} resources={state.latestResources} onStart={onStart} compact />
                          )}
                          {canLocalPack && rec && state.latestResources.length > 0 && (
                            <Button size="small" variant="text" onClick={() => onOpenShare(shareFromRecord(rec, state.latestResources))}>
                              {tr("Remix 分享", "Remix & Share")}
                            </Button>
                          )}
                          {state.primaryAction === "update" && canInspectEntry ? (
                            <Button
                              size="small"
                              variant="filled"
                              onClick={() => onOpenInspect({
                                slug: entry.slug,
                                spaceId: entry.spaceId,
                                spaceName: entry.spaceName,
                                expectedTemplateId: entry.templateId,
                              })}
                            >
                              {tr("更新", "Update")}
                            </Button>
                          ) : state.primaryAction === "enable" && state.resources[0] ? (
                            <Button
                              size="small"
                              variant="glass"
                              disabled={busySlug === entry.slug}
                              onClick={() => void handleQuickEnable(state.resources[0], entry.slug)}
                            >
                              {tr("启用", "Enable")}
                            </Button>
                          ) : state.primaryAction === "cloud_install" && canInspectEntry ? (
                            <Button
                              size="small"
                              variant="filled"
                              onClick={() => onOpenInspect({
                                slug: entry.slug,
                                spaceId: entry.spaceId,
                                spaceName: entry.spaceName,
                                expectedTemplateId: entry.templateId,
                              })}
                            >
                              {tr("☁ 安装", "☁ Install")}
                            </Button>
                          ) : state.resources.length > 0 ? (
                            <ManageResources items={state.resources} onManage={onManage} />
                          ) : state.primaryAction === "readonly_not_installed" ? (
                            <span className="kl-market-readonly-hint">
                              {tr("目标设备未装", "Not on device")}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
