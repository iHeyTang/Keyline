import type { ReactNode } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import { formatMediaKindLabel, type MediaCatalogSnapshot, type OfficialMediaKind } from "../../packages/agent/media-provenance.ts";
import type { RuntimeAuthStateInfo, RuntimeProviderRecord, RuntimeQuotaSnapshot } from "../../packages/agent/protocol.ts";
import { KeylineAiAccess, keylineAiDisclosure } from "../panels/KeylineAiAccess";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { formatCny, weeklyResetLabel } from "../shared/ai-allowance";
import { formatDateTime, useI18n } from "../shared/i18n";
import { formatQuotaPercent, quotaWindowTone } from "./runtime-quota-presentation";

export function KeylineRuntimePanel({ provider, quota, auth, mediaCatalog, busy, onRefresh, resetText, refreshIcon }: {
  provider: RuntimeProviderRecord;
  quota?: RuntimeQuotaSnapshot;
  auth?: RuntimeAuthStateInfo;
  mediaCatalog?: MediaCatalogSnapshot | null;
  busy: boolean;
  onRefresh: () => Promise<void>;
  resetText: string;
  refreshIcon: ReactNode;
}) {
  const { tr } = useI18n();
  const ready = provider.available && auth?.status !== "unauthenticated";
  const enabledMediaKinds: OfficialMediaKind[] = mediaCatalog?.available
    ? ([
        mediaCatalog.images.enabled ? "image" : null,
        mediaCatalog.videos.enabled ? "video" : null,
        mediaCatalog.music.enabled ? "music" : null,
        mediaCatalog.speech.enabled ? "speech" : null,
      ].filter((k): k is OfficialMediaKind => k !== null))
    : [];
  const live = ready && quota?.coverage === "live_quota";
  const tokens = live ? quota.windows.find(win => win.id === "weekly-tokens" || win.id === "daily-tokens") : undefined;
  const prepaid = live ? quota.prepaid : undefined;
  const freeAllowance = live ? quota.freeAllowance : undefined;
  const weekly = tokens?.id === "weekly-tokens";
  const requests = live ? quota.todayModelRequests : undefined;
  const local = quota?.localUsage;
  const count = (n: number) => n.toLocaleString();
  const refreshLabel = tr("刷新额度", "Refresh quota");
  const exhausted = prepaid
    ? prepaid.balanceTokens === 0 && (!freeAllowance?.enabled || freeAllowance.remainingTokens === 0)
    : tokens?.remaining === 0;
  return (
    <div className="rt-installed-row rt-ai-panel">
      <div className="rt-installed-main">
        <div className="rt-installed-icon"><RuntimeEngineIcon provider={provider} size={21} /></div>
        <div className="rt-installed-title-line">
          <span className="rt-installed-name">{provider.name}</span>
          <span className="rt-badge" data-tone="plan">{tr("内置", "Built-in")}</span>
          {ready && enabledMediaKinds.length > 0 && (
            <span className="rt-badge" data-tone="muted">
              {enabledMediaKinds.map((k) => formatMediaKindLabel(k, tr)).join(" · ")}
            </span>
          )}
          <Tooltip content={keylineAiDisclosure()} placement="up" renderAnchor={props => (
            <button {...props} type="button" className="rt-quota-icon-btn" aria-label={keylineAiDisclosure()}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
                <circle cx="8" cy="8" r="6.25" /><path d="M8 7v4M8 4.5v1.2" />
              </svg>
            </button>
          )} />
          {exhausted && (
            <span className="rt-badge" data-tone="warn">
              {prepaid ? tr("余额不足", "Low balance") : tr("额度已用完", "Limit reached")}
            </span>
          )}
        </div>
        {!ready
          ? <KeylineAiAccess compact provider={provider} auth={auth} refreshing={busy} onRefresh={onRefresh} />
          : <div className="rt-ai-actions">
              <Tooltip content={refreshLabel} placement="up" renderAnchor={props => (
                <button {...props} type="button" className="rt-quota-icon-btn" aria-label={refreshLabel} disabled={busy} onClick={() => void onRefresh()}>
                  {refreshIcon}
                </button>
              )} />
            </div>}
      </div>
      {prepaid ? (
        <div className="rt-quota-strip">
          <div className="rt-quota-head">
            <span className="rt-quota-head-label">{tr("预付费算力余额", "Prepaid compute")}</span>
            <span className="rt-quota-head-label">
              {prepaid.bonusCny > 0 && prepaid.paidCny > 0
                ? tr("含充值 {paid} + 赠送 {bonus}", "Paid {paid} + Bonus {bonus}", {
                  paid: formatCny(prepaid.paidCny),
                  bonus: formatCny(prepaid.bonusCny),
                })
                : prepaid.bonusCny > 0
                  ? prepaid.nextBonusExpiresAt
                    ? tr("赠送额度 · {time} 到期", "Bonus · Expires {time}", {
                      time: formatDateTime(prepaid.nextBonusExpiresAt, { dateStyle: "medium" }),
                    })
                    : tr("赠送额度", "Bonus credit")
                  : tr("永久有效 · 按量计费", "Never expires · Pay as you go")}
            </span>
          </div>
          <div className="rt-ai-counter">
            <span className="rt-quota-row-label">{tr("余额", "Balance")}</span>
            <strong className="rt-quota-row-pct" data-tone={exhausted ? "danger" : "ok"}>
              {formatCny(prepaid.balanceCny)}
            </strong>
          </div>
          {freeAllowance?.enabled && (
            <>
              <div className="rt-quota-head">
                <span className="rt-quota-head-label">{tr("免费体验额度", "Free trial")}</span>
                <span className="rt-quota-head-label">{weeklyResetLabel(freeAllowance.resetsAt)}</span>
              </div>
              <div className="rt-ai-counter">
                <span className="rt-quota-row-label">{tr("7 天", "7 days")}</span>
                <div
                  className="rt-quota-bar-track"
                  role="meter"
                  aria-label={tr("免费体验剩余额度", "Remaining free trial quota")}
                  aria-valuenow={Number(freeAllowance.remainingPercent.toFixed(2))}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="rt-quota-bar-fill"
                    data-tone={quotaWindowTone({
                      id: "free-trial",
                      label: "7d",
                      usedPercent: 100 - freeAllowance.remainingPercent,
                      remainingPercent: freeAllowance.remainingPercent,
                      status: freeAllowance.remainingPercent <= 0 ? "limit_reached" : freeAllowance.remainingPercent <= 10 ? "warning" : "ok",
                    })}
                    style={{ width: freeAllowance.remainingPercent + "%" }}
                  />
                </div>
                <span className="rt-quota-row-pct">
                  {formatQuotaPercent(freeAllowance.remainingPercent)}
                </span>
              </div>
            </>
          )}
        </div>
      ) : tokens ? (
        <div className="rt-quota-strip">
          <div className="rt-quota-head">
            <span className="rt-quota-head-label">{tr("剩余额度", "Remaining quota")}</span>
            <span className="rt-quota-head-label">{weekly ? weeklyResetLabel(tokens.resetsAt) : resetText}</span>
          </div>
          <div className="rt-ai-counter" title={tr("所有模型共用额度，已扣除处理中请求预占的部分。", "All models share this quota. Reservations for active requests are excluded.")}>
            <span className="rt-quota-row-label">{weekly ? tr("7 天", "7 days") : tr("今日", "Today")}</span>
            <div className="rt-quota-bar-track" role="meter" aria-label={weekly ? tr("本周期剩余额度", "Remaining quota this period") : tr("今日剩余额度", "Remaining quota today")} aria-valuenow={Number(tokens.remainingPercent.toFixed(2))} aria-valuemin={0} aria-valuemax={100}>
              <div className="rt-quota-bar-fill" data-tone={quotaWindowTone(tokens)} style={{width: tokens.remainingPercent + "%"}} />
            </div>
            <span className="rt-quota-row-pct" data-tone={quotaWindowTone(tokens)}>
              {formatQuotaPercent(tokens.remainingPercent)}
            </span>
          </div>
        </div>
      ) : ready && <span className="rt-installed-meta">{busy ? tr("正在读取额度…", "Loading quota…") : tr("额度暂不可用", "Quota unavailable")}</span>}
      {ready && quota?.rateLimitAlert && !quota.limitReached && <div className="rt-quota-alert">{quota.rateLimitAlert.message}</div>}
      {local && (ready || local.monthRuns > 0 || local.todayRuns > 0) && (
        <div className="rt-quota-metrics rt-ai-runs">
          <span className="rt-metric-k">{tr("本机运行", "Local runs")}</span>
          <span>{tr("今日 {n} 次", "Today {n}", { n: count(local.todayRuns) })}</span>
          <span>{tr("本月 {n} 次", "This month {n}", { n: count(local.monthRuns) })}</span>
          {requests != null && (
            <span className="rt-ai-requests" title={tr("一次运行可能请求模型多次。", "One run may make multiple model requests.")}>
              {tr("今日模型请求 {n} 次", "Model requests today {n}", { n: count(requests) })}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
