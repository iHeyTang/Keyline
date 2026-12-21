import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { capabilities, type FlowTarget, type SubscriptionState } from "./capability-rpc";
import { safeCapabilityUrl } from "./capability-model";

interface Props {
  slug: string;
  endpointId: string;
  sourceId: string;
  title: string;
}

export function CapabilitySubscription({ slug, endpointId, sourceId, title }: Props) {
  const { tr, formatDateTime } = useI18n();
  const [status, setStatus] = useState<SubscriptionState>();
  const [confirm, setConfirm] = useState<"enable" | "disable">();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const showNotice = useNotice();
  const latest = useRef(0);

  const update = useCallback(async (op: Parameters<typeof capabilities.subscription>[2], receipt?: string) => {
    const request = ++latest.current;
    setWaiting(true);
    setConfirm(undefined);
    setError("");
    showNotice("");
    try {
      const { verificationToken, ...next } = await capabilities.subscription({ slug, endpointId }, sourceId, op, receipt);
      if (request !== latest.current) return;
      setStatus(next);
      if (op === "replay") {
        showNotice(tr("已重新排队。同步时将回读订阅源，已处理的记录自动去重。",
          "Requeued. Sync to read from the source again. Processed items are deduplicated."));
      }
      if (op === "verify") {
        if (verificationToken) {
          // The one-time secret must not enter React state, DOM, logs or persistent storage.
          await copyTextToClipboard(verificationToken);
          if (request !== latest.current) return;
          showNotice(next.usesSigningKey
            ? tr("签名密钥已复制。请保存到发送服务，收到首条签名通知后无法再次复制。",
              "Signing key copied. Save it on the sender before the first signed notification arrives.")
            : tr("验证码已复制，请粘贴到服务商的订阅设置。", "Paste the copied code in the provider’s subscription settings."));
        } else showNotice(tr("暂未收到验证码。", "No verification code yet."), { tone: "info" });
      }
    } catch (failure) {
      if (request !== latest.current) return;
      if (op === "disable") {
        const current = await capabilities.subscription({ slug, endpointId }, sourceId, "status").catch(() => undefined);
        if (request !== latest.current) return;
        if (current) setStatus(current);
      }
      if (op === "status") setError(String(failure));
      else showNotice(String(failure), { tone: "error" });
    } finally {
      if (request === latest.current) setWaiting(false);
    }
  }, [slug, endpointId, sourceId, showNotice, tr]);

  useEffect(() => {
    void update("status");
    return () => { latest.current++; };
  }, [update]);

  return (
    <section className="kl-cap-block">
      <strong>{title}</strong>
      {status && (
        <>
          <p>{status.pendingRemoval
            ? tr("已暂停接收，等待联网删除云端订阅。", "Paused. Cloud removal will finish when online.")
            : status.enabled
            ? status.verified ? tr("已收到签名事件", "Signed event received") : tr("等待首条签名事件", "Awaiting the first signed event")
            : tr("云端回调未开启，仍可使用本地轮询。", "Cloud webhook off. Local polling is still available.")}</p>
          {status.enabled && safeCapabilityUrl(status.url) && (
            <label className="kl-cap-field">
              {tr("将地址添加到服务商的 Webhook 设置", "Add this URL to the provider’s webhook settings")}
              <input readOnly value={status.url} onFocus={(e) => e.currentTarget.select()} />
            </label>
          )}
          {status.enabled && !status.verified && (
            <button type="button" disabled={waiting} onClick={() => void update("verify")}>
              {status.usesSigningKey ? tr("复制签名密钥", "Copy signing key") : tr("获取并复制验证码", "Get and copy verification code")}
            </button>
          )}
          {status.enabled && status.supportsHistory && <>
            <button type="button" disabled={waiting} onClick={() => void update("history")}>
              {tr("查看近七天的投递记录", "View deliveries from the past seven days")}
            </button>
            {status.history && <div style={{ maxHeight: 240, overflowY: "auto" }}>
              {!status.history.length && <small>{tr("暂无投递记录", "No deliveries yet")}</small>}
              {status.history.map(item => <div key={item.receipt} className="kl-cap-row">
                <small>
                  {formatDateTime(item.receivedAt)} · {item.acknowledged ? tr("已接收", "Received") : tr("待接收", "Pending")}
                  {" · "}{tr("尝试 {n} 次 · 重投 {replays} 次", "{n} attempts · {replays} replays", {n:item.attempts, replays:item.replays})}
                </small>
                {item.acknowledged && <button type="button" disabled={waiting} onClick={() => void update("replay", item.receipt)}>
                  {tr("重新接收", "Replay")}
                </button>}
              </div>)}
            </div>}
          </>}
          <p>{tr("待处理 {pending} · 失败 {failed}", "Pending {pending} · Failed {failed}", { pending: status.pending, failed: status.failed })}
            {status.lastSyncAt ? " · " + formatDateTime(status.lastSyncAt) : ""}
          </p>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {confirm ? (
        <>
          <p>{confirm === "enable"
            ? tr("启用后，第三方的变更通知将经过 Keyline 云端接收。需先登录云端。", "Requires sign-in. Keyline Cloud will receive change notifications from this service.")
            : tr("确定删除这个账号的云端订阅和回调地址？", "Delete this account’s cloud subscription and webhook URL?")}</p>
          <div className="kl-cap-row">
            <button type="button" disabled={waiting} onClick={() => setConfirm(undefined)}>{tr("取消", "Cancel")}</button>
            <button type="button" disabled={waiting} onClick={() => void update(confirm)}>{tr("确认", "Confirm")}</button>
          </div>
        </>
      ) : (
        <div className="kl-cap-row">
          {status && !status.pendingRemoval && (
            <button type="button" disabled={waiting} onClick={() => setConfirm(status.enabled ? "disable" : "enable")}>
              {status.enabled ? tr("停用云端回调", "Disable webhook") : tr("启用云端回调", "Enable webhook")}
            </button>
          )}
          <button type="button" disabled={waiting} onClick={() => void update(status?.pendingRemoval ? "disable" : status ? "sync" : "status")}>
            {waiting ? tr("检查中…", "Checking…") : status?.pendingRemoval ? tr("重试退订", "Retry removal")
              : status ? tr("同步并重试", "Sync and retry") : tr("刷新", "Refresh")}
          </button>
        </div>
      )}
    </section>
  );
}

export function CapabilityEventFlow({ target, authorized, name, event, compact, onRequireAccess }: {
  event: import("../../packages/agent/plugins/capability-types.ts").CapabilityEventSource;
  target: FlowTarget;
  authorized: boolean;
  name: string;
  compact?: boolean;
  onRequireAccess?: () => void;
}) {
  const { tr } = useI18n();
  const [active, setActive] = useState<boolean>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [filters,setFilters] = useState<Record<string,string>>({});
  const [delivery, setDelivery] = useState<"summary" | "matter">();
  const { slug, endpointId, agentId, channelId, actionId, sourceId } = target;
  const fixedTarget = event.filters?.some(f => f.required);
  const incomplete = event.filters?.some(f => f.required && !filters[f.key]?.trim());
  useEffect(() => {
    let live = true;
    setActive(undefined);
    setError("");
    setDelivery(undefined);
    setFilters({});
    capabilities.flowStatus({ slug, endpointId, agentId, channelId, actionId, sourceId })
      .then((r) => { if (live) { setActive(r.enabled); setFilters(r.filters ?? {}); setDelivery(!r.id && fixedTarget && event.changeDigest ? "summary" : r.delivery); } })
      .catch((e) => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [slug, endpointId, agentId, channelId, actionId, sourceId, fixedTarget, event.changeDigest]);
  const title = event.title;

  async function toggle() {
    setError("");
    setPending(true);
    try {
      const result = await capabilities.setFlow(target, !active, title,
        Object.fromEntries(Object.entries(filters).filter(([,v]) => v.trim())), delivery);
      setActive(result.enabled);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setPending(false);
    }
  }

  if (compact && active === undefined) {
    return error ? <p className="kl-cap-event-status" role="alert">{error}</p>
      : <p className="kl-cap-event-status" role="status">{tr("正在读取订阅状态…", "Loading subscription…")}</p>;
  }
  if (compact && !authorized && !active) {
    return (
      <section className="kl-cap-event-gate">
        <div>
          <strong>{tr("需要读取权限", "Read access required")}</strong>
          <p>{tr("为伙伴授权对应的读取操作后，即可设置此订阅。", "Grant the corresponding read operation to configure this subscription.")}</p>
        </div>
        {onRequireAccess && <button className="kl-cap-primary" type="button" onClick={onRequireAccess}>
          {tr("前往授权", "Review access")}
        </button>}
      </section>
    );
  }

  return (
    <section className={compact ? "kl-cap-event-form" : "kl-cap-block"}>
      {!compact && <strong>{title}</strong>}
      <p>{compact && fixedTarget
        ? tr("首次读取用于比对，之后仅在指定内容变化时触发。", "The first read sets a baseline. The subscription triggers on later changes.")
        : fixedTarget
        ? tr("「{name}」首次读取用于比对，之后仅在指定内容变化时触发。", "The first read sets a baseline for {name}. Only later changes trigger this rule.", {name})
        : tr("允许「{name}」自动读取符合条件的变更。留空表示不限。", "Allow {name} to read matching changes. Leave filters empty for all.", {name})}</p>
      {event.changeDigest && <>
        <label className="kl-cap-field">
          {tr("变更处理", "Handle changes")}
          <select value={delivery ?? ""} disabled={pending || active !== false}
            onChange={e => setDelivery(e.target.value === "matter" ? "matter" : e.target.value === "summary" ? "summary" : undefined)}>
            <option value="">{tr("只读取并保留回执", "Read and record only")}</option>
            <option value="summary">{tr("在本地对话显示变更摘要", "Show a summary in the local chat")}</option>
            <option value="matter">{tr("创建或更新关联事项", "Create or update a linked matter")}</option>
          </select>
        </label>
        {delivery === "matter" && <small>{tr(
          "每个对象首次匹配时创建只读事项，后续内容变更续接未结束的事项。每次处理可能消耗模型额度。",
          "Create a read-only matter on the first match and update it on content changes while active. Each run may use model quota."
        )}</small>}
      </>}
      <div className={compact ? "kl-cap-event-fields" : "kl-cap-stack"}>
        {event.filters?.map(field => (
          <label key={field.key} className="kl-cap-field">{field.title}
            <input required={field.required} disabled={pending || active} maxLength={240} value={filters[field.key] ?? ""}
              onChange={e => setFilters({...filters,[field.key]:e.target.value})} />
          </label>
        ))}
      </div>
      {!authorized && <p>{tr("请先为伙伴授权对应读取操作。", "Grant read access to this partner first.")}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="kl-cap-event-submit">
        {compact && active && <span className="kl-cap-event-active">{tr("订阅已启用", "Subscription active")}</span>}
        <button type="button" className={compact && !active ? "kl-cap-primary" : undefined}
          disabled={pending || active === undefined || (!active && (!authorized || incomplete))} onClick={() => void toggle()}>
          {active ? tr("停用自动读取", "Disable automatic reading") : tr("启用自动读取", "Enable automatic reading")}
        </button>
      </div>
    </section>
  );
}
