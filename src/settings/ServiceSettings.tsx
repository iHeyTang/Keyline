import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ServiceKind, ServicePlan, ServiceResult, ServiceSummary } from "../../packages/agent/service-entitlements.ts";
import { Button } from "../../packages/ui/index.js";
import { useNotice } from "../shared/FloatingNotice";
import { isWebShellDocument } from "../shared/mobile-web";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { formatDateTime, formatNumber, tr, useI18n } from "../shared/i18n";
import { SettingsGroup, SettingsRow } from "./controls";
import { formatQuotaPercent } from "./runtime-quota-presentation";
import "./service-settings.css";

const kinds: ServiceKind[] = ["bundle", "ai", "cloud", "team"];
const MiB = 1024 * 1024;
type TeamUsage = ServiceSummary["teams"][number];

type ServiceNavigation = {
  teamId?: string;
  onOpenTeams?: () => void;
  onBackToTeam?: () => void;
};

function serviceName(kind: ServiceKind) {
  if (kind === "bundle") return tr("个人组合套餐", "Personal bundles");
  if (kind === "ai") return tr("AI 额度", "AI allowance");
  if (kind === "cloud") return tr("个人云服务", "Personal cloud");
  return tr("团队套餐", "Team plans");
}

function days(value: number) {
  return tr("{n} 天", value === 1 ? "{n} day" : "{n} days", { n: formatNumber(value) });
}

function size(bytes: number) {
  const index = bytes >= 1024 * MiB ? 3 : bytes >= MiB ? 2 : bytes >= 1024 ? 1 : 0;
  return formatNumber(bytes / 1024 ** index, { maximumFractionDigits: 2 }) + " " + ["B", "KiB", "MiB", "GiB"][index];
}

function capacity(value: number, limit: number | null, format: (n: number) => string = formatNumber) {
  return format(value) + " / " + (limit === null ? tr("不限", "Unlimited") : format(limit));
}

function aiBenefit(limits: Extract<ServicePlan, { kind: "ai" }>["limits"]) {
  return limits.packTokens != null ? tr("一次性加量包", "One-time boost") : tr("每日额度", "Daily allowance");
}

function cloudBenefit(limits: Extract<ServicePlan, { kind: "cloud" }>["limits"]) {
  return [
    limits.storageMB != null && size(limits.storageMB * MiB),
    limits.retentionDays != null && tr("附件保留 {duration}", "Files retained for {duration}", { duration: days(limits.retentionDays) }),
  ].filter(Boolean).join(" · ");
}

function price(plan: ServicePlan) {
  return formatNumber(plan.priceFen / 100, { style: "currency", currency: "CNY" });
}

function included(plan: ServicePlan) {
  const { kind, limits } = plan;
  switch (kind) {
    case "bundle":
      return (
        <>
          <div>Keyline AI · {aiBenefit(limits)}</div>
          <div>{serviceName("cloud")} · {cloudBenefit(limits)}</div>
        </>
      );
    case "ai":
      return aiBenefit(limits);
    case "cloud":
      return cloudBenefit(limits);
    case "team":
      return [
        limits.seats != null && tr("{n} 个席位", limits.seats === 1 ? "{n} seat" : "{n} seats", { n: formatNumber(limits.seats) }),
        limits.hubItems != null && tr("{n} 项团队资源", limits.hubItems === 1 ? "{n} published item" : "{n} published items", { n: formatNumber(limits.hubItems) }),
        !!limits.teamStorageMB && tr("团队中转 {size}", "Team transfer {size}", {size: size(limits.teamStorageMB * MiB)}),
        !!limits.teamRetentionDays && tr("新文件保留 {duration}", "New files kept for {duration}", {duration: days(limits.teamRetentionDays)}),
      ].filter(Boolean).join(" · ");
  }
}

function PersonalUsage({ summary }: { summary: ServiceSummary }) {
  const { ai, cloud } = summary;
  const remaining = formatQuotaPercent(ai.remainingPercent);
  return (
    <SettingsGroup title={tr("个人用量", "Personal usage")}>
      <SettingsRow
        label={tr("Keyline AI 剩余额度", "Keyline AI remaining")}
        description={ai.enabled
          ? tr("每日额度于 {time} 重置", "Daily allowance resets at {time}", { time: formatDateTime(ai.resetsAt, { hour: "2-digit", minute: "2-digit" }) })
          : tr("当前云端未开通 AI", "AI is disabled on this server")}
      >
        {ai.enabled && (
          <div className="service-meter">
            <meter aria-label={tr("AI 剩余额度", "Remaining AI allowance")} min={0} max={100} value={ai.remainingPercent} />
            <strong>{remaining}</strong>
          </div>
        )}
      </SettingsRow>
      <SettingsRow
        label={tr("个人云 · 附件中转", "Personal cloud · File transfer")}
        description={cloud.storageMB === 0
          ? tr("当前未开通附件中转", "File transfer is disabled")
          : tr("在自己的设备间中转附件，保留 {duration}。本机备份保存在电脑上。", "Transfer files between your devices. Files are kept for {duration}. Local backups stay on your computer.", { duration: days(cloud.retentionDays) })}
      >
        {capacity(cloud.usedBytes, cloud.storageMB === null ? null : cloud.storageMB * MiB, size)}
      </SettingsRow>
    </SettingsGroup>
  );
}

function TeamUsageRow({ team, showId }: { team: TeamUsage; showId?: boolean }) {
  const role = team.role === "owner" ? tr("所有者", "Owner") : team.role === "admin" ? tr("管理员", "Admin") : tr("成员", "Member");
  return (
    <SettingsRow label={team.name} className="service-space" description={<>
      {role}
      {showId && <div>{tr("团队编号", "Team ID")} · <span className="service-team-id">{team.id}</span></div>}
    </>}>
      <span>{tr("席位", "Seats")} <strong>{capacity(team.usedSeats, team.seats)}</strong></span>
      <span>{tr("已发布资源", "Published items")} <strong>{capacity(team.usedHubItems, team.hubItems)}</strong></span>
      {team.teamStorageMB != null && (team.teamStorageMB > 0 || !!team.teamUsedBytes) && (
        <span>{tr("团队中转", "Team transfer")} <strong>{capacity(team.teamUsedBytes ?? 0, team.teamStorageMB * MiB, size)}</strong>
          {!!team.teamRetentionDays && tr(" · 新文件保留 {duration}", " · New files kept for {duration}", { duration: days(team.teamRetentionDays) })}
        </span>
      )}
    </SettingsRow>
  );
}

function TeamCollaboration({ teams, onOpenTeams }: { teams?: TeamUsage[]; onOpenTeams?: () => void }) {
  if (!teams?.length && !onOpenTeams) return null;
  const action = onOpenTeams && (
    <Button size="small" variant="glass" onClick={onOpenTeams}>
      {teams?.length === 0 ? tr("创建或加入团队", "Create or join a team") : tr("我的团队", "My teams")}
    </Button>
  );
  return (
    <SettingsGroup title={tr("团队协作", "Team collaboration")} actions={teams?.length ? action : undefined}>
      {teams?.length ? teams.map(team => <TeamUsageRow key={team.id} team={team} />) : (
        <SettingsRow
          label={tr("共享伙伴、技能和工具", "Share partners, skills and tools")}
          description={tr("每位成员使用自己的 AI，个人对话和任务保持私密。", "Each member uses their own AI. Personal chats and tasks stay private.")}
        >
          {action}
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

function ServicePlans({ summary, team }: { summary: ServiceSummary; team?: TeamUsage }) {
  const now = Date.now();
  const availableKinds: ServiceKind[] = team ? ["team"] : kinds;
  const active = summary.grants.filter(g => availableKinds.includes(g.plan.kind) && (!team || g.subjectId === team.id)
    && g.status === "active" && g.startsAt <= now && now < g.expiresAt)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const plans = summary.plans.filter(p => p.active && availableKinds.includes(p.kind));
  const instructions = team
    ? tr("开通或升级时，请团队所有者将账号邮箱、团队名称、团队编号和套餐名称发给管理员。此处不收款。",
      "To activate or upgrade, the team owner sends the account email, team name, team ID and plan name to an administrator. No payment is taken here.")
    : tr("请将账号邮箱和套餐名称发给管理员开通。团队套餐还需由团队所有者提供团队名称和编号。此处不收款。",
      "Ask an administrator to activate a plan. Provide your account email and plan name. For team plans, the owner also provides the team name and ID. No payment is taken here.");
  return (
    <>
      <SettingsGroup title={tr("生效中的权益", "Active benefits")}>
        {!active.length && <p className="settings-note service-empty">{tr("暂无额外权益，当前使用默认额度。", "No add-ons active. Default limits apply.")}</p>}
        {active.map(({ id, plan, subjectName, expiresAt }) => (
          <SettingsRow key={id} label={plan.name}
            description={plan.kind === "bundle" ? included(plan)
              : [serviceName(plan.kind), !team && plan.kind === "team" && subjectName, included(plan)].filter(Boolean).join(" · ")}>
            <div className="service-price">
              {plan.kind === "bundle" && <strong>{tr("套餐价 {amount}", "Plan price {amount}", { amount: price(plan) })}</strong>}
              <span>{tr("{time} 到期", "Expires {time}", { time: formatDateTime(expiresAt, { dateStyle: "medium", timeStyle: "short" }) })}</span>
            </div>
          </SettingsRow>
        ))}
      </SettingsGroup>
      <section className="service-catalog">
        <h3>{tr("可选套餐", "Available plans")}</h3>
        <p className="settings-note">{plans.length ? instructions : tr("当前没有可选套餐。", "No plans are currently available.")}</p>
        {availableKinds.map(kind => {
          const options = plans.filter(plan => plan.kind === kind);
          if (!options.length) return null;
          return (
            <SettingsGroup key={kind} title={serviceName(kind)}>
              {options.map(plan => (
                <SettingsRow key={plan.id} label={plan.name} description={
                  <>
                    <div>{included(plan)}</div>
                    {plan.description && <div className="service-description">{plan.description}</div>}
                  </>
                }>
                  <div className="service-price">
                    <strong>{price(plan)}</strong>
                    <span>{days(plan.durationDays)}</span>
                  </div>
                </SettingsRow>
              ))}
            </SettingsGroup>
          );
        })}
      </section>
    </>
  );
}

const planGuide = "https://keyline.iheytang.com/services";

function PlanGuide({ serverUrl }: { serverUrl: string }) {
  const { tr } = useI18n();
  const showError = useNotice("error");
  try {
    if (new URL(serverUrl).origin !== "https://keyline.iheytang.com") return null;
  } catch { return null; }
  return (
    <a className="service-guide" href={planGuide} target="_blank" rel="noopener noreferrer" onClick={event => {
      if (isWebShellDocument()) return;
      event.preventDefault();
      void invoke("agent_runtime_open_url", { url: planGuide }).catch(() =>
        showError(tr("无法打开套餐说明。", "Could not open plan details.")));
    }}>
      {tr("套餐说明", "Plan details")}<span aria-hidden="true"> ↗</span>
    </a>
  );
}

export function ServiceOverview({ result, busy, onRefresh, onLogin, teamId, onOpenTeams, onBackToTeam }: ServiceNavigation & {
  result?: ServiceResult;
  busy: boolean;
  onRefresh: () => void;
  onLogin: () => void;
}) {
  const { tr } = useI18n();
  const refresh = <Button variant="capsule" size="small" disabled={busy} onClick={onRefresh}>
    {busy ? tr("刷新中…", "Refreshing…") : tr("刷新", "Refresh")}
  </Button>;
  const scoped = teamId !== undefined;
  const back = scoped && onBackToTeam && (
    <Button variant="text" size="small" onClick={onBackToTeam}>{tr("‹ 返回团队", "‹ Back to team")}</Button>
  );
  if (!result) return <>{back}<p role="status" className="settings-note">{tr("正在读取云服务…", "Loading cloud services…")}</p></>;
  if (result.state !== "ready") {
    const messages = {
      signedOut: tr("登录 Keyline 账号，查看 AI 额度、个人云服务和团队协作权益。", "Sign in to Keyline to view AI, personal cloud and collaboration benefits."),
      unsupported: tr("当前版本暂不支持查看云服务用量和套餐，请在云端升级后刷新。", "This server does not support cloud usage and plans yet. Refresh after the server is upgraded."),
      upgrade: tr("请更新 Keyline 客户端后重试。", "Update Keyline and try again."),
      error: tr("暂时无法读取云服务，请检查网络后刷新。", "Could not load cloud services. Check your connection and refresh."),
    };
    return (
      <div className="settings-page service-settings">
        {back}
        <SettingsGroup className="service-fallback">
          <p role="status">{messages[result.state]}</p>
          {result.state === "signedOut" ? (
            <Button variant="filled" size="small" onClick={onLogin}>{tr("登录 Keyline 账号", "Sign in to Keyline")}</Button>
          ) : refresh}
        </SettingsGroup>
        {!scoped && <TeamCollaboration teams={result.state === "signedOut" ? [] : undefined} onOpenTeams={onOpenTeams} />}
      </div>
    );
  }
  const { summary } = result;
  const team = scoped ? summary.teams.find(entry => entry.id === teamId) : undefined;
  return (
    <div className="settings-page service-settings" aria-busy={busy}>
      <div className="service-account">
        {back}
        <span>{summary.account.email}</span>
        {!scoped && <PlanGuide serverUrl={result.serverUrl} />}
        {refresh}
      </div>
      {scoped && !team ? (
        <p role="status" className="settings-note">{tr("已无法访问这个团队，请返回查看我的团队。", "This team is no longer available. Go back to My teams.")}</p>
      ) : (
        <>
          {team ? (
            <SettingsGroup title={tr("团队用量", "Team usage")}><TeamUsageRow team={team} showId /></SettingsGroup>
          ) : (
            <>
              <PersonalUsage summary={summary} />
              <TeamCollaboration teams={summary.teams} onOpenTeams={onOpenTeams} />
            </>
          )}
          <ServicePlans summary={summary} team={team} />
        </>
      )}
    </div>
  );
}

export default function ServiceSettings(navigation: ServiceNavigation) {
  const { tr } = useI18n();
  const [result, setResult] = useState<ServiceResult>();
  const [busy, setBusy] = useState(true);
  const generation = useRef(0);
  const account = useRef<string | undefined>(undefined);

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    setBusy(true);
    const next = await invoke<ServiceResult>("agent_workspace_rpc", { method: "cloud_entitlements_get", args: {} })
      .catch(() => ({ state: "error" } as const));
    if (generation.current !== current) return;
    if (next.state === "ready") account.current = next.serverUrl + "|" + next.summary.account.id;
    else if (next.state === "signedOut") account.current = "";
    setResult(next);
    setBusy(false);
  }, []);

  const accountChanged = useCallback((status: CloudStatusSnapshotView) => {
    const next = status.signedIn && status.user ? status.serverUrl + "|" + status.user.id : "";
    if (next === account.current) return;
    account.current = next;
    // Discard in-flight replies and clear the previous account before showing new data.
    generation.current++;
    setResult(next ? undefined : { state: "signedOut" });
    setBusy(Boolean(next));
    if (next) void refresh();
  }, [refresh]);

  useEffect(() => {
    let mounted = true;
    const unsubscribe = listen<CloudStatusSnapshotView>("cloud-state-update", ({ payload }) => {
      if (mounted) accountChanged(payload);
    }).catch(() => undefined);
    void refresh();
    return () => {
      mounted = false;
      generation.current++;
      void unsubscribe.then(stop => stop?.());
    };
  }, [refresh, accountChanged]);

  useEffect(() => {
    if (result?.state !== "ready") return;
    const now = Date.now();
    const deadlines = [result.summary.ai.resetsAt, ...result.summary.grants.map(g => g.expiresAt)].filter(t => t > now);
    const delay = Math.min(...deadlines) - now;
    if (delay <= 2_147_483_647) {
      const timer = window.setTimeout(refresh, delay);
      return () => window.clearTimeout(timer);
    }
  }, [result, refresh]);

  return <ServiceOverview {...navigation} result={result} busy={busy} onRefresh={refresh} onLogin={() => openKeylineAccountAuthModal({
    contextHint: tr("登录后查看当前账号的云服务。", "Sign in to view your cloud services."),
    onSuccess: accountChanged,
  })} />;
}
