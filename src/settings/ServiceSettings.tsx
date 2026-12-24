import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { personalGrants, type ComputeLedgerItem, type ComputeUsageItem, type ServicePlan, type ServiceResult, type ServiceSummary } from "../../packages/agent/service-entitlements.ts";
import {
  formatMediaKindLabel,
  formatMediaModelLabel,
  formatMediaSourceEngineLabel,
  type MediaCatalogCategorySnapshot,
  type MediaCatalogSnapshot,
  type OfficialMediaKind,
} from "../../packages/agent/media-provenance.ts";
import { Button } from "../../packages/ui/index.js";
import { PersonalFiles } from "../panels/TeamFiles";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useNotice } from "../shared/FloatingNotice";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { formatDateTime, formatNumber, tr, useI18n } from "../shared/i18n";
import { formatCny, weeklyResetLabel } from "../shared/ai-allowance";
import { isWebShellDocument } from "../shared/mobile-web";
import { SettingsGroup, SettingsRow } from "./controls";
import { formatQuotaPercent } from "./runtime-quota-presentation";
import "./service-settings.css";

type ServiceNavigation = { resourceRequest?: object; view?: "usage" | "shared-resources" };

const OFFICIAL_SERVICE_ORIGINS = new Set(["https://keyline.iheytang.com", "https://keyline.uno"]);

function officialServicesUrl(serverUrl: string, hash = ""): string | null {
  let origin: string;
  try {
    const server = new URL(serverUrl);
    if (server.protocol !== "https:" || !OFFICIAL_SERVICE_ORIGINS.has(server.origin)) return null;
    origin = server.origin;
  } catch { return null; }
  return origin + "/services" + hash;
}

function OfficialServicesLink({ serverUrl, hash = "", label }: { serverUrl: string; hash?: string; label?: string }) {
  const { tr } = useI18n();
  const showError = useNotice("error");
  const url = officialServicesUrl(serverUrl, hash);
  if (!url) return null;
  return (
    <a className="service-guide" href={url} target="_blank" rel="noopener noreferrer" onClick={event => {
      if (isWebShellDocument()) return;
      event.preventDefault();
      void invoke("agent_runtime_open_url", { url }).catch(() =>
        showError(tr("无法打开 Keyline 官网。", "Could not open the Keyline website.")));
    }}>
      {label ?? tr("官网服务", "Services website")}<span aria-hidden="true"> ↗</span>
    </a>
  );
}

function serviceName(kind: Exclude<ServicePlan["kind"], "team">) {
  if (kind === "ai") return tr("AI 额度", "AI allowance");
  if (kind === "cloud") return tr("个人云服务", "Personal cloud");
  return tr("AI 额度 + 个人云服务", "AI allowance + personal cloud");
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
    tr("跨设备附件与文件传输 / 团队主动分享（服务端零留存）", "Cross-device file transfers & team publishing (zero retention)"),
    limits.hubItems != null
      ? tr("{n} 项私有发布", limits.hubItems === 1 ? "{n} private publication" : "{n} private publications", { n: formatNumber(limits.hubItems) })
      : tr("私有发布数不限", "Unlimited private publications"),
  ].filter(Boolean).join(" · ");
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

function ledgerKindLabel(kind: ComputeLedgerItem["kind"]) {
  if (kind === "topup") return tr("算力充值", "Compute top-up");
  if (kind === "bonus") return tr("赠送额度", "Bonus credit");
  return tr("余额调整", "Balance adjustment");
}

function usageSourceLabel(item: ComputeUsageItem) {
  if (item.walletTokens > 0 && item.freeTokens > 0) return tr("周期额度 + 算力余额", "Periodic + compute balance");
  if (item.walletTokens > 0) return tr("算力余额", "Compute balance");
  if (item.packTokens > 0) return tr("历史加量包", "Legacy boost");
  return tr("历史周期额度", "Periodic allowance");
}

function usageTitleLabel(item: ComputeUsageItem) {
  const sourceEngine = formatMediaSourceEngineLabel(item.mediaSource);
  if (item.category && item.category !== "chat") {
    const kindText = formatMediaKindLabel(item.category, tr);
    const modelText = item.publicModel ? formatMediaModelLabel(item.publicModel) : tr("官方媒体", "Official Media");
    const core = `${modelText} · ${kindText}`;
    return sourceEngine ? `${core}（${sourceEngine}）` : core;
  }
  if (item.category === "chat") {
    return tr("Keyline AI 对话", "Keyline AI Chat");
  }
  return usageSourceLabel(item);
}

function ComputeHistory({ ledger, usage }: { ledger?: ComputeLedgerItem[]; usage?: ComputeUsageItem[] }) {
  const { tr } = useI18n();
  const hasLedger = (ledger?.length ?? 0) > 0;
  const hasUsage = (usage?.length ?? 0) > 0;
  if (!hasLedger && !hasUsage) return null;
  return (
    <details className="service-history">
      <summary>{tr("近期充值与消耗明细", "Recent top-ups & usage")}</summary>
      <div className="service-history-body">
        {hasLedger && (
          <div className="service-history-group">
            <div className="service-history-heading">{tr("算力流水", "Credit ledger")}</div>
            {ledger!.slice(0, 8).map(item => (
              <div key={item.id} className="service-history-row">
                <div>
                  <strong>{ledgerKindLabel(item.kind)}</strong>
                  <span>
                    {formatDateTime(item.createdAt, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    {item.expiresAt ? tr(" · {time} 到期", " · Expires {time}", {
                      time: formatDateTime(item.expiresAt, { dateStyle: "medium" }),
                    }) : ""}
                  </span>
                </div>
                <div className="service-history-amount">
                  <strong>{item.deltaCny >= 0 ? "+" : ""}{formatCny(item.deltaCny)}</strong>
                  <span>{tr("余额 {amount}", "Bal {amount}", { amount: formatCny(item.balanceAfterCny) })}</span>
                </div>
              </div>
            ))}
          </div>
        )}
        {hasUsage && (
          <div className="service-history-group">
            <div className="service-history-heading">{tr("近期消耗", "Recent consumption")}</div>
            {usage!.slice(0, 8).map(item => {
              const title = usageTitleLabel(item);
              const funding = usageSourceLabel(item);
              const timeText = formatDateTime(item.createdAt, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
              return (
                <div key={item.id} className="service-history-row">
                  <div>
                    <strong>{title}</strong>
                    <span>{title === funding ? timeText : `${funding} · ${timeText}`}</span>
                  </div>
                  <div className="service-history-amount">
                    <strong>{item.costCny > 0 ? "-" + formatCny(item.costCny) : formatCny(0)}</strong>
                    {item.state === "reserved" && <span>{tr("计费中", "Pending")}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </details>
  );
}

function OfficialMediaCatalog({ catalog }: { catalog?: MediaCatalogSnapshot | null }) {
  const { tr } = useI18n();
  const [copiedModel, setCopiedModel] = useState("");
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  if (!catalog || !catalog.available) return null;

  const categories: Array<{ kind: OfficialMediaKind; data: MediaCatalogCategorySnapshot }> = [
    { kind: "image", data: catalog.images },
    { kind: "video", data: catalog.videos },
    { kind: "music", data: catalog.music },
    { kind: "speech", data: catalog.speech },
  ];

  const handleCopyModel = (modelId: string) => {
    void copyTextToClipboard(modelId).then(() => {
      setCopiedModel(modelId);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedModel(""), 1600);
    }).catch(() => {});
  };

  return (
    <SettingsGroup title={tr("Keyline 官方多媒体能力", "Keyline Official Media")}>
      <div className="service-media-intro">
        {tr(
          "Keyline AI 直接可用；Codex、Claude Code、Antigravity 等支持 MCP 的外部引擎默认走各自能力，对话中点名以下模型（或引擎无对应能力）时会自动调用，共用当前账号算力。",
          "Available directly in Keyline AI. External MCP engines (Codex, Claude Code, Antigravity, etc.) keep their own defaults and call these models when you name them or when the engine lacks that capability, sharing your Keyline compute balance.",
        )}
      </div>
      {categories.map(({ kind, data }) => (
        <SettingsRow
          key={kind}
          label={formatMediaKindLabel(kind, tr)}
          description={data.enabled
            ? tr("点击模型标签可复制名称，在任意引擎对话中点名即可使用", "Click a model badge to copy its ID and mention it in any engine")
            : tr("当前云端暂未配置该品类上游模型", "No upstream models enabled on this server yet")}
        >
          {data.enabled ? (
            <div className="service-media-chips">
              {data.models.map((model) => {
                const isDefault = data.defaultModel === model.id && data.models.length > 1;
                const isCopied = copiedModel === model.id;
                return (
                  <button
                    key={model.id}
                    type="button"
                    className="service-media-chip"
                    data-default={isDefault || undefined}
                    title={tr("点击复制模型 ID：{id}", "Click to copy model ID: {id}", { id: model.id })}
                    onClick={() => handleCopyModel(model.id)}
                  >
                    <span>{model.displayName}</span>
                    {isCopied ? (
                      <small>{tr("已复制", "Copied")}</small>
                    ) : isDefault ? (
                      <small>{tr("默认", "Default")}</small>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <span className="service-media-empty">{tr("未启用", "Off")}</span>
          )}
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

function PersonalUsage({ result }: { result: Extract<ServiceResult, { state: "ready" }> }) {
  const { ai, cloud } = result.summary;
  const remaining = formatQuotaPercent(ai.remainingPercent);
  const prepaid = ai.prepaid;
  const freeAllowance = ai.freeAllowance;
  const freeRemote = cloud.freeRemoteAccess === true;
  const now = Date.now();
  const hasLegacyAiGrant = personalGrants(result.summary).some(
    g => g.status === "active" && g.startsAt <= now && now < g.expiresAt
      && (g.plan.kind === "ai" || g.plan.kind === "bundle")
      && g.plan.limits.packTokens == null,
  );
  return (
    <>
      {prepaid ? (
        <SettingsGroup title={tr("Keyline 算力（按量预付费）", "Keyline Compute (Pay-as-you-go)")}>
          <SettingsRow
            label={tr("预付费算力余额", "Prepaid compute balance")}
            description={!ai.enabled
              ? tr("当前云端未开通内置 AI 与媒体算力", "Built-in AI and media compute are disabled on this server")
              : prepaid.bonusCny > 0 && prepaid.paidCny > 0
                ? tr(
                  "含充值 {paid}（永久有效）+ 赠送额度 {bonus}{expiry}。优先消耗限时赠送额度，按实际用量扣费，不绑定个人云。",
                  "Includes {paid} top-up (never expires) + {bonus} bonus{expiry}. Expiring bonus is used first; pay-as-you-go, independent of Personal Cloud.",
                  {
                    paid: formatCny(prepaid.paidCny),
                    bonus: formatCny(prepaid.bonusCny),
                    expiry: prepaid.nextBonusExpiresAt
                      ? tr("（最早 {time} 到期）", " (earliest expires {time})", {
                        time: formatDateTime(prepaid.nextBonusExpiresAt, { dateStyle: "medium" }),
                      })
                      : "",
                  },
                )
                : prepaid.bonusCny > 0
                  ? prepaid.nextBonusExpiresAt
                    ? tr(
                      "当前含赠送额度 {bonus}（最早 {time} 到期），过期后自动失效。按需充值后余额永久有效，不绑定个人云。",
                      "Includes {bonus} bonus credit (earliest expires {time}, expires automatically). Top-up balance never expires and is independent of Personal Cloud.",
                      {
                        bonus: formatCny(prepaid.bonusCny),
                        time: formatDateTime(prepaid.nextBonusExpiresAt, { dateStyle: "medium" }),
                      },
                    )
                    : tr(
                      "当前含赠送额度 {bonus}，永久有效。按需充值后余额永久有效，不绑定个人云。",
                      "Includes {bonus} permanent bonus credit. Top-up balance never expires and is independent of Personal Cloud.",
                      { bonus: formatCny(prepaid.bonusCny) },
                    )
                  : prepaid.paidCny > 0
                    ? tr(
                      "充值余额永久有效不清零，按实际用量实时扣费；不做月订阅，与个人云服务独立计费。",
                      "Top-up balance never expires and deducts by actual usage. No monthly subscription; separate from Personal Cloud.",
                    )
                    : tr(
                      "当前暂无可用算力余额。不做月订阅、不绑定个人云，可前往官网按需充值，充值余额永久有效。",
                      "No compute balance available. No monthly subscription or cloud bundle — top up as needed on the website; balance never expires.",
                    )}
          >
            <div className="service-balance-control">
              <strong className="service-balance-value">{formatCny(prepaid.balanceCny)}</strong>
              <OfficialServicesLink serverUrl={result.serverUrl} hash="#compute" label={tr("官网充值", "Top up")} />
            </div>
          </SettingsRow>
          {ai.enabled && hasLegacyAiGrant && freeAllowance?.enabled && (
            <SettingsRow
              label={tr("历史套餐周期额度", "Legacy plan allowance")}
              description={tr("{reset} · 超出后自动扣除预付费余额", "{reset} · Overflow deducts from prepaid balance", {
                reset: weeklyResetLabel(freeAllowance.resetsAt),
              })}
            >
              <div className="service-meter">
                <meter
                  aria-label={tr("历史套餐剩余额度", "Remaining legacy plan allowance")}
                  min={0}
                  max={100}
                  value={freeAllowance.remainingPercent}
                />
                <strong>{formatQuotaPercent(freeAllowance.remainingPercent)}</strong>
              </div>
            </SettingsRow>
          )}
          <ComputeHistory ledger={ai.recentLedger} usage={ai.recentUsage} />
        </SettingsGroup>
      ) : (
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
          </SettingsRow>
        </SettingsGroup>
      )}
      {cloud.enabled === false ? (
        <SettingsGroup title={serviceName("cloud")}>
          {freeRemote && (
            <SettingsRow
              label={tr("基础远程协作（免费）", "Base remote access (Free)")}
              description={tr(
                "已免费包含 P2P 直连、在线转发文本操作与远程审批，服务端不留存个人业务数据。",
                "Includes free P2P direct, live text relay and remote approvals with zero server retention of personal data.",
              )}
            />
          )}
          <SettingsRow
            label={tr("个人云服务未开通", "Personal cloud is inactive")}
            description={freeRemote
              ? tr(
                "跨设备附件上传、远程文件/产物传输、团队主动分享与云端 Webhook 推送需开通个人云服务。仍可接收团队分享。",
                "Cross-device attachment uploads, remote file/artifact transfers, team publishing and cloud webhooks require Personal Cloud. You can still receive team shares.",
              )
              : tr(
                "跨设备远程访问、实时附件流式传输和团队主动分享暂不可用。仍可接收团队分享。",
                "Remote access, live attachment streaming and team publishing are unavailable. You can still receive team shares.",
              )}
          />
        </SettingsGroup>
      ) : (
        <SettingsGroup title={serviceName("cloud")}>
          <SettingsRow
            label={tr("多设备在线访问", "Live cross-device access")}
            description={freeRemote
              ? tr(
                "已开通个人云服务：包含免费基础远程与跨设备附件上传、远程文件/产物传输、云端 Webhook，服务端不留存个人业务数据。多机同步请使用自带云盘。",
                "Personal Cloud active: includes cross-device attachments, remote file/artifact transfers and cloud webhooks with zero server retention. Use your own cloud drive for multi-device sync.",
              )
              : tr("优先通过 P2P 直连在线电脑，无法直连时由服务端实时转发；服务端不留存个人对话、任务和附件。多机同步请使用自带云盘。", "Connects to your online computer via P2P first or live relay. No personal chats, tasks or attachments are stored on the server. Use your own cloud drive for multi-device sync.")}
          />
          {cloud.usedHubItems !== undefined && (
            <SettingsRow
              label={tr("私有发布", "Private publications")}
              description={tr("向团队分享的伙伴、技能和小工具。同一资源分享给多个团队只计一次。", "Partners, skills and tools shared with teams. Sharing the same resource with multiple teams counts once.")}
            >
              {capacity(cloud.usedHubItems, cloud.hubItems ?? null)}
            </SettingsRow>
          )}
        </SettingsGroup>
      )}
    </>
  );
}

function ActiveBenefits({ summary }: { summary: ServiceSummary }) {
  const now = Date.now();
  const weekly = summary.ai.resetPeriodDays === 7;
  const active = personalGrants(summary).filter(g => g.status === "active" && g.startsAt <= now && now < g.expiresAt)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  return (
    <SettingsGroup title={tr("生效中的权益", "Active benefits")}>
      {!active.length && <p className="settings-note service-empty">{summary.cloud.enabled === false && summary.ai.enabled
        ? summary.cloud.freeRemoteAccess
          ? summary.ai.prepaid && summary.ai.prepaid.balanceTokens > 0
            ? tr("当前使用按量算力余额与免费基础远程，暂未开通个人云服务。", "Using compute balance and free base remote access. Personal cloud is inactive.")
            : tr("当前使用免费基础远程协作，暂未开通个人云服务。", "Using free base remote access. Personal cloud is inactive.")
          : tr("当前使用按量算力余额，暂未开通个人云服务。", "Using pay-as-you-go compute. Personal cloud is inactive.")
        : tr("暂无额外权益，当前使用默认额度。", "No add-ons active. Default limits apply.")}</p>}
      {active.map(({ id, plan, expiresAt, gift }) => (
        <SettingsRow key={id} label={plan.name}
          description={plan.kind === "bundle" ? included(plan, weekly)
            : [serviceName(plan.kind), included(plan, weekly)].join(" · ")}>
          <div className="service-expiry">
            {gift && <strong>{tr("赠送", "Gift")}</strong>}
            <span>{tr("{time} 到期", "Expires {time}", { time: formatDateTime(expiresAt, { dateStyle: "medium", timeStyle: "short" }) })}</span>
          </div>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

export function ServiceOverview({ result, mediaCatalog, busy, resourceRequest, view, onRefresh, onLogin }: ServiceNavigation & {
  result?: ServiceResult;
  mediaCatalog?: MediaCatalogSnapshot | null;
  busy: boolean;
  onRefresh: () => void;
  onLogin: () => void;
}) {
  const { tr } = useI18n();
  const personalFilesOnly = view === "shared-resources";
  const refresh = <Button variant="capsule" size="small" disabled={busy} onClick={onRefresh}>
    {busy ? tr("刷新中…", "Refreshing…") : tr("刷新", "Refresh")}
  </Button>;
  if (!result) return (
    <p role="status" className="settings-note">
      {personalFilesOnly
        ? tr("正在读取共享资源…", "Loading shared resources…")
        : tr("正在读取权益与用量…", "Loading benefits and usage…")}
    </p>
  );
  if (result.state !== "ready") {
    const messages = {
      signedOut: personalFilesOnly
        ? tr("登录 Keyline 账号，查看共享资源。", "Sign in to Keyline to view shared resources.")
        : tr("登录 Keyline 账号，查看 AI 额度和个人云服务。", "Sign in to Keyline to view your AI allowance and personal cloud services."),
      unsupported: tr("当前版本暂不支持查看权益与用量，请在云端升级后刷新。", "This server does not support benefits and usage yet. Refresh after the server is upgraded."),
      upgrade: tr("请更新 Keyline 客户端后重试。", "Update Keyline and try again."),
      error: personalFilesOnly
        ? tr("暂时无法读取共享资源，请检查网络后刷新。", "Could not load shared resources. Check your connection and refresh.")
        : tr("暂时无法读取权益与用量，请检查网络后刷新。", "Could not load benefits and usage. Check your connection and refresh."),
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
  const files = summary.cloud.usedHubItems !== undefined && (
    <PersonalFiles
      key={result.serverUrl + "/" + summary.account.id}
      resourceRequest={resourceRequest}
      canShare={summary.cloud.enabled !== false}
      standalone={personalFilesOnly}
    />
  );

  if (personalFilesOnly) {
    return (
      <div className="settings-page service-settings" aria-busy={busy}>
        {files || <p className="settings-note">{tr("当前无法查看共享资源。", "Shared resources are unavailable.")}</p>}
      </div>
    );
  }

  return (
    <div className="settings-page service-settings" aria-busy={busy}>
      <div className="service-account">
        <span>{summary.account.email}</span>
        <OfficialServicesLink serverUrl={result.serverUrl} />
        {refresh}
      </div>
      <PersonalUsage result={result} />
      <OfficialMediaCatalog catalog={mediaCatalog} />
      {view !== "usage" && files}
      <ActiveBenefits summary={summary} />
    </div>
  );
}

export default function ServiceSettings(navigation: ServiceNavigation) {
  const { tr } = useI18n();
  const [result, setResult] = useState<ServiceResult>();
  const [mediaCatalog, setMediaCatalog] = useState<MediaCatalogSnapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const generation = useRef(0);
  const account = useRef<string | undefined>(undefined);
  const cloudAccess = useRef<boolean | undefined>(undefined);

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    setBusy(true);
    const [next, nextMedia] = await Promise.all([
      invoke<ServiceResult>("agent_workspace_rpc", { method: "cloud_entitlements_get", args: {} })
        .catch(() => ({ state: "error" } as const)),
      invoke<MediaCatalogSnapshot>("agent_workspace_rpc", { method: "cloud_media_catalog_get", args: {} })
        .catch(() => null),
    ]);
    if (generation.current !== current) return;
    if (next.state === "ready") {
      account.current = next.serverUrl + "|" + next.summary.account.id;
      cloudAccess.current = next.summary.cloud.enabled ?? cloudAccess.current;
      setMediaCatalog(nextMedia);
    } else if (next.state === "signedOut") {
      account.current = "";
      cloudAccess.current = undefined;
      setMediaCatalog(null);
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
    window.addEventListener("focus", refresh);
    void refresh();
    return () => {
      window.removeEventListener("keyline-sharing-change", refresh);
      window.removeEventListener("focus", refresh);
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
      result.summary.ai.resetsAt ?? 0,
      result.summary.ai.prepaid?.nextBonusExpiresAt ?? 0,
      ...result.summary.grants.flatMap(g => [g.startsAt, g.expiresAt]),
    ].filter(t => t > now);
    const delay = Math.min(...deadlines) - now + 1_000;
    if (delay <= 2_147_483_647) {
      const timer = window.setTimeout(refresh, delay);
      return () => window.clearTimeout(timer);
    }
  }, [result, refresh]);

  return <ServiceOverview {...navigation} result={result} mediaCatalog={mediaCatalog} busy={busy} onRefresh={refresh}
    onLogin={() => openKeylineAccountAuthModal({
      contextHint: tr("登录后查看个人权益与用量。", "Sign in to view your benefits and usage."),
      onSuccess: accountChanged,
    })} />;
}
