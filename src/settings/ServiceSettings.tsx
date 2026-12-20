import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { personalOffers, personalPlanKinds, type ServicePlan, type ServiceResult, type ServiceSummary } from "../../packages/agent/service-entitlements.ts";
import { Button } from "../../packages/ui/index.js";
import { PersonalFiles } from "../panels/TeamFiles";
import { useNotice } from "../shared/FloatingNotice";
import { isWebShellDocument } from "../shared/mobile-web";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { formatDateTime, formatNumber, tr, useI18n } from "../shared/i18n";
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

function aiBenefit(limits: Extract<ServicePlan, { kind: "ai" }>["limits"]) {
  return limits.packTokens != null ? tr("一次性加量包", "One-time boost") : tr("每日额度", "Daily allowance");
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
  }
}

function PersonalUsage({ summary }: { summary: ServiceSummary }) {
  const { ai, cloud } = summary;
  const remaining = formatQuotaPercent(ai.remainingPercent);
  return (
    <>
      <SettingsGroup title={serviceName("ai")}>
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
      </SettingsGroup>
      <SettingsGroup title={serviceName("cloud")}>
        <SettingsRow
          label={tr("多设备访问", "Access across devices")}
          description={tr("可从手机、网页或另一台电脑查看已保存的记录。远程执行任务需要目标电脑在线。", "View saved records on your phone, the web or another computer. The selected computer must be online to run tasks.")}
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
    </>
  );
}

function ServicePlans({ summary }: { summary: ServiceSummary }) {
  const now = Date.now();
  const offers = personalOffers(summary);
  const active = offers.grants.filter(g => g.status === "active" && g.startsAt <= now && now < g.expiresAt)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const plans = offers.plans.filter(p => p.active);
  const instructions = tr("请将个人账号邮箱和套餐名称发给管理员开通。此处不收款。",
    "Ask an administrator to activate a plan with your account email and the plan name. No payment is taken here.");
  return (
    <>
      <SettingsGroup title={tr("生效中的权益", "Active benefits")}>
        {!active.length && <p className="settings-note service-empty">{tr("暂无额外权益，当前使用默认额度。", "No add-ons active. Default limits apply.")}</p>}
        {active.map(({ id, plan, expiresAt }) => (
          <SettingsRow key={id} label={plan.name}
            description={plan.kind === "bundle" ? included(plan)
              : [serviceName(plan.kind), included(plan)].join(" · ")}>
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
        {personalPlanKinds.map(kind => {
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

export function ServiceOverview({ result, busy, resourceRequest, onRefresh, onLogin }: ServiceNavigation & {
  result?: ServiceResult;
  busy: boolean;
  onRefresh: () => void;
  onLogin: () => void;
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
    <div className="settings-page service-settings" aria-busy={busy}>
      <div className="service-account">
        <span>{summary.account.email}</span>
        <PlanGuide serverUrl={result.serverUrl} />
        {refresh}
      </div>
      <PersonalUsage summary={summary} />
      {summary.cloud.usedHubItems !== undefined && (
        <PersonalFiles key={result.serverUrl + "/" + summary.account.id} resourceRequest={resourceRequest} />
      )}
      <ServicePlans summary={summary} />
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
    window.addEventListener("keyline-sharing-change", refresh);
    void refresh();
    return () => {
      window.removeEventListener("keyline-sharing-change", refresh);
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
    contextHint: tr("登录后查看个人套餐与用量。", "Sign in to view your plans and usage."),
    onSuccess: accountChanged,
  })} />;
}
