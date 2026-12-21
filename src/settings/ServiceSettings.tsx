import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { isAiUpgrade, personalOffers, personalPlanKinds, type ServicePlan, type ServiceResult, type ServiceSummary } from "../../packages/agent/service-entitlements.ts";
import { Button } from "../../packages/ui/index.js";
import { PersonalFiles } from "../panels/TeamFiles";
import { AiUpgrade, PlanGuide } from "../shared/PlanGuide";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { useNotice } from "../shared/FloatingNotice";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { formatDateTime, formatNumber, tr, useI18n } from "../shared/i18n";
import { weeklyResetLabel } from "../shared/ai-allowance";
import { SettingsGroup, SettingsRow } from "./controls";
import { formatQuotaPercent } from "./runtime-quota-presentation";
import "./service-settings.css";

const MiB = 1024 * 1024;

type ServiceNavigation = { resourceRequest?: object };

function serviceName(kind: typeof personalPlanKinds[number]) {
  if (kind === "ai") return tr("AI 额度", "AI allowance");
  if (kind === "cloud") return tr("个人云服务", "Personal cloud");
  return tr("AI 额度 + 个人云服务", "AI allowance + personal cloud");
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

function aiBenefit(limits: Extract<ServicePlan, { kind: "ai" }>["limits"], weekly: boolean) {
  if (limits.packTokens != null) return tr("一次性加量包", "One-time boost");
  return weekly ? tr("每 7 天重置", "Resets every 7 days") : tr("每日额度", "Daily allowance");
}

function cloudBenefit(limits: Extract<ServicePlan, { kind: "cloud" }>["limits"]) {
  return [
    limits.storageMB != null && size(limits.storageMB * MiB),
    limits.hubItems != null && tr("{n} 项私有发布", limits.hubItems === 1 ? "{n} private publication" : "{n} private publications", { n: formatNumber(limits.hubItems) }),
    limits.retentionDays != null && tr("附件保留 {duration}", "Files retained for {duration}", { duration: days(limits.retentionDays) }),
  ].filter(Boolean).join(" · ");
}

function price(plan: ServicePlan) {
  return formatNumber(plan.priceFen / 100, { style: "currency", currency: "CNY" });
}

function included(plan: ServicePlan, weekly: boolean) {
  const { kind, limits } = plan;
  switch (kind) {
    case "bundle":
      return (
        <>
          <div>Keyline AI · {aiBenefit(limits, weekly)}</div>
          <div>{serviceName("cloud")} · {cloudBenefit(limits)}</div>
        </>
      );
    case "ai":
      return aiBenefit(limits, weekly);
    case "cloud":
      return cloudBenefit(limits);
  }
}

function PersonalUsage({ result, onClaimTrial, claimingTrial }: {
  result: Extract<ServiceResult, { state: "ready" }>;
  onClaimTrial?: () => void;
  claimingTrial?: boolean;
}) {
  const { ai, cloud } = result.summary;
  const remaining = formatQuotaPercent(ai.remainingPercent);
  const trialDays = cloud.trialDaysAvailable ?? 0;
  const trialOffer = trialDays > 0 && onClaimTrial && (
    <SettingsRow
      label={tr("免费体验个人云服务", "Try Personal Cloud for free")}
      description={tr("免费体验 {duration}，开通后开始计时。", "Your free trial lasts {duration} from activation.", { duration: days(trialDays) })}
    >
      <Button variant="filled" size="small" disabled={claimingTrial} onClick={onClaimTrial}>
        {claimingTrial ? tr("开通中…", "Activating…") : tr("领取并开通", "Claim and activate")}
      </Button>
    </SettingsRow>
  );
  return (
    <>
      <SettingsGroup title={serviceName("ai")}>
        <SettingsRow
          label={tr("Keyline AI 剩余额度", "Keyline AI remaining")}
          description={ai.enabled
            ? ai.resetPeriodDays === 7
              ? weeklyResetLabel(ai.resetsAt)
              : ai.resetsAt
                ? tr("每日额度于 {time} 重置", "Daily allowance resets at {time}", { time: formatDateTime(ai.resetsAt, { hour: "2-digit", minute: "2-digit" }) })
                : tr("每日额度", "Daily allowance")
            : tr("当前云端未开通 AI", "AI is disabled on this server")}
        >
          {ai.enabled && (
            <div className="service-meter">
              <meter aria-label={tr("AI 剩余额度", "Remaining AI allowance")} min={0} max={100} value={ai.remainingPercent} />
              <strong>{remaining}</strong>
            </div>
          )}
          <AiUpgrade result={result} />
        </SettingsRow>
      </SettingsGroup>
      {cloud.enabled === false ? (
        <SettingsGroup title={serviceName("cloud")}>
          {trialOffer || (
            <SettingsRow
              label={tr("未开通个人云服务", "Personal cloud is inactive")}
              description={tr(
                "开通后可使用云同步、远程访问电脑、查看近期记录、中转文件和向团队分享资源。接收团队分享无需开通。",
                "Activate for cloud sync, remote access, recent activity, file transfers and sharing with teams. Receiving team shares is free.",
              )}
            >
              <Button variant="filled" size="small" onClick={e =>
                e.currentTarget.closest(".service-settings")?.querySelector(".service-catalog")?.scrollIntoView({ block: "start" })}>
                {tr("查看套餐", "View plans")}
              </Button>
            </SettingsRow>
          )}
        </SettingsGroup>
      ) : (
        <SettingsGroup title={serviceName("cloud")}>
          {trialOffer}
          <SettingsRow
            label={tr("多设备访问", "Access across devices")}
            description={tr("可开启云同步，从手机、网页或另一台电脑查看已保存的记录。远程执行任务需要目标电脑在线。", "Enable cloud sync and view saved records on your phone, the web or another computer. The selected computer must be online to run tasks.")}
          />
          <SettingsRow
            label={tr("附件中转", "File transfer")}
            description={cloud.storageMB === 0
              ? tr("当前未开通附件中转", "File transfer is disabled")
              : cloud.usedHubItems === undefined
                ? tr("在自己的设备间中转附件，保留 {duration}。", "Transfer files between your devices. Kept for {duration}.", { duration: days(cloud.retentionDays) })
                : tr("设备间中转和你分享的文件共用个人容量。新文件保留 {duration}。", "Device transfers and files you share use your storage. New files are kept for {duration}.", { duration: days(cloud.retentionDays) })}
          >
            {capacity(cloud.usedBytes, cloud.storageMB === null ? null : cloud.storageMB * MiB, size)}
          </SettingsRow>
          {cloud.usedHubItems !== undefined && (
            <SettingsRow
              label={tr("私有发布", "Private publications")}
              description={tr("同一资源分享给多个团队只计一次。", "Sharing the same resource with multiple teams counts once.")}
            >
              {capacity(cloud.usedHubItems, cloud.hubItems ?? null)}
            </SettingsRow>
          )}
        </SettingsGroup>
      )}
    </>
  );
}

function ServicePlans({ summary }: { summary: ServiceSummary }) {
  const now = Date.now();
  const offers = personalOffers(summary);
  const weekly = summary.ai.resetPeriodDays === 7;
  const active = offers.grants.filter(g => g.status === "active" && g.startsAt <= now && now < g.expiresAt)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const plans = offers.plans.filter(p => p.active && !isAiUpgrade(p));
  const instructions = tr("请将个人账号邮箱和套餐名称发给管理员开通。此处不收款。",
    "Ask an administrator to activate a plan with your account email and the plan name. No payment is taken here.");
  return (
    <>
      <SettingsGroup title={tr("生效中的权益", "Active benefits")}>
        {!active.length && <p className="settings-note service-empty">{summary.cloud.enabled === false && summary.ai.enabled
          ? tr("当前仅有免费 AI 额度。", "Only the free AI allowance is active.")
          : tr("暂无额外权益，当前使用默认额度。", "No add-ons active. Default limits apply.")}</p>}
        {active.map(({ id, plan, expiresAt, gift }) => (
          <SettingsRow key={id} label={plan.name}
            description={plan.kind === "bundle" ? included(plan, weekly)
              : [serviceName(plan.kind), included(plan, weekly)].join(" · ")}>
            <div className="service-price">
              {gift && (plan.kind === "cloud" || plan.kind === "bundle")
                ? <strong>{tr("赠送 · 到期不自动续费", "Gift · No automatic renewal")}</strong>
                : plan.kind === "bundle" && <strong>{tr("套餐价 {amount}", "Plan price {amount}", { amount: price(plan) })}</strong>}
              <span>{tr("{time} 到期", "Expires {time}", { time: formatDateTime(expiresAt, { dateStyle: "medium", timeStyle: "short" }) })}</span>
            </div>
          </SettingsRow>
        ))}
      </SettingsGroup>
      <section className="service-catalog">
        <h3>{tr("可选套餐", "Available plans")}</h3>
        <p className="settings-note">{plans.length ? instructions : tr("当前没有可选套餐。", "No plans are currently available.")}</p>
        {personalPlanKinds.map(kind => {
          const options = plans.filter(plan => plan.kind === kind);
          if (!options.length) return null;
          return (
            <SettingsGroup key={kind} title={serviceName(kind)}>
              {options.map(plan => (
                <SettingsRow key={plan.id} label={plan.name} description={
                  <>
                    <div>{included(plan, weekly)}</div>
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

export function ServiceOverview({ result, busy, resourceRequest, onRefresh, onLogin, onClaimTrial, claimingTrial }: ServiceNavigation & {
  result?: ServiceResult;
  busy: boolean;
  onRefresh: () => void;
  onLogin: () => void;
  onClaimTrial?: () => void;
  claimingTrial?: boolean;
}) {
  const { tr } = useI18n();
  const refresh = <Button variant="capsule" size="small" disabled={busy} onClick={onRefresh}>
    {busy ? tr("刷新中…", "Refreshing…") : tr("刷新", "Refresh")}
  </Button>;
  if (!result) return <p role="status" className="settings-note">{tr("正在读取套餐与用量…", "Loading plans and usage…")}</p>;
  if (result.state !== "ready") {
    const messages = {
      signedOut: tr("登录 Keyline 账号，查看 AI 额度和个人云服务。", "Sign in to Keyline to view your AI allowance and personal cloud services."),
      unsupported: tr("当前版本暂不支持查看套餐与用量，请在云端升级后刷新。", "This server does not support cloud usage and plans yet. Refresh after the server is upgraded."),
      upgrade: tr("请更新 Keyline 客户端后重试。", "Update Keyline and try again."),
      error: tr("暂时无法读取套餐与用量，请检查网络后刷新。", "Could not load plans and usage. Check your connection and refresh."),
    };
    return (
      <div className="settings-page service-settings">
        <SettingsGroup className="service-fallback">
          <p role="status">{messages[result.state]}</p>
          {result.state === "signedOut" ? (
            <Button variant="filled" size="small" onClick={onLogin}>{tr("登录 Keyline 账号", "Sign in to Keyline")}</Button>
          ) : refresh}
        </SettingsGroup>
      </div>
    );
  }
  const { summary } = result;
  return (
    <div className="settings-page service-settings" aria-busy={busy || claimingTrial}>
      <div className="service-account">
        <span>{summary.account.email}</span>
        <PlanGuide serverUrl={result.serverUrl} />
        {refresh}
      </div>
      <PersonalUsage result={result} onClaimTrial={onClaimTrial} claimingTrial={claimingTrial} />
      {summary.cloud.usedHubItems !== undefined && (
        <PersonalFiles key={result.serverUrl + "/" + summary.account.id} resourceRequest={resourceRequest} canShare={summary.cloud.enabled !== false} />
      )}
      <ServicePlans summary={summary} />
    </div>
  );
}

export default function ServiceSettings(navigation: ServiceNavigation) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const showError = useNotice("error");
  const [result, setResult] = useState<ServiceResult>();
  const [busy, setBusy] = useState(true);
  const [claimingAccount, setClaimingAccount] = useState<string>();
  const generation = useRef(0);
  const account = useRef<string | undefined>(undefined);
  const cloudAccess = useRef<boolean | undefined>(undefined);

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    setBusy(true);
    const next = await invoke<ServiceResult>("agent_workspace_rpc", { method: "cloud_entitlements_get", args: {} })
      .catch(() => ({ state: "error" } as const));
    if (generation.current !== current) return;
    if (next.state === "ready") {
      account.current = next.serverUrl + "|" + next.summary.account.id;
      cloudAccess.current = next.summary.cloud.enabled ?? cloudAccess.current;
    } else if (next.state === "signedOut") {
      account.current = "";
      cloudAccess.current = undefined;
    }
    setResult(next);
    setBusy(false);
  }, []);

  const accountChanged = useCallback((status: CloudStatusSnapshotView) => {
    const next = status.signedIn && status.user ? status.serverUrl + "|" + status.user.id : "";
    if (next === account.current) {
      if (next && status.personalCloudEnabled !== undefined && status.personalCloudEnabled !== cloudAccess.current) {
        cloudAccess.current = status.personalCloudEnabled;
        void refresh();
      }
      return;
    }
    account.current = next;
    cloudAccess.current = status.personalCloudEnabled;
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
    window.addEventListener("keyline-sharing-change", refresh);
    void refresh();
    return () => {
      window.removeEventListener("keyline-sharing-change", refresh);
      mounted = false;
      account.current = undefined;
      generation.current++;
      void unsubscribe.then(stop => stop?.());
    };
  }, [refresh, accountChanged]);

  useEffect(() => {
    if (result?.state !== "ready") return;
    const now = Date.now();
    const deadlines = [
      result.summary.ai.resetsAt ?? 0, result.summary.ai.requestBlockedUntil ?? 0,
      ...result.summary.grants.flatMap(g => [g.startsAt, g.expiresAt]),
    ].filter(t => t > now);
    const delay = Math.min(...deadlines) - now;
    if (delay <= 2_147_483_647) {
      const timer = window.setTimeout(refresh, delay);
      return () => window.clearTimeout(timer);
    }
  }, [result, refresh]);

  const claimTrial = async () => {
    if (result?.state !== "ready" || !result.summary.cloud.trialDaysAvailable) return;
    const { serverUrl, summary } = result;
    const userId = summary.account.id;
    const key = serverUrl + "|" + userId;
    if (account.current !== key || claimingAccount === key) return;
    setClaimingAccount(key);
    try {
      const reply = await invoke<{ ok: boolean }>("agent_workspace_rpc", {
        method: "cloud_trial_claim", args: { serverUrl, userId },
      });
      if (account.current !== key) return;
      if (reply.ok) {
        showNotice(tr("个人云服务体验已开通。", "Your Personal Cloud trial is active."));
      } else {
        showError(tr("当前暂无法领取个人云体验。", "The Personal Cloud trial is currently unavailable."));
      }
    } catch {
      if (account.current === key) {
        showError(tr("暂时无法确认开通结果，请刷新后重试。", "Could not confirm activation. Refresh and try again."));
      }
    } finally {
      if (account.current === key) await refresh();
      setClaimingAccount(current => current === key ? undefined : current);
    }
  };

  return <ServiceOverview {...navigation} result={result} busy={busy} onRefresh={refresh}
    onClaimTrial={claimTrial} claimingTrial={!!claimingAccount && claimingAccount === account.current}
    onLogin={() => openKeylineAccountAuthModal({
      contextHint: tr("登录后查看个人套餐与用量。", "Sign in to view your plans and usage."),
      onSuccess: accountChanged,
    })} />;
}
