import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, ConfirmModal, Modal } from "../../packages/ui/index.js";
import type { CloudSpaceSummary } from "../../packages/agent/space-client.ts";
import type { ServiceResult } from "../../packages/agent/service-entitlements.ts";
import type {
  MarketplaceCatalogItem,
  MarketplaceCatalogListResult,
} from "../../packages/agent/template-marketplace-client.ts";
import { useI18n, formatDateTime } from "../shared/i18n";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { InlineTeamInvite, SpaceMembersSection, type JoinedTeam } from "./SpaceCollaborationModal";
import { sharingChanged } from "./PersonalResources";
import { TeamFiles } from "./TeamFiles";
import type { TemplateInspectTarget } from "./TemplateRemixModal";
import "./team-hub.css";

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
        "邀请朋友或同事加入，选择要分享的伙伴配置、技能、工具和文件。个人对话和任务保持私密。",
        "Invite people to access selected partner configurations, skills, tools and files. Chats and tasks stay private.",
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
  onServices: (teamId: string) => void;
  initialTab?: "plan" | "resources";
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
              <p>{tr("向团队分享伙伴配置、技能和文件", "Share partner configurations, skills and files with your team")}</p>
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
  onServices,
  initialTab,
  onInspect,
  renderManagement,
  onShare,
}: HubProps & { team: CloudSpaceSummary }) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<"resources" | "members" | "files" | "plan">(initialTab ?? "members");
  const [summary, setSummary] = useState<ServiceResult>();
  const [revision, bump] = useState(0);
  const refresh = () => {
    bump((v) => v + 1);
    onRefresh();
  };
  useEffect(() => {
    let ignore = false;
    rpc<ServiceResult>("cloud_entitlements_get")
      .then((value) => {
        if (!ignore) setSummary(value);
      })
      .catch(() => {
        if (!ignore) setSummary({ state: "error" });
      });
    return () => {
      ignore = true;
    };
  }, [team.id, revision]);
  const data = summary?.state === "ready" ? summary.summary : null;
  const usage = data?.teams.find((t) => t.id === team.id);
  const grants = data?.grants.filter((g) => g.plan.kind === "team" && g.subjectId === team.id && g.status === "active");
  const personalSharing = data?.cloud.usedHubItems !== undefined;
  const tabs = {
    members: tr("成员与权限", "Members & access"),
    resources: tr("共享资源", "Resources"),
    files: tr("共享文件", "Files"),
    plan: tr("席位与套餐", "Seats & plans"),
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
        {onShare && tab === "resources" && (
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
      {tab === "resources" && (
        <TeamResources team={team} onInspect={onInspect} renderManagement={renderManagement} />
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
          onSpaceChanged={refresh}
          onLeft={() => {
            onSelect("");
            refresh();
          }}
        />
      )}
      {tab === "files" && <TeamFiles spaceId={team.id} onChange={sharingChanged} />}
      {tab === "plan" && (
        <>
          {team.myRole === "owner" && (
            <p>
              {tr("团队编号", "Team ID")} · {team.id}
            </p>
          )}
          {usage ? (
            <>
              <div className="kl-team-row">
                <strong>{tr("成员席位（含所有者）", "Member seats including owner")}</strong>
                <span>
                  {usage.usedSeats} / {usage.seats ?? "∞"}
                </span>
              </div>
              {grants?.length ? (
                grants.map((g) => (
                  <div className="kl-team-row" key={g.id}>
                    {g.plan.name}
                    <small>
                      {tr("{time} 到期", "Expires {time}", { time: formatDateTime(g.expiresAt, { dateStyle: "medium" }) })}
                    </small>
                  </div>
                ))
              ) : (
                <p>{tr("当前使用免费档", "Free plan")}</p>
              )}
              <p>
                {personalSharing
                  ? tr("席位决定可加入的人数。私有发布和文件中转计入分享者的个人用量。", "Seats limit membership. Private publications and file transfers count toward each publisher’s personal usage.")
                  : tr("席位决定可加入的人数。", "Seats limit membership.")}
              </p>
            </>
          ) : (
            <p role="status">
              {!summary
                ? tr("读取席位中…", "Loading seats…")
                : tr("未能读取席位，请刷新重试。", "Seats unavailable. Refresh to retry.")}
            </p>
          )}
          <div className="kl-team-row">
            <Button variant="glass" size="small" onClick={refresh}>
              {tr("刷新席位", "Refresh seats")}
            </Button>
            {team.myRole === "owner" && (
              <Button size="small" variant="filled" onClick={() => onServices(team.id)}>
                {tr("查看套餐与开通方式", "View plans")}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function TeamResources({
  team,
  onInspect,
  renderManagement,
}: Pick<HubProps, "onInspect" | "renderManagement"> & { team: CloudSpaceSummary }) {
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
