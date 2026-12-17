import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  InstalledTemplateRecord,
  KpackCategory,
  KpackCounts,
} from "../../packages/agent/template-pack.ts";
import type {
  MarketplaceCatalogItem,
  MarketplaceCatalogListResult,
  MarketplaceSortMode,
} from "../../packages/agent/template-marketplace-client.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { getIntlLocale, useI18n } from "../shared/i18n";
import { DeskHeader } from "./DeskHeader";
import { arrayBufferToBase64 } from "./MicroToolModals";
import type { TemplateInspectTarget } from "./TemplateRemixModal";
import type { TemplateShareInitialSelection } from "./TemplateShareModal";
import "./marketplace.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type MarketplaceTab = "discover" | "official" | "mine" | "installed";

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
  refreshSeq: number;
  initialKind?: string;
  onConsumeInitialKind?: () => void;
  onOpenInspect: (target: TemplateInspectTarget) => void;
  onOpenShare: (initial?: TemplateShareInitialSelection) => void;
  onOpenCloudSignIn?: () => void;
}

export function MarketplaceWorkspaceView({
  cloudSignedIn,
  refreshSeq,
  initialKind,
  onConsumeInitialKind,
  onOpenInspect,
  onOpenShare,
  onOpenCloudSignIn,
}: MarketplaceWorkspaceViewProps) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<MarketplaceTab>("discover");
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
  const [cloudReachable, setCloudReachable] = useState(true);
  const [cloudNotice, setCloudNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setActionError(null);
    try {
      if (tab === "discover" || tab === "official") {
        const res = await workspaceRpc<MarketplaceCatalogListResult>("marketplace_catalog_list", {
          q: query.trim() || undefined,
          kind: kindFilter,
          category: categoryFilter,
          officialOnly: tab === "official",
          sort: sortMode,
        });
        setCatalog(res.items ?? []);
        setCloudReachable(res.cloudReachable !== false);
        setCloudNotice(res.cloudError ?? null);
      } else if (tab === "mine") {
        const res = await workspaceRpc<{ signedIn: boolean; items: MarketplaceCatalogItem[] }>(
          "marketplace_mine_list",
        );
        setMineItems(res.items ?? []);
      } else if (tab === "installed") {
        const res = await workspaceRpc<{ records: InstalledTemplateRecord[] }>("marketplace_installed_list");
        setInstalledRecords(res.records ?? []);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [tab, query, kindFilter, categoryFilter, sortMode]);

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
      await workspaceRpc("marketplace_delete_published", { slug: item.slug });
      setMineItems((prev) => prev.filter((m) => m.slug !== item.slug));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };

  return (
    <div className="kl-market-shell">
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
        actions={(
          <div className="kl-market-header-actions">
            <Button size="small" variant="glass" onClick={() => fileInputRef.current?.click()}>
              {tr("导入 .kpack / .kplugin", "Import .kpack / .kplugin")}
            </Button>
            <Button size="small" variant="filled" onClick={() => onOpenShare()}>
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
            {tr("已装与 Remix", "Installed & Remixes")}
          </button>
        </div>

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

      <div className="kl-market-scroll">
        {actionError && (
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
                          variant="filled"
                          onClick={() => onOpenInspect({ slug: item.slug })}
                        >
                          {item.kind === "plugin" ? tr("查看 & 安装", "Inspect & Install") : tr("查看 & Remix", "Inspect & Remix")}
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
                        onClick={() => void handleDeletePublished(item)}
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

        {tab === "installed" && (
          installedRecords.length === 0 ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">{tr("还没有通过模板广场安装的记录", "No templates installed from the Marketplace yet")}</div>
              <div>
                {tr(
                  "去「发现广场」或「官方精选」挑一套套件一键 Remix，安装后你可以在这里追溯来源并二次打包分享。",
                  "Pick a bundle from Discover or Official Picks to Remix in one click. Installed items appear here so you can trace their source and remix again.",
                )}
              </div>
            </div>
          ) : (
            <div className="kl-market-grid">
              {installedRecords.map((rec) => (
                <article key={rec.id} className="kl-market-card">
                  <div className="kl-market-card-head">
                    <div className="kl-market-card-icon">⑂</div>
                    <div className="kl-market-card-head-main">
                      <div className="kl-market-card-title">{rec.templateTitle}</div>
                      <div className="kl-market-card-meta">
                        <span className="kl-market-badge" data-tone="accent">
                          {getKindLabel(rec.templateKind, tr)}
                        </span>
                        <span>v{rec.version}</span>
                        {rec.authorName && <span>{tr("· 原作者 {name}", "· by {name}", { name: rec.authorName })}</span>}
                      </div>
                    </div>
                  </div>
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
                  <div className="kl-market-card-footer">
                    <span style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)" }}>
                      {tr("安装于 {date}", "Installed {date}", { date: new Date(rec.installedAt).toLocaleDateString(getIntlLocale()) })}
                    </span>
                    <Button
                      size="small"
                      variant="glass"
                      onClick={() =>
                        onOpenShare({
                          agentIds: rec.entityIds.partners,
                          playbookIds: rec.entityIds.playbooks,
                          toolIds: rec.entityIds.tools,
                          skillIds: rec.entityIds.skills,
                          scheduleIds: rec.entityIds.automations,
                          pluginSlugs: rec.entityIds.plugins,
                          remixedFrom: {
                            slug: rec.templateSlug,
                            title: rec.templateTitle,
                            authorName: rec.authorName,
                            version: rec.version,
                          },
                        })
                      }
                    >
                      {tr("二次 Remix 分享", "Remix & Share")}
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          )
        )}
      </div>
    </div>
  );
}
