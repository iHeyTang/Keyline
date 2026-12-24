import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Button, ConfirmModal, Modal } from "../../packages/ui/index.js";
import type { CloudSpaceSummary } from "../../packages/agent/space-client.ts";
import type {
  MarketplaceCatalogItem,
  MarketplaceCatalogListResult,
} from "../../packages/agent/template-marketplace-client.ts";
import type { ShareViewKind, SpaceSharedViewSummaryDto } from "../shared/share-view";
import { useI18n } from "../shared/i18n";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { InlineTeamInvite, SpaceMembersSection, type JoinedTeam } from "./SpaceCollaborationModal";
import { sharingChanged } from "./PersonalResources";
import type { TemplateInspectTarget } from "./TemplateRemixModal";
import "./team-hub.css";
import "./share-view-modal.css";

function rpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export function CreateTeam({ onCreated, onCancel }: { onCreated: (team: CloudSpaceSummary) => void; onCancel: () => void }) {
  const { tr } = useI18n();
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal
      open
      className="kl-create-team"
      title={tr("创建团队", "Create a team")}
      onCancel={() => {
        if (!busy) onCancel();
      }}
      description={tr(
        "邀请朋友或同事加入，选择要分享的伙伴配置、技能和小工具。个人对话、任务和文件保持私密。",
        "Invite people to access selected partner configurations, skills and tools. Chats, tasks and files stay private.",
      )}
      actions={
        <>
          <Button variant="text" disabled={busy} onClick={onCancel}>
            {tr("取消", "Cancel")}
          </Button>
          <Button type="submit" form="kl-create-team" variant="filled" disabled={busy || !name.trim()}>
            {busy ? tr("创建中…", "Creating…") : tr("创建团队", "Create team")}
          </Button>
        </>
      }
    >
      <form
        id="kl-create-team"
        className="kl-team-body"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim() || busy) return;
          setBusy(true);
          setError("");
          try {
            onCreated((await rpc<{ space: CloudSpaceSummary }>("team_create", { name: name.trim() })).space);
            sharingChanged();
          } catch (e) {
            setError(String(e));
            setBusy(false);
          }
        }}
      >
        <label>
          {tr("团队名称", "Team name")}
          <input
            ref={input}
            maxLength={80}
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={tr("例如，春山工作室", "Example Studio")}
          />
        </label>
        {error && (
          <p role="alert" className="kl-space-error">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

type HubProps = {
  teams: CloudSpaceSummary[];
  current: string;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  onJoin: () => void;
  onJoined: (result: JoinedTeam) => void;
  onClose?: () => void;
  onCreated: (team: CloudSpaceSummary) => void;
  onInspect?: (target: TemplateInspectTarget) => void;
  renderManagement?: (item: MarketplaceCatalogItem) => ReactNode;
  onShare?: (team: CloudSpaceSummary) => void;
  personalSharing?: boolean;
  canShare?: boolean;
  loading: boolean;
  error: string;
};

export { useTeamDirectory } from "./use-team-directory";

function TeamIcon() {
  return (
    <span className="kl-team-emblem" aria-hidden="true">
      <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="9" cy="8" r="3.5" />
        <path d="M2.5 20v-1.3a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5V20M15.5 4.8a3.5 3.5 0 0 1 0 6.5M17 14a5 5 0 0 1 4.5 5v1" />
      </svg>
    </span>
  );
}

export function TeamHub(props: HubProps) {
  const { tr } = useI18n();
  const [create, setCreate] = useState(false);
  const [joining, setJoining] = useState(false);
  const team = props.teams.find((t) => t.id === props.current);
  const empty = !props.teams.length;
  const content = (
    <>
      {team ? (
        <TeamDetail key={team.id} team={team} {...props} />
      ) : empty ? (
        <div className="kl-team-welcome">
          {!props.onClose && <TeamIcon />}
          {props.error ? (
            <>
              <p role="alert" className="kl-space-error">{props.error}</p>
              <Button variant="glass" onClick={props.onRefresh}>{tr("重试", "Retry")}</Button>
            </>
          ) : props.loading ? (
            <p role="status">{tr("正在读取团队…", "Loading teams…")}</p>
          ) : (
            <>
              <p>{props.canShare === false
                ? tr("加入团队，免费接收伙伴配置、技能和小工具", "Join a team to receive partner configurations, skills and tools for free")
                : tr("向团队分享伙伴配置、技能和小工具", "Share partner configurations, skills and tools with your team")}</p>
              <InlineTeamInvite onJoined={props.onJoined} onBusyChange={setJoining} />
              <button type="button" className="kl-team-create" disabled={joining} onClick={() => setCreate(true)}>
                {tr("创建团队", "Create team")}
              </button>
            </>
          )}
        </div>
      ) : (
        <TeamList {...props} onCreate={() => setCreate(true)} />
      )}
      {create && (
        <CreateTeam
          onCreated={(t) => {
            setCreate(false);
            props.onCreated(t);
          }}
          onCancel={() => setCreate(false)}
        />
      )}
    </>
  );
  if (!props.onClose) return content;
  const close = () => { if (!joining) props.onClose?.(); };
  return (
    <Modal
      open
      className={empty ? "kl-team-modal kl-team-compact" : "kl-team-modal"}
      title={<>{empty && <TeamIcon />}{tr("团队管理", "Manage teams")}</>}
      onCancel={close}
      actions={empty ? null : <Button variant="glass" onClick={close}>{tr("关闭", "Close")}</Button>}
    >
      {empty && (
        <button type="button" className="kl-team-close" aria-label={tr("关闭", "Close")} disabled={joining} onClick={close}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="m3.5 3.5 9 9m0-9-9 9" />
          </svg>
        </button>
      )}
      {content}
    </Modal>
  );
}

function TeamList(props: HubProps & { onCreate: () => void }) {
  const { tr } = useI18n();
  return (
    <div className="kl-team-body">
      <div className="kl-team-row">
        <div className="kl-team-copy">
          <small>
            {tr(
              "管理成员和访问权限。每个人都使用自己的 AI。",
              "Manage membership and access. Everyone uses their own AI.",
            )}
          </small>
        </div>
        <Button size="small" variant="glass" onClick={props.onJoin}>
          {tr("加入团队", "Join team")}
        </Button>
        <Button size="small" variant="filled" onClick={props.onCreate}>
          {tr("创建团队", "Create team")}
        </Button>
      </div>
      {props.error ? (
        <p role="alert" className="kl-space-error">
          {props.error}
        </p>
      ) : props.loading ? (
        <p role="status">{tr("正在更新团队列表…", "Updating teams…")}</p>
      ) : null}
      {props.teams.map((t) => (
        <button type="button" className="kl-team-row kl-team-choice" key={t.id} onClick={() => props.onSelect(t.id)}>
          <span className="kl-team-mark">{Array.from(t.name)[0]}</span>
          <span className="kl-team-copy">
            <strong>{t.name}</strong>
            <small>
              {t.myRole === "owner"
                ? tr("所有者", "Owner")
                : t.myRole === "admin"
                  ? tr("管理员", "Admin")
                  : tr("成员", "Member")}{" "}
              · {tr("{n} 人", "{n} members", { n: t.memberCount })}
            </small>
          </span>
          <span aria-hidden>›</span>
        </button>
      ))}
      <Button variant="text" size="small" disabled={props.loading} onClick={props.onRefresh}>
        {tr("刷新团队", "Refresh teams")}
      </Button>
    </div>
  );
}

function TeamDetail({
  team,
  onSelect,
  onRefresh,
  personalSharing,
  canShare = true,
  onInspect,
  renderManagement,
  onShare,
}: HubProps & { team: CloudSpaceSummary }) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<"members" | "views" | "resources">("members");
  const tabs = {
    members: tr("成员与权限", "Members & access"),
    views: tr("共享视图", "Shared views"),
    resources: tr("共享资源", "Resources"),
  };
  return (
    <div className="kl-team-body">
      <div className="kl-team-row">
        <Button className="kl-team-back" variant="text" size="small" onClick={() => onSelect("")}>
          {tr("‹ 全部团队", "‹ All teams")}
        </Button>
        <div className="kl-team-copy">
          <strong>{team.name}</strong>
          {team.mission && <small>{team.mission}</small>}
        </div>
        {canShare && onShare && tab === "resources" && (
          <Button variant="filled" size="small" onClick={() => onShare(team)}>
            {tr("分享资源", "Share")}
          </Button>
        )}
      </div>
      <div className="kl-team-tabs">
        {(Object.keys(tabs) as (keyof typeof tabs)[]).map((key) => (
          <button key={key} type="button" aria-pressed={key === tab} onClick={() => setTab(key)}>
            {tabs[key]}
          </button>
        ))}
      </div>
      {tab === "views" && <TeamSharedViews team={team} />}
      {tab === "resources" && (
        <TeamResources team={team} canShare={canShare} onInspect={onInspect} renderManagement={renderManagement} />
      )}
      {tab === "members" && (
        <SpaceMembersSection
          organization={{
            id: team.id,
            cloudSpaceId: team.id,
            cloudSpaceRole: team.myRole,
            cloudMemberCount: team.memberCount,
          }}
          cloudSignedIn
          personalSharing={personalSharing}
          onSpaceChanged={onRefresh}
          onLeft={() => {
            onSelect("");
            onRefresh();
          }}
        />
      )}
    </div>
  );
}

export function TeamResources({
  team,
  onInspect,
  renderManagement,
  canShare = true,
}: Pick<HubProps, "onInspect" | "renderManagement" | "canShare"> & { team: CloudSpaceSummary }) {
  const { tr } = useI18n();
  const [items, setItems] = useState<MarketplaceCatalogItem[]>();
  const [error, setError] = useState("");
  const [revision, bump] = useState(0);
  const [q, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");
  const [removing, setRemoving] = useState<MarketplaceCatalogItem>();
  const spaceId = team.id;
  useEffect(() => {
    // The same share can be revoked from the account panel, team dialog or marketplace.
    const refresh = () => {
      setItems(undefined);
      setRemoving(undefined);
      bump((v) => v + 1);
    };
    window.addEventListener("keyline-sharing-change", refresh);
    return () => window.removeEventListener("keyline-sharing-change", refresh);
  }, []);
  useEffect(() => {
    let ignore = false;
    const timer = setTimeout(
      () => {
        setError("");
        rpc<MarketplaceCatalogListResult>("marketplace_catalog_list", { spaceId, q: q.trim(), sort: "latest", limit: 100 })
          .then((res) => {
            if (ignore) return;
            if (!res.cloudReachable) throw new Error(res.cloudError);
            setItems(res.items);
          })
          .catch((e) => {
            if (!ignore) {
              setItems(undefined);
              setError(String(e));
            }
          });
      },
      q ? 220 : 0,
    );
    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [spaceId, q, revision]);
  const change = async (item: MarketplaceCatalogItem, remove: boolean) => {
    setBusy(true);
    setError("");
    try {
      if (remove) {
        await rpc("personal_resource_unshare", { spaceId, slug: item.slug });
      } else {
        await rpc("marketplace_update_published", { spaceId, slug: item.slug, spacePinned: !item.spacePinned });
      }
      sharingChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setRemoving(undefined);
    }
  };
  return (
    <>
      <p>
        {tr(
          "成员分享的伙伴配置、技能和工具可安装到你的电脑。运行时使用你自己的 AI。",
          "Install partner configurations, skills and tools shared by members on your computer. Run them using your own AI.",
        )}
        {!canShare && tr("接收免费，发起分享需开通个人云服务。", " Receiving is free. Activate personal cloud to share resources.")}
      </p>
      <div className="kl-team-row">
        <input
          type="search"
          aria-label={tr("搜索团队资源", "Search resources")}
          placeholder={tr("搜索伙伴、技能和工具", "Search partners, skills and tools")}
          value={q}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Button variant="text" size="small" onClick={() => bump((v) => v + 1)}>
          {tr("刷新", "Refresh")}
        </Button>
      </div>
      {error && (
        <p className="kl-space-error" role="alert">
          {error}
        </p>
      )}
      {!items && !error && <p role="status">{tr("正在读取共享资源…", "Loading resources…")}</p>}
      {items?.length === 0 && (
        <p>
          {q
            ? tr("没有匹配的资源", "No matches")
            : !canShare ? tr("暂无共享资源。", "No shared resources yet.")
            : tr(
                "暂无共享资源。可先邀请同事，或从桌面端分享伙伴和工具。",
                "Invite teammates or share a partner or tool from the desktop app.",
              )}
        </p>
      )}
      {items?.map((item) => {
        const manage = renderManagement?.({ ...item, spaceId });
        return (
          <div className="kl-team-row" key={item.id}>
            <div className="kl-team-copy">
              <strong>
                {item.spacePinned ? "↑ " : ""}
                {item.title}
              </strong>
              <small>
                {item.authorName} · v{item.version}
                {item.summary ? " · " + item.summary : ""}
              </small>
            </div>
            {item.shareUrl && (
              <Button
                variant="text"
                size="small"
                onClick={() =>
                  void copyTextToClipboard(item.shareUrl!)
                    .then(() => setCopied(item.id))
                    .catch((e) => setError(String(e)))
                }
              >
                {copied === item.id ? tr("已复制", "Copied") : tr("复制链接", "Copy link")}
              </Button>
            )}
            {onInspect && team.myRole !== "member" && (
              <Button variant="text" size="small" disabled={busy} onClick={() => void change(item, false)}>
                {item.spacePinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin")}
              </Button>
            )}
            {item.canManage && (
              <Button variant="text" size="small" disabled={busy} onClick={() => setRemoving(item)}>
                {tr("撤销分享", "Revoke access")}
              </Button>
            )}
            {onInspect ? (
              <Button
                size="small"
                variant="glass"
                onClick={() => onInspect({ spaceId, spaceName: team.name, slug: item.slug, expectedTemplateId: item.id })}
              >
                {manage ? tr("查看来源", "View source") : tr("查看与安装", "View & install")}
              </Button>
            ) : (
              <a href={"keyline://space/" + encodeURIComponent(spaceId) + "/template/" + encodeURIComponent(item.slug)}>
                {tr("在桌面端打开", "Open on desktop")}
              </a>
            )}
            {manage}
          </div>
        );
      })}
      <ConfirmModal
        open={!!removing}
        destructive
        busy={busy}
        title={tr("撤销对此团队的分享？", "Revoke this team’s access?")}
        description={tr("「{team}」成员将无法再从此处获取「{resource}」。已安装的副本仍可使用。", "Members of {team} will lose access to “{resource}” here. Installed copies remain available.", { team: team.name, resource: removing?.title ?? "" })}
        confirmLabel={tr("撤销分享", "Revoke access")}
        cancelLabel={tr("取消", "Cancel")}
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          if (removing) void change(removing, true);
        }}
      />
    </>
  );
}

function openSharedViewLink(url: string) {
  if (isTauri()) {
    void invoke("agent_open_link", { url }).catch(() => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function TeamSharedViews({ team }: { team: CloudSpaceSummary }) {
  const { tr } = useI18n();
  const [items, setItems] = useState<SpaceSharedViewSummaryDto[]>();
  const [kindFilter, setKindFilter] = useState<"all" | ShareViewKind>("all");
  const [q, setQuery] = useState("");
  const [revision, bump] = useState(0);
  const [busy, setBusy] = useState(false);
  const [copiedId, setCopiedId] = useState("");
  const [error, setError] = useState("");
  const [revoking, setRevoking] = useState<SpaceSharedViewSummaryDto>();
  const spaceId = team.id;

  useEffect(() => {
    const reload = () => {
      setItems(undefined);
      setRevoking(undefined);
      bump((v) => v + 1);
    };
    window.addEventListener("keyline-sharing-change", reload);
    return () => window.removeEventListener("keyline-sharing-change", reload);
  }, []);

  useEffect(() => {
    let ignore = false;
    const timer = setTimeout(() => {
      setError("");
      rpc<{ items: SpaceSharedViewSummaryDto[]; total: number }>("space_share_views_list", {
        spaceId,
        ...(kindFilter !== "all" ? { kind: kindFilter } : {}),
        ...(q.trim() ? { q: q.trim() } : {}),
        limit: 100,
      })
        .then((res) => {
          if (!ignore) setItems(res.items ?? []);
        })
        .catch((err) => {
          if (!ignore) {
            setItems(undefined);
            setError(err instanceof Error ? err.message : String(err));
          }
        });
    }, q ? 200 : 0);
    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [spaceId, kindFilter, q, revision]);

  const handleTogglePin = async (item: SpaceSharedViewSummaryDto) => {
    setBusy(true);
    setError("");
    try {
      await rpc("space_share_view_pin", {
        spaceId,
        shareId: item.id,
        spacePinned: !item.spacePinned,
      });
      sharingChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revoking) return;
    setBusy(true);
    setError("");
    try {
      await rpc("space_share_view_revoke", { spaceId, shareId: revoking.id });
      sharingChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setRevoking(undefined);
    }
  };

  return (
    <>
      <p>
        {tr(
          "团队成员分享的对话流快照与工具界面快照会集中展示在这里，仅本团队成员登录后可见。",
          "Conversation and tool view snapshots shared by teammates appear here. Only signed-in team members can open them.",
        )}
      </p>
      <div className="kl-team-row">
        <div className="kl-share-views-filter">
          {(["all", "conversation", "tool_surface"] as const).map((k) => (
            <Button
              key={k}
              size="small"
              variant={kindFilter === k ? "filled" : "glass"}
              onClick={() => setKindFilter(k)}
            >
              {k === "all"
                ? tr("全部", "All")
                : k === "conversation"
                  ? tr("对话流", "Conversations")
                  : tr("工具界面", "Tool Views")}
            </Button>
          ))}
        </div>
        <input
          type="search"
          aria-label={tr("搜索团队共享视图", "Search shared views")}
          placeholder={tr("搜索标题或摘要", "Search title or summary")}
          value={q}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Button variant="text" size="small" onClick={() => bump((v) => v + 1)}>
          {tr("刷新", "Refresh")}
        </Button>
      </div>
      {error && (
        <p className="kl-space-error" role="alert">
          {error}
        </p>
      )}
      {!items && !error && <p role="status">{tr("正在读取共享视图…", "Loading shared views…")}</p>}
      {items?.length === 0 && (
        <p>
          {q || kindFilter !== "all"
            ? tr("没有匹配的共享视图。", "No matching shared views.")
            : tr(
                "暂无共享视图。可在任意对话顶栏点击「分享对话」或在工具顶栏点击「分享界面」分享到此团队。",
                "No shared views yet. Use \"Share conversation\" in any chat or \"Share View\" on any tool to share with this team.",
              )}
        </p>
      )}
      {items?.map((item) => (
        <div className="kl-team-row" key={item.id}>
          <div className="kl-team-copy">
            <strong>
              {item.spacePinned ? "↑ " : ""}
              <span className="kl-share-kind-pill">
                {item.kind === "tool_surface" ? tr("工具界面", "Tool View") : tr("对话流", "Conversation")}
              </span>
              {item.title}
            </strong>
            <small>
              {item.authorName} · {tr("{n} 次查看", "{n} views", { n: item.viewCount })}
              {item.summary ? ` · ${item.summary}` : ""}
            </small>
          </div>
          <Button size="small" variant="glass" onClick={() => openSharedViewLink(item.shareUrl)}>
            {tr("打开查看", "Open")}
          </Button>
          <Button
            size="small"
            variant="text"
            onClick={() => {
              void copyTextToClipboard(item.shareUrl)
                .then(() => {
                  setCopiedId(item.id);
                  window.setTimeout(() => setCopiedId((curr) => (curr === item.id ? "" : curr)), 1500);
                })
                .catch((err) => setError(String(err)));
            }}
          >
            {copiedId === item.id ? tr("已复制", "Copied") : tr("复制链接", "Copy link")}
          </Button>
          {team.myRole !== "member" && (
            <Button size="small" variant="text" disabled={busy} onClick={() => { void handleTogglePin(item); }}>
              {item.spacePinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin")}
            </Button>
          )}
          {item.canManage && (
            <Button size="small" variant="text" disabled={busy} onClick={() => setRevoking(item)}>
              {tr("撤销", "Revoke")}
            </Button>
          )}
        </div>
      ))}
      <ConfirmModal
        open={!!revoking}
        destructive
        busy={busy}
        title={tr("从本团队撤销此共享视图？", "Revoke this shared view from the team?")}
        description={tr("「{team}」成员将无法再查看「{title}」。", "Members of {team} will no longer be able to view “{title}”.", {
          team: team.name,
          title: revoking?.title ?? "",
        })}
        confirmLabel={tr("撤销分享", "Revoke")}
        cancelLabel={tr("取消", "Cancel")}
        onCancel={() => setRevoking(undefined)}
        onConfirm={() => { void handleConfirmRevoke(); }}
      />
    </>
  );
}
