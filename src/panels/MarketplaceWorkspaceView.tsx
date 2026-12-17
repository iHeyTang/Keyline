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
import { DeskHeader } from "./DeskHeader";
import { arrayBufferToBase64 } from "./MicroToolModals";
import type { TemplateInspectTarget } from "./TemplateRemixModal";
import type { TemplateShareInitialSelection } from "./TemplateShareModal";
import "./marketplace.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type MarketplaceTab = "discover" | "official" | "mine" | "installed";

const KIND_FILTERS: readonly { id: string; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "bundle", label: "场景套件" },
  { id: "plugin", label: "能力插件" },
  { id: "partner", label: "AI 伙伴" },
  { id: "playbook", label: "快捷指令" },
  { id: "tool", label: "小工具" },
  { id: "skill", label: "技能" },
];

const KIND_LABELS: Record<string, string> = {
  bundle: "场景套件",
  plugin: "能力插件",
  partner: "AI 伙伴",
  playbook: "快捷指令",
  tool: "小工具",
  skill: "技能",
};

const CATEGORY_FILTERS: readonly { value: "all" | KpackCategory; label: string }[] = [
  { value: "all", label: "全部分类" },
  { value: "engineering", label: "研发与工程" },
  { value: "product", label: "产品与协作" },
  { value: "research", label: "调研与分析" },
  { value: "design", label: "设计与视觉" },
  { value: "writing", label: "写作与内容" },
  { value: "ops", label: "运维与自动化" },
  { value: "personal", label: "个人效率" },
  { value: "other", label: "其他" },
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

function summarizeCountsChips(counts: KpackCounts): string[] {
  const chips: string[] = [];
  if (counts.partners > 0) chips.push(`${counts.partners} 伙伴`);
  if (counts.playbooks > 0) chips.push(`${counts.playbooks} 指令`);
  if (counts.tools > 0) chips.push(`${counts.tools} 小工具`);
  if ((counts.plugins ?? 0) > 0) chips.push(`${counts.plugins} 能力插件`);
  if (counts.skills > 0) chips.push(`${counts.skills} 技能`);
  if (counts.automations > 0) chips.push(`${counts.automations} 自动化草稿`);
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
      setActionError(err instanceof Error ? err.message : "读取 .kpack / .kplugin 文件失败。");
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
        title="模板广场"
        subtitle="发现、安装并一键 Remix 能力插件 (.kplugin)、伙伴、快捷指令、.ktool 小工具、技能与场景套件"
        actions={(
          <div className="kl-market-header-actions">
            <Button size="small" variant="glass" onClick={() => fileInputRef.current?.click()}>
              导入 .kpack / .kplugin
            </Button>
            <Button size="small" variant="filled" onClick={() => onOpenShare()}>
              + 打包分享 / 发布
            </Button>
          </div>
        )}
      />

      <div className="kl-market-toolbar">
        <div className="kl-market-tabs" role="tablist" aria-label="模板广场分区">
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "discover" ? "true" : "false"}
            onClick={() => setTab("discover")}
          >
            发现广场
          </button>
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "official" ? "true" : "false"}
            onClick={() => setTab("official")}
          >
            官方精选
          </button>
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "mine" ? "true" : "false"}
            onClick={() => setTab("mine")}
          >
            我的发布
          </button>
          <button
            type="button"
            className="kl-market-tab"
            data-active={tab === "installed" ? "true" : "false"}
            onClick={() => setTab("installed")}
          >
            已装与 Remix
          </button>
        </div>

        {(tab === "discover" || tab === "official") && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <select
              className="kl-market-select"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as "all" | KpackCategory)}
              aria-label="按分类筛选"
            >
              {CATEGORY_FILTERS.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
            <select
              className="kl-market-select"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as MarketplaceSortMode)}
              aria-label="排序方式"
            >
              <option value="popular">按热门排序</option>
              <option value="remixed">按最多 Remix</option>
              <option value="latest">按最新发布</option>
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
            placeholder="搜索伙伴、指令、小工具、标签或作者…"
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
                {k.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="kl-market-scroll">
        {actionError && (
          <div className="kl-market-banner" data-tone="warn">
            <span>{actionError}</span>
            <Button size="small" variant="text" onClick={() => void loadData()}>重试</Button>
          </div>
        )}

        {(tab === "discover" || tab === "official") && !cloudReachable && cloudNotice && (
          <div className="kl-market-banner" data-tone="warn">
            <span>云端广场暂未连通（{cloudNotice}），离线 .kpack 导入与打包导出仍可正常使用。</span>
            <Button size="small" variant="text" onClick={() => void loadData()}>重试</Button>
          </div>
        )}

        {(tab === "discover" || tab === "official") && (
          loading && catalog.length === 0 ? (
            <div className="kl-market-empty">正在加载模板广场…</div>
          ) : catalog.length === 0 ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">
                {!cloudReachable
                  ? "暂无法连接到云端模板广场"
                  : tab === "official"
                    ? "暂无官方精选模板"
                    : "暂无匹配的模板"}
              </div>
              <div>
                {!cloudReachable
                  ? "请检查网络或云端服务连接，也可以直接点击右上角导入本地 .kpack 文件。"
                  : tab === "official"
                    ? "云端官方精选模板上架后会展示在这里，你也可以切到「发现广场」或导入本地 .kpack。"
                    : "试试切换筛选条件，或点击右上角把自己的伙伴与工具打包成第一个模板。"}
              </div>
            </div>
          ) : (
            <div className="kl-market-grid">
              {catalog.map((item) => {
                const chips = summarizeCountsChips(item.counts);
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
                            {KIND_LABELS[item.kind] || "套件"}
                          </span>
                          {item.official && (
                            <span className="kl-market-badge" data-tone="official">官方精选</span>
                          )}
                          <span>@{item.authorName}</span>
                          <span>v{item.version}</span>
                        </div>
                      </div>
                    </div>

                    <p className="kl-market-card-summary">{item.summary}</p>

                    {item.remixedFrom && (
                      <div style={{ fontSize: 11, color: "var(--keyline-text-secondary)" }}>
                        Remix 自 <strong>{item.remixedFrom.title}</strong>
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
                        <span className="kl-market-badge" data-tone="warn">需权限审查</span>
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
                          title={cloudSignedIn ? "点赞" : "登录后可点赞"}
                          onClick={() => void handleToggleStar(item)}
                        >
                          {item.starredByMe ? "★" : "☆"} {item.starCount}
                        </button>
                      </div>

                      <div className="kl-market-card-actions">
                        <Button size="small" variant="text" onClick={() => void handleCopyShare(item)}>
                          {copiedSlug === item.slug ? "已复制" : "分享"}
                        </Button>
                        <Button
                          size="small"
                          variant="filled"
                          onClick={() => onOpenInspect({ slug: item.slug })}
                        >
                          {item.kind === "plugin" ? "查看 & 安装" : "查看 & Remix"}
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
              <div className="kl-market-empty-title">登录后管理你发布的模板与分享链接</div>
              <p style={{ margin: "6px 0 14px" }}>
                不登录也可以随时使用右上角「导入 .kpack」或「打包分享 → 导出离线 .kpack」。
              </p>
              {onOpenCloudSignIn && (
                <Button variant="filled" onClick={onOpenCloudSignIn}>
                  登录 Keyline 官方云账号
                </Button>
              )}
            </div>
          ) : loading && mineItems.length === 0 ? (
            <div className="kl-market-empty">正在读取你的发布列表…</div>
          ) : mineItems.length === 0 ? (
            <div className="kl-market-empty">
              <div className="kl-market-empty-title">你还没有发布过云端模板</div>
              <p style={{ margin: "6px 0 14px" }}>
                将你调教好的伙伴、快捷指令或 A2UI 小工具打包分享，一键生成网页链接发给朋友或上架广场。
              </p>
              <Button variant="filled" onClick={() => onOpenShare()}>
                立即打包发布第一个模板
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
                          {item.visibility === "public" ? "公开广场" : "仅持链接可见"}
                        </span>
                        {item.moderationStatus === "pending" && (
                          <span className="kl-market-badge" data-tone="warn">待审核</span>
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
                        {copiedSlug === item.slug ? "已复制链接" : "复制链接"}
                      </Button>
                      <Button
                        size="small"
                        variant="text"
                        disabled={busySlug === item.slug}
                        onClick={() => void handleToggleVisibility(item)}
                      >
                        {item.visibility === "public" ? "转直链" : "公开"}
                      </Button>
                      <Button
                        size="small"
                        variant="text"
                        disabled={busySlug === item.slug}
                        onClick={() => void handleDeletePublished(item)}
                      >
                        下架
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
              <div className="kl-market-empty-title">还没有通过模板广场安装的记录</div>
              <div>去「发现广场」或「官方精选」挑一套套件一键 Remix，安装后你可以在这里追溯来源并二次打包分享。</div>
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
                          {KIND_LABELS[rec.templateKind] || "套件"}
                        </span>
                        <span>v{rec.version}</span>
                        {rec.authorName && <span>· 原作者 {rec.authorName}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="kl-market-chips">
                    {rec.entityIds.partners.length > 0 && (
                      <span className="kl-market-chip">{rec.entityIds.partners.length} 伙伴</span>
                    )}
                    {rec.entityIds.playbooks.length > 0 && (
                      <span className="kl-market-chip">{rec.entityIds.playbooks.length} 指令</span>
                    )}
                    {rec.entityIds.tools.length > 0 && (
                      <span className="kl-market-chip">{rec.entityIds.tools.length} 小工具</span>
                    )}
                    {rec.entityIds.skills.length > 0 && (
                      <span className="kl-market-chip">{rec.entityIds.skills.length} 技能</span>
                    )}
                    {(rec.entityIds.plugins?.length ?? 0) > 0 && (
                      <span className="kl-market-chip">{rec.entityIds.plugins!.length} 能力插件</span>
                    )}
                    {rec.entityIds.automations.length > 0 && (
                      <span className="kl-market-chip">{rec.entityIds.automations.length} 自动化</span>
                    )}
                  </div>
                  <div className="kl-market-card-footer">
                    <span style={{ fontSize: 11.5, color: "var(--keyline-text-secondary)" }}>
                      安装于 {new Date(rec.installedAt).toLocaleDateString("zh-CN")}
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
                      二次 Remix 分享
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
