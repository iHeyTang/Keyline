import { useEffect, useRef, useState } from "react";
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
import { SpaceMembersSection } from "./SpaceCollaborationModal";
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
      title={tr("创建团队", "Create a team")}
      onCancel={() => {
        if (!busy) onCancel();
      }}
      description={tr(
        "邀请朋友或同事共享伙伴、技能和工具。每位成员使用自己的 AI，个人对话和任务不会分享给团队。",
        "Share partners, skills and tools. Everyone uses their own AI. Personal chats and tasks stay private.",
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
  onCreated: (team: CloudSpaceSummary) => void;
  onInspect?: (target: TemplateInspectTarget) => void;
  onShare?: (team: CloudSpaceSummary) => void;
  onServices: () => void;
  refreshSeq?: number;
  loading: boolean;
  error: string;
};

export function useTeamDirectory(identity?: string) {
  const [revision, bump] = useState(0);
  const [state, set] = useState<{ identity?: string; teams: CloudSpaceSummary[]; loading: boolean; error: string }>({
    teams: [],
    loading: false,
    error: "",
  });
  useEffect(() => {
    let ignore = false;
    if (!identity) {
      set({ teams: [], loading: false, error: "" });
      return;
    }
    set((prev) => ({ identity, teams: prev.identity === identity ? prev.teams : [], loading: true, error: "" }));
    rpc<{ spaces: CloudSpaceSummary[] }>("team_list")
      .then((res) => {
        if (!ignore) set({ identity, teams: res.spaces, loading: false, error: "" });
      })
      .catch((e) => {
        if (!ignore) set({ identity, teams: [], loading: false, error: String(e) });
      });
    return () => {
      ignore = true;
    };
  }, [identity, revision]);
  return {
    ...(identity && state.identity === identity ? state : { teams: [], loading: !!identity, error: "" }),
    refresh: () => bump((v) => v + 1),
    add: (team: CloudSpaceSummary) => {
      set((prev) => ({
        identity,
        teams: [team, ...(prev.identity === identity ? prev.teams : []).filter((t) => t.id !== team.id)],
        loading: false,
        error: "",
      }));
      bump((v) => v + 1);
    },
  };
}

export function TeamHub(props: HubProps) {
  const { tr } = useI18n();
  const [create, setCreate] = useState(false);
  const team = props.teams.find((t) => t.id === props.current);
  if (team) return <TeamDetail key={team.id} team={team} {...props} />;
  return (
    <div className="kl-team-body">
      <div className="kl-team-row">
        <div className="kl-team-copy">
          <strong>{tr("我的团队", "My teams")}</strong>
          <small>
            {tr(
              "团队共享伙伴、技能和工具。成员使用自己的 AI。",
              "Share partners, skills and tools. Each member uses their own AI.",
            )}
          </small>
        </div>
        <Button size="small" variant="glass" onClick={props.onJoin}>
          {tr("加入团队", "Join team")}
        </Button>
        <Button size="small" variant="filled" onClick={() => setCreate(true)}>
          {tr("创建团队", "Create team")}
        </Button>
      </div>
      {props.error ? (
        <p role="alert" className="kl-space-error">
          {props.error}
        </p>
      ) : props.loading ? (
        <p role="status">{tr("正在更新团队列表…", "Updating teams…")}</p>
      ) : (
        !props.teams.length && (
          <p>
            {tr(
              "还没有团队。收到邀请后，粘贴链接或输入邀请码即可加入。",
              "No teams yet. Paste an invitation link or enter a code to join.",
            )}
          </p>
        )
      )}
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
              {" · "}
              {tr("{n} 项资源", "{n} resources", { n: t.templateCount })}
            </small>
          </span>
          <span aria-hidden>›</span>
        </button>
      ))}
      <Button variant="text" size="small" disabled={props.loading} onClick={props.onRefresh}>
        {tr("刷新团队", "Refresh teams")}
      </Button>
      {create && (
        <CreateTeam
          onCreated={(t) => {
            setCreate(false);
            props.onCreated(t);
          }}
          onCancel={() => setCreate(false)}
        />
      )}
    </div>
  );
}

function TeamDetail({
  team,
  onSelect,
  onRefresh,
  onServices,
  onInspect,
  onShare,
  refreshSeq,
}: HubProps & { team: CloudSpaceSummary }) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<"resources" | "members" | "files" | "plan">("resources");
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
  }, [team.id, tab, revision, refreshSeq]);
  const data = summary?.state === "ready" ? summary.summary : null;
  const usage = data?.teams.find((t) => t.id === team.id);
  const grants = data?.grants.filter((g) => g.plan.kind === "team" && g.subjectId === team.id && g.status === "active");
  const tabs = {
    resources: tr("共享资源", "Resources"),
    members: tr("成员", "Members"),
    files: tr("文件中转", "Transfer"),
    plan: tr("用量与套餐", "Usage & plan"),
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
        {(Object.keys(tabs) as (keyof typeof tabs)[]).map(
          (key) =>
            (key !== "files" || (usage?.teamStorageMB ?? 0) > 0 || (usage?.teamUsedBytes ?? 0) > 0 || tab === "files") && (
              <button key={key} aria-pressed={key === tab} onClick={() => setTab(key)}>
                {tabs[key]}
              </button>
            ),
        )}
      </div>
      {tab === "resources" && (
        <TeamResources team={team} onInspect={onInspect} refreshSeq={refreshSeq} onChanged={refresh} />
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
          onSpaceChanged={refresh}
          onLeft={() => {
            onSelect("");
            refresh();
          }}
        />
      )}
      {tab === "files" && <TeamFiles spaceId={team.id} onChange={() => bump((v) => v + 1)} />}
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
              <div className="kl-team-row">
                <strong>{tr("已发布资源", "Published resources")}</strong>
                <span>
                  {usage.usedHubItems} / {usage.hubItems ?? "∞"}
                </span>
              </div>
              {usage.teamStorageMB !== undefined && (
                <div className="kl-team-row">
                  <strong>{tr("团队中转", "Team transfer")}</strong>
                  <span>
                    {(Number(usage.teamUsedBytes ?? 0) / 1048576).toFixed(2)} / {usage.teamStorageMB} MiB{" "}
                    {usage.teamStorageMB > 0 && tr("· 保留 {n} 天", "· {n} days", { n: usage.teamRetentionDays })}
                  </span>
                </div>
              )}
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
                {tr(
                  "团队只共用协作权益。你的 Keyline AI 和个人中转额度独立计算。",
                  "AI and personal file transfer are accounted for separately.",
                )}
              </p>
            </>
          ) : (
            <p role="status">
              {!summary
                ? tr("读取用量中…", "Loading usage…")
                : tr("未能读取用量，请刷新重试。", "Usage unavailable. Refresh to retry.")}
            </p>
          )}
          <div className="kl-team-row">
            <Button variant="glass" size="small" onClick={refresh}>
              {tr("刷新用量", "Refresh usage")}
            </Button>
            {team.myRole === "owner" && (
              <Button size="small" variant="filled" onClick={onServices}>
                {tr("查看套餐与开通方式", "View plans")}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function TeamResources({
  team,
  onInspect,
  refreshSeq,
  onChanged,
}: Pick<HubProps, "onInspect" | "refreshSeq"> & { team: CloudSpaceSummary; onChanged: () => void }) {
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
  }, [spaceId, q, revision, refreshSeq]);
  const change = async (item: MarketplaceCatalogItem, remove: boolean) => {
    setBusy(true);
    setError("");
    try {
      await rpc(remove ? "marketplace_delete_published" : "marketplace_update_published", {
        spaceId,
        slug: item.slug,
        spacePinned: !item.spacePinned,
      });
      bump((v) => v + 1);
      onChanged();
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
          "仅团队成员可见。安装后用自己的 AI 运行，个人对话和任务不会分享给团队。",
          "Only members see these resources. Use your own AI after installation. Chats and tasks stay private.",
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
      {items?.map((item) => (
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
          {onInspect && item.canManage && (
            <Button variant="text" size="small" disabled={busy} onClick={() => setRemoving(item)}>
              {tr("下架", "Remove")}
            </Button>
          )}
          {onInspect ? (
            <Button
              size="small"
              variant="glass"
              onClick={() => onInspect({ spaceId, spaceName: team.name, slug: item.slug })}
            >
              {tr("查看与安装", "View & install")}
            </Button>
          ) : (
            <a href={"keyline://space/" + encodeURIComponent(spaceId) + "/template/" + encodeURIComponent(item.slug)}>
              {tr("在桌面端打开", "Open on desktop")}
            </a>
          )}
        </div>
      ))}
      <ConfirmModal
        open={!!removing}
        destructive
        busy={busy}
        title={tr("从团队下架此资源？", "Remove this resource?")}
        description={removing?.title}
        confirmLabel={tr("下架", "Remove")}
        cancelLabel={tr("取消", "Cancel")}
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          if (removing) void change(removing, true);
        }}
      />
    </>
  );
}
