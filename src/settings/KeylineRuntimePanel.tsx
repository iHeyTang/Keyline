import { useState, type ReactNode } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import type { RuntimeAuthStateInfo, RuntimeModelCatalog, RuntimeProviderRecord, RuntimeQuotaSnapshot } from "../../packages/agent/protocol.ts";
import { KeylineAiAccess, keylineAiDisclosure } from "../panels/KeylineAiAccess";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { useI18n } from "../shared/i18n";
import { SettingsSelect } from "./controls";
import { quotaWindowTone } from "./runtime-quota-presentation";

export function CloudModelSelect({ catalog, value, onChange, disabled, assistant }: {
  catalog?: RuntimeModelCatalog;
  value: string;
  onChange: (model: string) => void;
  disabled: boolean;
  assistant?: boolean;
}) {
  const { tr } = useI18n();
  const models = catalog?.models ?? [];
  const inherited = assistant ? catalog?.configuredDefault : catalog?.cloudDefault;
  const fallback = models.find(m => m.id === inherited)?.displayName;
  const current = models.find(m => m.id === value);
  const unavailable = tr("模型已下线", "Model unavailable");
  const label = assistant ? tr("引擎默认", "Runtime default") : tr("云端默认", "Cloud default");
  const defaultLabel = fallback ? `${label} · ${fallback}` : label;
  if (!models.length && !value) return <span className="rt-installed-meta">{tr("暂无可用模型", "No available models")}</span>;
  if (models.length === 1 && !value && !assistant) {
    return <span className="rt-ai-model-name" title={models[0].id}>{models[0].displayName}</span>;
  }
  return (
    <SettingsSelect
      aria-label={assistant ? tr("系统辅助模型", "System assistant model") : tr("Keyline AI 默认模型", "Keyline AI default model")}
      className="rt-ai-model"
      disabled={disabled}
      value={value}
      selectedLabel={value ? current?.displayName ?? unavailable : defaultLabel}
      onChange={event => onChange(event.target.value)}
    >
      <option value="">{defaultLabel}</option>
      {value && !current && <option value={value} disabled>{unavailable}</option>}
      {models.map(m => <option key={m.id} value={m.id}>{m.displayName}</option>)}
    </SettingsSelect>
  );
}

export function KeylineRuntimePanel({ provider, quota, auth, busy, onRefresh, onModel, resetText, refreshIcon }: {
  provider: RuntimeProviderRecord;
  quota?: RuntimeQuotaSnapshot;
  auth?: RuntimeAuthStateInfo;
  busy: boolean;
  onRefresh: () => Promise<void>;
  onModel: (model: string) => void;
  resetText: string;
  refreshIcon: ReactNode;
}) {
  const { tr } = useI18n();
  const ready = provider.available && auth?.status !== "unauthenticated";
  const windows = ready && quota?.coverage === "live_quota" ? quota.windows : [];
  const [showRequests, setShowRequests] = useState(false);
  const requestWindow = windows.find(win => win.id === "daily-requests");
  const lowRequests = requestWindow && requestWindow.remainingPercent <= 10;
  const catalog = quota?.modelCatalog;
  const local = quota?.localUsage;
  const count = (n: number) => n.toLocaleString();
  const refreshLabel = tr("刷新模型和额度", "Refresh models and quota");
  return (
    <div className="rt-installed-row rt-ai-panel">
      <div className="rt-installed-main">
        <div className="rt-installed-icon"><RuntimeEngineIcon provider={provider} size={21} /></div>
        <div className="rt-installed-title-line">
          <span className="rt-installed-name">{provider.name}</span>
          <span className="rt-badge" data-tone="plan">{tr("内置", "Built-in")}</span>
          <Tooltip content={keylineAiDisclosure()} placement="up" renderAnchor={props => (
            <button {...props} type="button" className="rt-quota-icon-btn" aria-label={keylineAiDisclosure()}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
                <circle cx="8" cy="8" r="6.25" /><path d="M8 7v4M8 4.5v1.2" />
              </svg>
            </button>
          )} />
          {ready && quota?.limitReached && <span className="rt-badge" data-tone="warn">{requestWindow?.remainingPercent === 0 ? tr("今日请求已用完", "Daily request limit reached") : tr("额度已用完", "Limit reached")}</span>}
        </div>
        {!ready
          ? <KeylineAiAccess compact provider={provider} auth={auth} refreshing={busy} onRefresh={onRefresh} />
          : <div className="rt-ai-actions">
              {catalog && <CloudModelSelect catalog={catalog} value={catalog.preferredModel ?? ""} disabled={busy} onChange={onModel} />}
              <Tooltip content={refreshLabel} placement="up" renderAnchor={props => (
                <button {...props} type="button" className="rt-quota-icon-btn" aria-label={refreshLabel} disabled={busy} onClick={() => void onRefresh()}>
                  {refreshIcon}
                </button>
              )} />
            </div>}
      </div>
      {windows.length > 0 ? (
        <div className="rt-quota-strip">
          <div className="rt-quota-head">
            <span className="rt-quota-head-label">{tr("剩余额度", "Remaining quota")}</span>
            <div className="rt-ai-quota-actions">
              <span className="rt-quota-head-label">{resetText}</span>
              {requestWindow && !lowRequests && (
                <button type="button" className="rt-ai-details" aria-expanded={showRequests} onClick={() => setShowRequests(open => !open)}>
                  {tr("请求详情", "Request details")}
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden>
                    <path d="m2 3.5 3 3 3-3" />
                  </svg>
                </button>
              )}
            </div>
          </div>
          {windows.map(win => {
            const requests = win.id === "daily-requests";
            if (requests && !lowRequests && !showRequests) return null;
            const label = requests ? tr("模型请求", "Requests") : "Token";
            const detail = requests ? undefined : tr("含处理中请求预占的额度。", "Includes reservations for active requests.");
            const percent = Math.min(100, Math.max(0, win.remainingPercent));
            return (
              <div key={win.id} className="rt-ai-counter" title={detail}>
                <span className="rt-quota-row-label">{label}</span>
                <div className="rt-quota-bar-track" role="meter" aria-label={label} aria-valuenow={Number(percent.toFixed(2))} aria-valuemin={0} aria-valuemax={100}>
                  <div className="rt-quota-bar-fill" data-tone={quotaWindowTone(win)} style={{width: percent + "%"}} />
                </div>
                <span className="rt-ai-remaining" data-tone={quotaWindowTone(win)}>
                  {win.remaining != null && win.limit != null ? `${count(win.remaining)} / ${count(win.limit)}` : `${Math.round(percent)}%`}
                </span>
                {win.used != null && <span className="rt-ai-used">{tr("已用 {n}", "{n} used", { n: count(win.used) })}</span>}
              </div>
            );
          })}
          {requestWindow && (showRequests || lowRequests) && (
            <span className="rt-quota-head-label">{tr("一次运行可能请求模型多次。", "One run may make multiple model requests.")}</span>
          )}
        </div>
      ) : ready && <span className="rt-installed-meta">{busy ? tr("正在读取额度…", "Loading quota…") : tr("额度暂不可用", "Quota unavailable")}</span>}
      {ready && quota?.rateLimitAlert && !quota.limitReached && <div className="rt-quota-alert">{quota.rateLimitAlert.message}</div>}
      {local && (ready || local.monthRuns > 0 || local.todayRuns > 0) && (
        <div className="rt-quota-metrics rt-ai-runs">
          <span className="rt-metric-k">{tr("本机运行", "Local runs")}</span>
          <span>{tr("今日 {n} 次", "Today {n}", { n: count(local.todayRuns) })}</span>
          <span>{tr("本月 {n} 次", "This month {n}", { n: count(local.monthRuns) })}</span>
        </div>
      )}
    </div>
  );
}
