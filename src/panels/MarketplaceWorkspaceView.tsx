import { PackStartActions, type LaunchPack } from "./PackStartActions";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button, ConfirmModal, Menu } from "../../packages/ui/index.js";
import { KEYLINE_APP_VERSION } from "../../packages/agent/diagnostics-updater.ts";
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
  catalogResources, filterCatalog, indexResources, isCurrentSource, recordCounts, recordResources,
  shareFromRecord, type ManagedResource, type ResourceTarget, type WorkspaceResources,
} from "./marketplace-resources";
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
    return item.compatibility?.connectorProvider ? "0.4.3" : "0.4.0";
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

export function useMarketplaceInventory(
  enabled: boolean,
  { partners, playbooks, tools, automations }: Omit<WorkspaceResources, "plugins" | "skills">,
  refreshSeq: number,
  serverUrl?: string,
) {
  const { locale } = useI18n();
  const [installedRecords, setInstalledRecords] = useState<InstalledTemplateRecord[]>([]);
  const [plugins, setPlugins] = useState<KeylinePluginRecord[]>([]);
  const [skills, setSkills] = useState<WorkspaceResources["skills"]>([]);
  const [localLoading, setLocalLoading] = useState(true);
  const [localError, setLocalError] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const index = useMemo(() => indexResources({
    partners, playbooks, tools, automations,
    plugins: plugins.map(p => ({ slug: p.slug, name: localizePluginManifest(p.manifest, locale).name })),
    skills,
  }, plugins), [partners, playbooks, tools, automations, skills, plugins, locale]);
  // Receipts and live local resources are independent of search and of cloud availability.
  useEffect(() => {
    if (!enabled) {
      setInstalledRecords([]);
      setPlugins([]);
      setSkills([]);
      setLocalLoading(true);
      return;
    }
    let cancelled = false;
    setLocalLoading(true);
    setLocalError(false);
    void Promise.allSettled([
      workspaceRpc<{ records: InstalledTemplateRecord[] }>("marketplace_installed_list"),
      workspaceRpc<KeylinePluginRecord[]>("plugins_list"),
      workspaceRpc<WorkspaceResources["skills"]>("skills_list"),
    ]).then(([history, pluginList, skillList]) => {
      if (cancelled) return;
      setLocalLoading(false);
      setInstalledRecords(history.status === "fulfilled" ? history.value.records ?? [] : []);
      setPlugins(pluginList.status === "fulfilled" ? pluginList.value.filter(p => p.slug && p.manifest) : []);
      setSkills(skillList.status === "fulfilled" ? skillList.value.map(({ id, name }) => ({ id, name })) : []);
      setLocalError([history, pluginList, skillList].some(result => result.status === "rejected"));
    });
    return () => { cancelled = true; };
  }, [enabled, refreshSeq, retrySeq, serverUrl]);

  return { installedRecords, index, localLoading, localError, retry: () => setRetrySeq(n => n + 1) };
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

export interface MarketplaceWorkspaceViewProps {
  onStart?: LaunchPack;
  inventory: ReturnType<typeof useMarketplaceInventory>;
  serverUrl?: string;
  onManage: (target: ResourceTarget) => void;
  cloudSignedIn: boolean;
  canShare?: boolean;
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
  onManage,
  onStart,
  cloudSignedIn,
  canShare = true,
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
  const { installedRecords, index, localLoading, localError, retry } = inventory;
  const [tab, setTab] = useState<MarketplaceTab>("discover");
  const [teamId, setTeamId] = useState("");
  const team = directory.teams.find(t => t.id === teamId) ?? directory.teams[0];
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
          team && canShare && isTauri() ? (
            <Button size="small" variant="filled"
              onClick={() => onOpenShare({ defaultVisibility: "space", teamId: team.id })}>
              {tr("分享资源", "Share resources")}
            </Button>
          ) : undefined
        ) : (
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
        )}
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
            {availableUpdates.length > 0
              ? tr("获取记录 ({n} 更新)", "History ({n} updates)", { n: availableUpdates.length })
              : tr("获取记录", "History")}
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
              <TeamResources team={team} canShare={canShare} onInspect={isTauri() ? onOpenInspect : undefined}
                renderManagement={isTauri() ? teamResourceManager(inventory, onManage, serverUrl) : undefined} />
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
                const { live, localPlugin } = catalogResources(item, installedRecords, index, serverUrl);
                const resources = localPlugin ? [localPlugin] : live;
                const isInstalled = resources.length > 0;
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
                          <button type="button" className="kl-market-card-title kl-market-source-link"
                            title={item.title} onClick={() => onOpenInspect({ slug: item.slug, expectedTemplateId: item.id })}>{item.title}</button>
                          {(isInstalled || item.official) && (
                            <div className="kl-market-card-status">
                              {isInstalled ? (
                                <span className="kl-market-badge" data-tone="official">
                                  {localPlugin ? tr("已安装", "Installed") : tr("已获取", "Acquired")}
                                </span>
                              ) : item.official ? (
                                <span className="kl-market-badge" data-tone="official">{tr("官方精选", "Official")}</span>
                              ) : null}
                            </div>
                          )}
                        </div>
                        <div className="kl-market-card-byline">
                          <span className="kl-market-byline-author" title={`@${item.authorName}`}>@{item.authorName}</span>
                          <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                          <span className="kl-market-byline-ver">v{item.version}</span>
                          {isInstalled && item.official && (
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
                        {resources.length > 0 ? (
                          <ManageResources items={resources} onManage={onManage} />
                        ) : (
                          <Button size="small" variant="filled" onClick={() => onOpenInspect({ slug: item.slug, expectedTemplateId: item.id })}>
                            {item.kind === "plugin" ? tr("查看并安装", "View & Install") : tr("查看并获取", "View & Get")}
                          </Button>
                        )}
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
              <Button variant="filled" onClick={() => onOpenShare()}>
                {tr("打包发布模板", "Package & publish template")}
              </Button>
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
          localLoading ? (
            <div className="kl-market-empty">{tr("正在读取获取记录…", "Loading history…")}</div>
          ) : !installedRecords.length ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">{tr("暂无获取记录", "No acquisitions yet")}</div>
              {tr("从广场、团队或模板包获取资源后，可以在这里查看来源和版本。", "Resources acquired from the marketplace, your teams, or template files will appear here.")}
            </div>
          ) : (
            <div className="kl-market-grid">
              {installedRecords.map(rec => {
                const { latest, live, localPlugin } = recordResources(rec, index);
                const resources = localPlugin ? [localPlugin] : live;
                const installedPlugin = rec.templateKind === "plugin" && latest[0]?.kind === "plugin"
                  ? index.plugins.get(latest[0].id) : undefined;
                const icon = installedPlugin?.iconDataUrl;
                const installedMinAppVersion = installedPlugin
                  ? extractMinAppVersion({
                      minAppVersion: installedPlugin.manifest.minAppVersion,
                      enginesKeyline: installedPlugin.manifest.engines?.keyline,
                    })
                  : undefined;
                const team = rec.originScope === "space";
                const detached = team && Boolean(rec.originSpaceId && detachedSpaceIds.has(rec.originSpaceId));
                const canInspect = isCurrentSource(rec, serverUrl) && !detached && (!team || (cloudSignedIn && rec.originSpaceId));
                const update = canInspect && team && !localPlugin ? availableUpdates.find(u =>
                  u.spaceId === rec.originSpaceId && (rec.templateId ? u.templateId === rec.templateId : u.slug === rec.templateSlug)
                ) : undefined;
                const source = rec.source === "file" ? tr("本地文件", "Local file")
                  : team ? rec.originSpaceName || tr("团队分享", "Team share") : tr("广场", "Marketplace");
                return (
                  <article key={rec.id} className="kl-market-card">
                    <div className="kl-market-card-head">
                      <div className="kl-market-card-icon" data-has-image={icon ? "true" : "false"} aria-hidden="true">
                        {renderMarketplaceIcon(icon, rec.templateKind)}
                      </div>
                      <div className="kl-market-card-head-main">
                        <div className="kl-market-card-title-row">
                          <span className="kl-market-card-title" title={rec.templateTitle}>{rec.templateTitle}</span>
                          {update && (
                            <div className="kl-market-card-status">
                              <span className="kl-market-badge" data-tone="warn">{tr("有新版 v{v}", "Update v{v}", { v: update.latestVersion })}</span>
                            </div>
                          )}
                        </div>
                        <div className="kl-market-card-byline">
                          {rec.authorName && (
                            <>
                              <span className="kl-market-byline-author" title={`@${rec.authorName}`}>@{rec.authorName}</span>
                              <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                            </>
                          )}
                          <span className="kl-market-byline-ver">v{rec.version}</span>
                          <span className="kl-market-byline-dot" aria-hidden="true">·</span>
                          <span className="kl-market-byline-author">{source}</span>
                        </div>
                      </div>
                    </div>
                    <div className="kl-market-record-meta">
                      <span>{tr("获取于 {date}", "Acquired {date}", { date: new Date(rec.installedAt).toLocaleString(getIntlLocale()) })}</span>
                      {rec.previousVersions?.length ? (
                        <span>{tr("历史版本 {versions}", "Previous versions {versions}", { versions: rec.previousVersions.map(v => "v" + v).join(", ") })}</span>
                      ) : null}
                      {rec.remixedFrom && (
                        <span>{tr("Remix 自 {name}", "Remixed from {name}", { name: rec.remixedFrom.title })}</span>
                      )}
                    </div>
                    <div className="kl-market-chips">
                      <span className="kl-market-chip" data-kind="true">{getKindLabel(rec.templateKind, tr)}</span>
                      {summarizeCountsChips(recordCounts(rec), tr, rec.templateKind).map(chip => <span key={chip} className="kl-market-chip">{chip}</span>)}
                      {installedMinAppVersion && (
                        <span className="kl-market-chip is-mono">{formatMinAppVersionLabel(installedMinAppVersion)}</span>
                      )}
                      {detached && <span className="kl-market-badge">{tr("分享已失效", "Share unavailable")}</span>}
                      {localPlugin && <span className="kl-market-badge">{tr("本机已另行安装", "Installed separately")}</span>}
                      {!localError && !resources.length && <span className="kl-market-badge">{tr("当前工作区未找到", "Not in this workspace")}</span>}
                    </div>
                    {(canInspect || resources.length > 0) && (
                      <div className="kl-market-card-footer">
                        {canInspect && (
                          <Button size="small" variant="text" onClick={() => onOpenInspect({
                            slug: update?.slug ?? rec.templateSlug,
                            spaceId: rec.originSpaceId,
                            spaceName: rec.originSpaceName,
                            expectedTemplateId: rec.templateId,
                          })}>
                            {resources.length ? tr("查看来源", "View source") : tr("重新获取", "Get again")}
                          </Button>
                        )}
                        <div className="kl-market-card-actions">
                          {!(rec.start?.kind === "automation" && resources.every(r => r.kind === "automation")) && (
                            <PackStartActions start={rec.start} resources={latest} onStart={onStart} compact />
                          )}
                          {latest.length > 0 && (
                            <Button size="small" variant="text" onClick={() => onOpenShare(shareFromRecord(rec, latest))}>
                              {tr("Remix 分享", "Remix & Share")}
                            </Button>
                          )}
                          <ManageResources items={resources} onManage={onManage} />
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )
        )}
      </div>
    </div>
  );
}
