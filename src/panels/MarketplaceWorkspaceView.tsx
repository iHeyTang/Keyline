import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { Button, ConfirmModal } from "../../packages/ui/index.js";
import { localizePluginManifest } from "../../packages/agent/plugins/plugin-i18n.ts";
import type { KeylinePluginRecord } from "../../packages/agent/protocol.ts";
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
import { DeskHeader } from "./DeskHeader";
import { arrayBufferToBase64 } from "./MicroToolModals";
import { resolvePluginVersionState } from "./plugin-version-state";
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
];

const KIND_LABELS: Record<string, { zh: string; en: string }> = {
  bundle: { zh: "场景套件", en: "Bundle" },
  plugin: { zh: "能力插件", en: "Plugin" },
  partner: { zh: "AI 伙伴", en: "AI Partner" },
  playbook: { zh: "快捷指令", en: "Quick Action" },
  tool: { zh: "小工具", en: "Micro-Tool" },
  skill: { zh: "技能", en: "Skill" },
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

function summarizeCountsChips(counts: KpackCounts, tr: ReturnType<typeof useI18n>["tr"]): string[] {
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
  if ((counts.plugins ?? 0) > 0) {
    const n = counts.plugins ?? 0;
    chips.push(tr("{n} 能力插件", n === 1 ? "{n} Plugin" : "{n} Plugins", { n }));
  }
  if (counts.skills > 0) {
    chips.push(tr("{n} 技能", counts.skills === 1 ? "{n} Skill" : "{n} Skills", { n: counts.skills }));
  }
  if (counts.automations > 0) {
    chips.push(tr("{n} 自动化草稿", counts.automations === 1 ? "{n} Automation Draft" : "{n} Automation Drafts", { n: counts.automations }));
  }
  return chips;
}

export interface MarketplaceWorkspaceViewProps {
  cloudSignedIn: boolean;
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
  cloudSignedIn,
  onOpenTeams,
  directory,
  refreshSeq,
  initialKind,
  onConsumeInitialKind,
  onOpenInspect,
  onOpenShare,
  onOpenCloudSignIn,
}: MarketplaceWorkspaceViewProps) {
  const { tr, locale } = useI18n();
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
    onConsumeInitialKind?.();
  }, [initialKind, onConsumeInitialKind]);

  const [loading, setLoading] = useState(false);
  const [catalog, setCatalog] = useState<MarketplaceCatalogItem[]>([]);
  const [mineItems, setMineItems] = useState<MarketplaceCatalogItem[]>([]);
  const [installedRecords, setInstalledRecords] = useState<InstalledTemplateRecord[]>([]);
  const [availableUpdates, setAvailableUpdates] = useState<SpaceTemplateUpdateAvailable[]>([]);
  const [installedPlugins, setInstalledPlugins] = useState<KeylinePluginRecord[]>([]);
  const [installedPluginsBySlug, setInstalledPluginsBySlug] = useState<Record<string, KeylinePluginRecord>>({});
  const [cloudPluginsBySlug, setCloudPluginsBySlug] = useState<Record<string, MarketplaceCatalogItem>>({});
  const [detachedSpaceIds, setDetachedSpaceIds] = useState<Set<string>>(() => new Set());
  const [cloudReachable, setCloudReachable] = useState(true);
  const [cloudNotice, setCloudNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [unpublishTarget, setUnpublishTarget] = useState<MarketplaceCatalogItem | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);


  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadData = useCallback(async () => {
    // The team tab uses the same account-scoped catalog as My teams, independently of the host.
    if (tab === "team") return;
    setLoading(true);
    setActionError(null);
    try {
      const pluginsPromise = workspaceRpc<KeylinePluginRecord[]>("plugins_list")
        .then((list) => {
          const valid = Array.isArray(list) ? list.filter((p) => Boolean(p?.slug && p?.manifest)) : [];
          const map: Record<string, KeylinePluginRecord> = {};
          for (const p of valid) {
            map[p.slug] = p;
          }
          setInstalledPlugins(valid);
          setInstalledPluginsBySlug(map);
        })
        .catch(() => {});

      if (tab === "discover" || tab === "official") {
        const res = await workspaceRpc<MarketplaceCatalogListResult>("marketplace_catalog_list", {
          q: query.trim() || undefined,
          kind: kindFilter,
          category: categoryFilter,
          officialOnly: tab === "official",
          sort: sortMode,
        });
        const nextItems = res.items ?? [];
        setCatalog(nextItems);
        setCloudReachable(res.cloudReachable !== false);
        setCloudNotice(res.cloudError ?? null);
        if (nextItems.some((i) => i.kind === "plugin")) {
          setCloudPluginsBySlug((prev) => {
            const next = { ...prev };
            for (const i of nextItems) {
              if (i.kind === "plugin") next[i.slug] = i;
            }
            return next;
          });
        }
      } else if (tab === "mine") {
        const res = await workspaceRpc<{ signedIn: boolean; items: MarketplaceCatalogItem[] }>(
          "marketplace_mine_list",
        );
        setMineItems(res.items ?? []);
      } else if (tab === "installed") {
        const [res, cloudPlugRes] = await Promise.all([
          workspaceRpc<{ records: InstalledTemplateRecord[] }>("marketplace_installed_list"),
          workspaceRpc<MarketplaceCatalogListResult>("marketplace_catalog_list", {
            kind: "plugin",
            limit: 50,
          }).catch(() => null),
        ]);
        setInstalledRecords(res.records ?? []);
        if (cloudPlugRes?.items) {
          const cloudMap: Record<string, MarketplaceCatalogItem> = {};
          for (const item of cloudPlugRes.items) {
            if (item.kind === "plugin") cloudMap[item.slug] = item;
          }
          setCloudPluginsBySlug(cloudMap);
        }
        if (cloudSignedIn) {
          const upd = await workspaceRpc<{
            updates: SpaceTemplateUpdateAvailable[];
            detachedSpaceIds: string[];
          }>("marketplace_check_updates").catch(() => null);
          if (upd) {
            setAvailableUpdates(upd.updates ?? []);
            setDetachedSpaceIds(new Set(upd.detachedSpaceIds ?? []));
          }
        }
      }
      await pluginsPromise;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [tab, query, kindFilter, categoryFilter, sortMode, cloudSignedIn]);

  // Background check for space template updates so badge stays fresh
  useEffect(() => {
    if (!cloudSignedIn) {
      setAvailableUpdates([]);
      return;
    }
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
  }, [cloudSignedIn, refreshSeq]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadData();
    }, query ? 220 : 0);
    return () => window.clearTimeout(timer);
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
      setActionError(err instanceof Error ? err.message : tr("读取 .kpack / .kplugin 文件失败。", "Failed to read .kpack / .kplugin file."));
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
        accept=".kpack,.kplugin,.zip"
        style={{ display: "none" }}
        onChange={(e) => void handleImportFileChange(e)}
      />

      <DeskHeader
        title={tr("模板广场", "Marketplace")}
        subtitle={tr(
          "发现、安装并一键 Remix 能力插件 (.kplugin)、伙伴、快捷指令、.ktool 小工具、技能与场景套件",
          "Discover, install, and Remix Plugins (.kplugin), Partners, Quick Actions, .ktool Micro-Tools, Skills, and Bundles",
        )}
        actions={tab === "team" ? (
          team && isTauri() ? (
            <Button size="small" variant="filled"
              onClick={() => onOpenShare({ defaultVisibility: "space", teamId: team.id })}>
              {tr("分享资源", "Share resources")}
            </Button>
          ) : undefined
        ) : (
          <div className="kl-market-header-actions">
            <Button size="small" variant="glass" onClick={() => fileInputRef.current?.click()}>
              {tr("导入 .kpack / .kplugin", "Import .kpack / .kplugin")}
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
            {tr("团队资源", "Team resources")}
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
              ? tr("已装与 Remix ({n} 更新)", "Installed ({n} updates)", { n: availableUpdates.length })
              : tr("已装与 Remix", "Installed & Remixes")}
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
            placeholder={tr("搜索伙伴、指令、小工具、标签或作者…", "Search Partners, Quick Actions, Micro-Tools, tags, or authors…")}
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
              <div className="kl-market-empty-title">{tr("登录后查看团队资源", "Sign in to see team resources")}</div>
              <Button variant="filled" onClick={onOpenCloudSignIn}>{tr("登录 Keyline", "Sign in to Keyline")}</Button>
            </div>
          ) : team ? (
            <div className="kl-team-body">
              <TeamResources team={team} onInspect={isTauri() ? onOpenInspect : undefined}
                refreshSeq={refreshSeq} onChanged={directory.refresh} />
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
              <div className="kl-market-empty-title">{tr("加入团队后，可在这里使用共享的伙伴、技能和工具。", "Join a team to use shared partners, skills and tools here.")}</div>
              <Button variant="filled" onClick={onOpenTeams}>{tr("创建或加入团队", "Create or join a team")}</Button>
            </div>
          )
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
          loading && catalog.length === 0 ? (
            <div className="kl-market-empty">{tr("正在加载模板广场…", "Loading Marketplace…")}</div>
          ) : catalog.length === 0 ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">
                {!cloudReachable
                  ? tr("暂无法连接到云端模板广场", "Unable to reach Cloud Marketplace")
                  : tab === "official"
                    ? tr("暂无官方精选模板", "No official picks yet")
                    : tr("暂无匹配的模板", "No matching templates")}
              </div>
              <div>
                {!cloudReachable
                  ? tr("请检查网络或云端服务连接，也可以直接点击右上角导入本地 .kpack 文件。", "Check your network or cloud connection, or import a local .kpack file from the top right.")
                  : tab === "official"
                    ? tr("云端官方精选模板上架后会展示在这里，你也可以切到「发现广场」或导入本地 .kpack。", "Official picks will appear here once published. You can also browse Discover or import a local .kpack.")
                    : tr("试试切换筛选条件，或点击右上角把自己的伙伴与工具打包成第一个模板。", "Try adjusting your filters, or package your Partners and Micro-Tools into a template from the top right.")}
              </div>
            </div>
          ) : (
            <div className="kl-market-grid">
              {catalog.map((item) => {
                const chips = summarizeCountsChips(item.counts, tr);
                const localPluginVer = item.kind === "plugin"
                  ? installedPluginsBySlug[item.slug]?.manifest.version
                  : undefined;
                const pluginVersionState = item.kind === "plugin"
                  ? resolvePluginVersionState(item.version, localPluginVer)
                  : "not_installed";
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
                          <span className="kl-market-card-title" title={item.title}>{item.title}</span>
                        </div>
                        <div className="kl-market-card-meta">
                          <span className="kl-market-badge" data-tone="accent">
                            {getKindLabel(item.kind, tr)}
                          </span>
                          {item.official && (
                            <span className="kl-market-badge" data-tone="official">{tr("官方精选", "Official")}</span>
                          )}
                          {pluginVersionState === "upgrade" && (
                            <span className="kl-market-badge" data-tone="warn">{tr("有更新", "Update")}</span>
                          )}
                          {pluginVersionState === "up_to_date" && (
                            <span className="kl-market-badge" data-tone="official">{tr("已是最新", "Up to Date")}</span>
                          )}
                          {pluginVersionState === "local_newer" && (
                            <span className="kl-market-badge">
                              {tr("本地 v{version}", "Local v{version}", { version: localPluginVer ?? "" })}
                            </span>
                          )}
                          <span>@{item.authorName}</span>
                          <span>v{item.version}</span>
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
                      {chips.map((c) => (
                        <span key={c} className="kl-market-chip">{c}</span>
                      ))}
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
                        <Button
                          size="small"
                          variant={
                            item.kind === "plugin" && (pluginVersionState === "up_to_date" || pluginVersionState === "local_newer")
                              ? "glass"
                              : "filled"
                          }
                          onClick={() => onOpenInspect({ slug: item.slug })}
                        >
                          {item.kind === "plugin"
                            ? pluginVersionState === "upgrade"
                              ? tr("查看 & 更新", "Inspect & Update")
                              : (pluginVersionState === "up_to_date" || pluginVersionState === "local_newer")
                                ? tr("查看详情", "View Details")
                                : tr("查看 & 安装", "Inspect & Install")
                            : tr("查看 & Remix", "Inspect & Remix")}
                        </Button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )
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
              <div className="kl-market-empty-title">{tr("你还没有发布过云端模板", "You haven't published any cloud templates yet")}</div>
              <p style={{ margin: "6px 0 14px" }}>
                {tr(
                  "将你调教好的伙伴、快捷指令或 A2UI 小工具打包分享，一键生成网页链接发给朋友或上架广场。",
                  "Package your Partners, Quick Actions, or A2UI Micro-Tools to share via web link or publish to the Marketplace.",
                )}
              </p>
              <Button variant="filled" onClick={() => onOpenShare()}>
                {tr("立即打包发布第一个模板", "Package & Publish First Template")}
              </Button>
            </div>
          ) : (
            <div className="kl-market-grid">
              {mineItems.map((item) => (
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
                      <div className="kl-market-card-title">{item.title}</div>
                      <div className="kl-market-card-meta">
                        <span className="kl-market-badge" data-tone={item.visibility === "public" ? "accent" : undefined}>
                          {item.visibility === "public" ? tr("公开广场", "Public") : tr("仅持链接可见", "Unlisted")}
                        </span>
                        {item.moderationStatus === "pending" && (
                          <span className="kl-market-badge" data-tone="warn">{tr("待审核", "Pending Review")}</span>
                        )}
                        <span>v{item.version}</span>
                      </div>
                    </div>
                  </div>
                  <p className="kl-market-card-summary">{item.summary}</p>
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
              ))}
            </div>
          )
        )}

        {tab === "installed" && (() => {
          const trackedPluginSlugs = new Set<string>();
          for (const rec of installedRecords) {
            if (rec.templateKind === "plugin") {
              const slug = rec.entityIds.plugins?.[0] || rec.templateSlug;
              if (slug) trackedPluginSlugs.add(slug);
            }
          }
          const extraLocalPlugins = installedPlugins.filter((p) => !trackedPluginSlugs.has(p.slug));
          const hasAnyInstalled = installedRecords.length > 0 || extraLocalPlugins.length > 0;

          if (!hasAnyInstalled) {
            return (
              <div className="kl-market-empty">
                <div className="kl-market-empty-title">{tr("还没有已安装的插件或模板", "No installed plugins or templates yet")}</div>
                <div>
                  {tr(
                    "去「发现广场」或「官方精选」安装能力插件或一键 Remix 套件，安装后可在这里查看版本、检查更新或打包分享。",
                    "Install plugins or Remix bundles from Discover or Official Picks. Installed items appear here so you can check versions, update, or share.",
                  )}
                </div>
              </div>
            );
          }

          return (
            <div className="kl-market-grid">
              {installedRecords.map((rec) => {
                const isStandalonePluginRec = rec.templateKind === "plugin";
                const pluginSlug = isStandalonePluginRec
                  ? (rec.entityIds.plugins?.[0] || rec.templateSlug)
                  : undefined;
                const livePlugin = pluginSlug ? installedPluginsBySlug[pluginSlug] : undefined;
                const localizedManifest = livePlugin ? localizePluginManifest(livePlugin.manifest, locale) : undefined;
                const cloudPlugin = pluginSlug ? cloudPluginsBySlug[pluginSlug] : undefined;
                const liveVersion = localizedManifest?.version || rec.version;
                const cloudVersionState = isStandalonePluginRec && livePlugin && cloudPlugin
                  ? resolvePluginVersionState(cloudPlugin.version, liveVersion)
                  : "not_installed";

                const pendingSpaceUpdate =
                  rec.originScope === "space" && rec.originSpaceId
                    ? availableUpdates.find(
                        (u) =>
                          u.spaceId === rec.originSpaceId
                          && (u.slug === rec.templateSlug || (rec.templateId && u.templateId === rec.templateId)),
                      )
                    : undefined;
                const isOriginDetached = Boolean(rec.originSpaceId && detachedSpaceIds.has(rec.originSpaceId));
                const cardIcon = livePlugin?.iconDataUrl || cloudPlugin?.icon;
                const cardTitle = localizedManifest?.name || rec.templateTitle;
                const cardSummary = localizedManifest?.tagline || cloudPlugin?.summary;
                const cardDate = livePlugin?.updatedAt || livePlugin?.installedAt || rec.installedAt;

                return (
                <article key={rec.id} className="kl-market-card">
                  <div className="kl-market-card-head">
                    <div
                      className="kl-market-card-icon"
                      data-has-image={cardIcon?.startsWith("data:image/") ? "true" : "false"}
                      aria-hidden="true"
                    >
                      {renderMarketplaceIcon(cardIcon, rec.templateKind)}
                    </div>
                    <div className="kl-market-card-head-main">
                      <div className="kl-market-card-title">{cardTitle}</div>
                      <div className="kl-market-card-meta">
                        <span className="kl-market-badge" data-tone="accent">
                          {getKindLabel(rec.templateKind, tr)}
                        </span>
                        {rec.originScope === "space" && (
                          <span className="kl-market-badge" data-tone={isOriginDetached ? "warn" : "official"}>
                            {isOriginDetached
                              ? tr("已离开团队", "Team disconnected")
                              : tr("来自「{name}」", "From \"{name}\"", {
                                  name: rec.originSpaceName || tr("团队", "Team"),
                                })}
                          </span>
                        )}
                        {isStandalonePluginRec && !livePlugin && (
                          <span className="kl-market-badge">{tr("已卸载", "Uninstalled")}</span>
                        )}
                        {isStandalonePluginRec && livePlugin && !livePlugin.enabled && (
                          <span className="kl-market-badge">{tr("已停用", "Disabled")}</span>
                        )}
                        {pendingSpaceUpdate ? (
                          <span className="kl-market-badge" data-tone="warn">
                            {tr("有新版 v{v}", "Update v{v}", { v: pendingSpaceUpdate.latestVersion })}
                          </span>
                        ) : cloudVersionState === "upgrade" && cloudPlugin ? (
                          <span className="kl-market-badge" data-tone="warn">
                            {tr("有新版 v{v}", "Update v{v}", { v: cloudPlugin.version })}
                          </span>
                        ) : cloudVersionState === "up_to_date" ? (
                          <span className="kl-market-badge" data-tone="official">
                            {tr("已是最新", "Up to Date")}
                          </span>
                        ) : cloudVersionState === "local_newer" ? (
                          <span className="kl-market-badge">
                            {tr("本地版本更新", "Newer Local")}
                          </span>
                        ) : null}
                        <span>v{liveVersion}</span>
                        {rec.authorName && <span>{tr("· {name}", "· {name}", { name: rec.authorName })}</span>}
                      </div>
                    </div>
                  </div>
                  {cardSummary && (
                    <p className="kl-market-card-summary">{cardSummary}</p>
                  )}
                  {!isStandalonePluginRec && (
                    <div className="kl-market-chips">
                      {rec.entityIds.partners.length > 0 && (
                        <span className="kl-market-chip">
                          {tr("{n} 伙伴", rec.entityIds.partners.length === 1 ? "{n} Partner" : "{n} Partners", { n: rec.entityIds.partners.length })}
                        </span>
                      )}
                      {rec.entityIds.playbooks.length > 0 && (
                        <span className="kl-market-chip">
                          {tr("{n} 指令", rec.entityIds.playbooks.length === 1 ? "{n} Quick Action" : "{n} Quick Actions", { n: rec.entityIds.playbooks.length })}
                        </span>
                      )}
                      {rec.entityIds.tools.length > 0 && (
                        <span className="kl-market-chip">
                          {tr("{n} 小工具", rec.entityIds.tools.length === 1 ? "{n} Micro-Tool" : "{n} Micro-Tools", { n: rec.entityIds.tools.length })}
                        </span>
                      )}
                      {rec.entityIds.skills.length > 0 && (
                        <span className="kl-market-chip">
                          {tr("{n} 技能", rec.entityIds.skills.length === 1 ? "{n} Skill" : "{n} Skills", { n: rec.entityIds.skills.length })}
                        </span>
                      )}
                      {(rec.entityIds.plugins?.length ?? 0) > 0 && (
                        <span className="kl-market-chip">
                          {tr("{n} 能力插件", rec.entityIds.plugins!.length === 1 ? "{n} Plugin" : "{n} Plugins", { n: rec.entityIds.plugins!.length })}
                        </span>
                      )}
                      {rec.entityIds.automations.length > 0 && (
                        <span className="kl-market-chip">
                          {tr("{n} 自动化", rec.entityIds.automations.length === 1 ? "{n} Automation" : "{n} Automations", { n: rec.entityIds.automations.length })}
                        </span>
                      )}
                    </div>
                  )}
                  <div className="kl-market-card-footer">
                    <span style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)" }}>
                      {tr("更新于 {date}", "Updated {date}", { date: new Date(cardDate).toLocaleDateString(getIntlLocale()) })}
                    </span>
                    <div className="kl-market-card-actions">
                      {pendingSpaceUpdate ? (
                        <Button
                          size="small"
                          variant="filled"
                          onClick={() =>
                            onOpenInspect({
                              slug: pendingSpaceUpdate.slug,
                              spaceId: pendingSpaceUpdate.spaceId,
                              spaceName: rec.originSpaceName,
                              preferOverwrite: true,
                            })
                          }
                        >
                          {tr("更新到 v{v}", "Update to v{v}", { v: pendingSpaceUpdate.latestVersion })}
                        </Button>
                      ) : cloudVersionState === "upgrade" && cloudPlugin ? (
                        <Button
                          size="small"
                          variant="filled"
                          onClick={() => onOpenInspect({ slug: cloudPlugin.slug, preferOverwrite: true })}
                        >
                          {tr("更新到 v{v}", "Update to v{v}", { v: cloudPlugin.version })}
                        </Button>
                      ) : isStandalonePluginRec && cloudPlugin ? (
                        <Button
                          size="small"
                          variant="glass"
                          onClick={() => onOpenInspect({ slug: cloudPlugin.slug })}
                        >
                          {livePlugin ? tr("查看详情", "View Details") : tr("重新安装", "Reinstall")}
                        </Button>
                      ) : null}
                      {(!isStandalonePluginRec || livePlugin) && (
                        <Button
                          size="small"
                          variant={isStandalonePluginRec && cloudPlugin ? "text" : "glass"}
                          onClick={() =>
                            onOpenShare({
                              agentIds: rec.entityIds.partners,
                              playbookIds: rec.entityIds.playbooks,
                              toolIds: rec.entityIds.tools,
                              skillIds: rec.entityIds.skills,
                              scheduleIds: rec.entityIds.automations,
                              pluginSlugs: rec.entityIds.plugins,
                              ...(!isStandalonePluginRec
                                ? {
                                    remixedFrom: {
                                      slug: rec.templateSlug,
                                      title: rec.templateTitle,
                                      authorName: rec.authorName,
                                      version: liveVersion,
                                    },
                                  }
                                : {}),
                            })
                          }
                        >
                          {isStandalonePluginRec ? tr("打包分享", "Share") : tr("二次 Remix 分享", "Remix & Share")}
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
                );
              })}

              {extraLocalPlugins.map((plugin) => {
                const localized = localizePluginManifest(plugin.manifest, locale);
                const cloudPlugin = cloudPluginsBySlug[plugin.slug];
                const cloudVersionState = cloudPlugin
                  ? resolvePluginVersionState(cloudPlugin.version, localized.version)
                  : "not_installed";
                const cardIcon = plugin.iconDataUrl || cloudPlugin?.icon;
                const cardDate = plugin.updatedAt || plugin.installedAt;
                return (
                  <article key={`local-plugin:${plugin.slug}`} className="kl-market-card">
                    <div className="kl-market-card-head">
                      <div
                        className="kl-market-card-icon"
                        data-has-image={cardIcon?.startsWith("data:image/") ? "true" : "false"}
                        aria-hidden="true"
                      >
                        {renderMarketplaceIcon(cardIcon, "plugin")}
                      </div>
                      <div className="kl-market-card-head-main">
                        <div className="kl-market-card-title">{localized.name}</div>
                        <div className="kl-market-card-meta">
                          <span className="kl-market-badge" data-tone="accent">
                            {getKindLabel("plugin", tr)}
                          </span>
                          {!plugin.enabled && (
                            <span className="kl-market-badge">{tr("已停用", "Disabled")}</span>
                          )}
                          {cloudVersionState === "upgrade" && cloudPlugin ? (
                            <span className="kl-market-badge" data-tone="warn">
                              {tr("有新版 v{v}", "Update v{v}", { v: cloudPlugin.version })}
                            </span>
                          ) : cloudVersionState === "up_to_date" ? (
                            <span className="kl-market-badge" data-tone="official">
                              {tr("已是最新", "Up to Date")}
                            </span>
                          ) : cloudVersionState === "local_newer" ? (
                            <span className="kl-market-badge">
                              {tr("本地版本更新", "Newer Local")}
                            </span>
                          ) : (
                            <span className="kl-market-badge">{tr("本地安装", "Local")}</span>
                          )}
                          <span>v{localized.version}</span>
                          {localized.author && <span>· {localized.author}</span>}
                        </div>
                      </div>
                    </div>
                    {localized.tagline && (
                      <p className="kl-market-card-summary">{localized.tagline}</p>
                    )}
                    <div className="kl-market-card-footer">
                      <span style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)" }}>
                        {tr("更新于 {date}", "Updated {date}", { date: new Date(cardDate).toLocaleDateString(getIntlLocale()) })}
                      </span>
                      <div className="kl-market-card-actions">
                        {cloudVersionState === "upgrade" && cloudPlugin ? (
                          <Button
                            size="small"
                            variant="filled"
                            onClick={() => onOpenInspect({ slug: cloudPlugin.slug, preferOverwrite: true })}
                          >
                            {tr("更新到 v{v}", "Update to v{v}", { v: cloudPlugin.version })}
                          </Button>
                        ) : cloudPlugin ? (
                          <Button
                            size="small"
                            variant="glass"
                            onClick={() => onOpenInspect({ slug: cloudPlugin.slug })}
                          >
                            {tr("查看详情", "View Details")}
                          </Button>
                        ) : null}
                        <Button
                          size="small"
                          variant={cloudPlugin ? "text" : "glass"}
                          onClick={() => onOpenShare({ pluginSlugs: [plugin.slug] })}
                        >
                          {tr("打包分享", "Share")}
                        </Button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          );
        })()}
      </div>
    </div>
  );
}
