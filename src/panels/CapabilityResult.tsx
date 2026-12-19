import type {
  CapabilityAction, CapabilityIdentity, CapabilityReceipt, CapabilityWebApp,
} from "../../packages/agent/plugins/capability-types.ts";
import { useI18n } from "../shared/i18n";
import { formatToolOutput } from "../shared/tool-schema-form";
import {
  capabilityRiskLabel, capabilityStatusLabel, resourcePreview, safeCapabilityUrl, type ResourceChoice,
} from "./capability-model";

interface Props {
  receipt: CapabilityReceipt;
  action?: CapabilityAction;
  identity: CapabilityIdentity;
  webApp?: CapabilityWebApp;
  onPage: (input: Record<string, unknown>) => void;
  onDecide: (approve: boolean) => void;
  onRefresh: () => void;
  onPick: (choice: ResourceChoice) => void;
  onReference?: () => void;
  onOpen: () => void;
  onBack: () => void;
}

export function CapabilityResult({
  receipt, action, identity, webApp, onDecide, onRefresh, onPick, onReference, onOpen, onBack, onPage,
}: Props) {
  const { tr, formatDateTime } = useI18n();
  const { status, input, risk, result, error } = receipt;
  const { text, items, truncated, cursor, pageToken } = resourcePreview(result?.data);
  const page = cursor && action?.inputSchema.properties.cursor ? { cursor }
    : pageToken && action?.inputSchema.properties.pageToken ? { pageToken } : undefined;
  const output = formatToolOutput(result?.data);
  const url = safeCapabilityUrl(result?.url);
  const pending = status === "pending";
  const expired = receipt.expiresAt !== undefined && receipt.expiresAt <= Date.now();
  return (
    <section className="kl-cap-block">
      <div className="kl-cap-row">
        <button type="button" onClick={onBack}>{tr("‹ 返回", "‹ Back")}</button>
        <small className="kl-cap-grow">{formatDateTime(receipt.updatedAt)}</small>
        <strong data-status={status}>{capabilityStatusLabel(status)}</strong>
      </div>
      <strong>{action?.title ?? receipt.actionId} · {capabilityRiskLabel(risk)}</strong>
      <p>{identity.title} · {receipt.endpointId}</p>
      <p>{receipt.source === "agent" ? tr("伙伴发起", "Partner request")
        : receipt.source === "automation" ? tr("自动化发起", "Automation") : tr("手动操作", "Manual")}
        {receipt.agentId && " · " + receipt.agentId}</p>
      {pending ? (
        <>
          {receipt.before !== undefined && (
            <>
              <small>{tr("当前值", "Current value")}</small>
              <pre>{formatToolOutput(receipt.before).text}</pre>
            </>
          )}
          <small>{tr("即将执行的操作参数", "Proposed action parameters")}</small>
          <dl className="kl-cap-review">
            {Object.entries(input).map(([name, value]) => (
              <div key={name}>
                <dt>{action?.inputSchema.properties[name]?.title ?? name}</dt>
                <dd>{formatToolOutput(value).text}</dd>
              </div>
            ))}
          </dl>
          {receipt.expiresAt !== undefined && <small>{tr("有效期至", "Expires")} {formatDateTime(receipt.expiresAt)}</small>}
          {expired && <p role="alert">{tr("请求已过期。", "Request expired.")}</p>}
          {risk === "paid" && <p>{tr("这项操作可能扣费，请先核对项目和费用上限。", "This may incur charges. Check the project and budget first.")}</p>}
          <div className="kl-cap-row">
            <button type="button" onClick={() => onDecide(false)}>{tr("拒绝", "Reject")}</button>
            <button type="button" className="kl-cap-primary" disabled={!action || !identity.connected || expired}
              onClick={() => onDecide(true)}>
              {tr("确认{action}", "Confirm · {action}", { action: capabilityRiskLabel(risk) })}
            </button>
          </div>
        </>
      ) : (
        <details>
          <summary>{tr("请求参数", "Request details")}</summary>
          <pre>{formatToolOutput(input).text}</pre>
        </details>
      )}
      {result?.title && <strong>{result.title}</strong>}
      {result?.remoteId && <small>{tr("远端编号", "Remote ID")} · {result.remoteId}</small>}
      {error && <p role="alert">{error}</p>}
      {status === "unknown" && <p>{tr("远端执行结果尚未确认，请核对原单，避免重复提交。", "Check the original request before submitting again.")}</p>}
      {status === "running" && result?.nextInput && action?.followUp && (
        <button type="button" onClick={onRefresh}>{tr("查询原任务", "Check original job")}</button>
      )}
      {text && <div className="kl-cap-text">{text}</div>}
      {truncated && <small>{tr("仅展示部分正文，请打开原文核对。", "Partial preview. Open the original for the full text.")}</small>}
      {items.map((item, index) => (
        <button key={index} type="button" className="kl-cap-item" disabled={!Object.keys(item.input).length}
          onClick={() => onPick(item)}>
          <strong>{item.title}</strong>
          <small>{item.description || item.id}</small>
        </button>
      ))}
      {page && status === "success" && risk === "read" && action?.expose.includes("panel") && (
        <button type="button" onClick={() => onPage({ ...input, ...page })}>{tr("下一页", "Next page")}</button>
      )}
      {output.kind === "json" && (
        <details open={!text && !items.length}>
          <summary>{tr("完整结果", "Full result")}</summary>
          <pre>{output.text}</pre>
        </details>
      )}
      {url && <small>{new URL(url).hostname}</small>}
      {url && webApp && status === "success" && (
        <p>{tr("打开后由你接管。请核对原站账号与项目，编辑完成后点「交还继续」，再核对最新内容。", "You take control when the page opens. Confirm the account and project, then choose Hand Back after editing and review the latest changes.")}</p>
      )}
      <div className="kl-cap-row">
        {url && status === "success" && <button type="button" onClick={onOpen}>{webApp?.title ?? tr("内置浏览器打开", "Open in browser")}</button>}
        {onReference && risk === "read" && status === "success" && (
          <button type="button" onClick={onReference}>{tr("引用到草稿", "Add to draft")}</button>
        )}
      </div>
    </section>
  );
}
