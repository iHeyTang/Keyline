import { useState } from "react";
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
  onPage?: (input: Record<string, unknown>) => void;
  onDecide: (approve: boolean, browserSubject?:string) => void;
  onRefresh: () => void;
  onPick?: (choice: ResourceChoice) => void;
  onReference?: (partId?:string) => void;
  onOpen: (artifact?:boolean,linkId?:string) => void;
  onBack: () => void;
}

export function CapabilityResult({
  receipt, action, identity, webApp, onDecide, onRefresh, onPick, onReference, onOpen, onBack, onPage,
}: Props) {
  const { tr, formatDateTime } = useI18n();
  const { status, input, risk, result, error } = receipt;
  const [browserSubject,setBrowserSubject] = useState("");
  const data = result?.data && typeof result.data === "object" ? result.data as Record<string,unknown> : undefined;
  const blocks = Array.isArray(data?.blocks) ? data.blocks.filter(b => b && typeof b.id === "string" && typeof b.text === "string" && b.text.trim()) : [];
  const artifact = data?.artifact && typeof data.artifact === "object" && "url" in data.artifact && safeCapabilityUrl(data.artifact.url);
  const { text, items, truncated, cursor, pageToken } = resourcePreview(result?.data);
  const page = cursor && action?.inputSchema.properties?.cursor ? { cursor }
    : pageToken && action?.inputSchema.properties?.pageToken ? { pageToken } : undefined;
  const output = formatToolOutput(result?.data);
  const url = safeCapabilityUrl(result?.url);
  const pending = status === "pending";
  const completedRead = risk === "read" && status === "success";
  const recent = action?.remoteTool && receipt.before && typeof receipt.before==="object" &&
    "recent" in receipt.before && Array.isArray(receipt.before.recent) ? receipt.before.recent : [];
  const preview = action?.remoteTool ? (recent.length ? recent : undefined) : receipt.before;
  const target = action?.remoteTool && receipt.before && typeof receipt.before==="object" &&
    "target" in receipt.before && typeof receipt.before.target==="string" ? receipt.before.target : undefined;
  const expired = receipt.expiresAt !== undefined && receipt.expiresAt <= Date.now();
  return (
    <section className="kl-cap-block">
      <div className="kl-cap-row">
        <button type="button" onClick={onBack}>{tr("‹ 返回", "‹ Back")}</button>
        <small className="kl-cap-grow">{formatDateTime(receipt.updatedAt)}</small>
        <strong data-status={status}>{capabilityStatusLabel(status)}</strong>
      </div>
      <strong>{action?.title ?? receipt.actionId} · {capabilityRiskLabel(risk)}</strong>
      <p>{identity.title}{!completedRead && " · " + receipt.endpointId} · {receipt.source === "cli" ? "CLI" : receipt.source === "agent" ? tr("伙伴发起", "Partner request")
        : receipt.source === "automation" ? tr("自动化发起", "Automation") : tr("手动操作", "Manual")}
        {!completedRead && receipt.agentId && " · " + receipt.agentId}</p>
      {pending ? (
        <>
          {target && <p>{tr("待操作的资源", "Target resource")} · <code>{target}</code></p>}
          {preview !== undefined && (
            <>
              <small>{action?.remoteTool ? tr("当前会话最近使用的标识","Recent identifiers in this session") : tr("当前值", "Current value")}</small>
              <pre>{formatToolOutput(preview).text}</pre>
            </>
          )}
          <small>{tr("即将执行的操作参数", "Proposed action parameters")}</small>
          <dl className="kl-cap-review">
            {Object.entries(input).map(([name, value]) => (
              <div key={name}>
                <dt>{typeof action?.inputSchema.properties?.[name]?.title === "string" ? action.inputSchema.properties[name].title : name}</dt>
                <dd>{formatToolOutput(value).text}</dd>
              </div>
            ))}
          </dl>
          {receipt.expiresAt !== undefined && <small>{tr("有效期至", "Expires")} {formatDateTime(receipt.expiresAt)}</small>}
          {expired && <p role="alert">{tr("请求已过期。", "Request expired.")}</p>}
          {action?.remoteTool && <p role="alert">{tr("远端工具可能修改数据、外发或产生费用。请先核对参数、目标和费用，无法确认时请拒绝。",
            "This remote tool may write, send or charge. Reject it if the target, arguments or cost are unclear.")}</p>}
          {risk === "paid" && <p>{tr("这项操作可能扣费，请先核对项目和费用上限。", "This may incur charges. Check the project and budget first.")}</p>}
          {receipt.requiresBrowserIdentity && <label className="kl-cap-field">
            {tr("请在原站核实当前账号 ID 后输入。无法确认时请勿批准。","Verify and enter the account ID from the original site. Do not approve if uncertain.")}
            <input value={browserSubject} autoComplete="off" onChange={e => setBrowserSubject(e.target.value)} />
          </label>}
          <div className="kl-cap-row">
            <button type="button" onClick={() => onDecide(false)}>{tr("拒绝", "Reject")}</button>
            <button type="button" className="kl-cap-primary" disabled={!action || !identity.connected || expired || (receipt.requiresBrowserIdentity && !browserSubject.trim())}
              onClick={() => onDecide(true,browserSubject.trim())}>
              {tr("确认{action}", "Confirm · {action}", { action: capabilityRiskLabel(risk) })}
            </button>
          </div>
        </>
      ) : (
        <details>
          <summary>{tr("请求参数", "Request details")}</summary>
          {completedRead && <>
            <p>{receipt.endpointId}{receipt.agentId && " · " + receipt.agentId}</p>
            {result?.remoteId && <p>{tr("远端编号", "Remote ID")} · {result.remoteId}</p>}
          </>}
          <pre>{formatToolOutput(input).text}</pre>
        </details>
      )}
      {result?.title && <strong>{result.title}</strong>}
      {!completedRead && result?.remoteId && <small>{tr("远端编号", "Remote ID")} · {result.remoteId}</small>}
      {error && <p role="alert">{error}</p>}
      {status === "unknown" && <p>{tr("远端执行结果尚未确认，请核对原单，避免重复提交。", "Check the original request before submitting again.")}</p>}
      {receipt.suspended && <p>{tr("原授权已失效，可用当前身份核对原单。不会重新提交或恢复旧授权。","Check the original order with the current identity. No resubmission or grant renewal.")}</p>}
      {(status === "running" || status === "unknown") && (result?.nextInput || receipt.suspended) && action?.followUp && (
        <button type="button" onClick={onRefresh}>{tr("查询原任务", "Check original job")}</button>
      )}
      {text && <div className="kl-cap-text">{text}</div>}
      {onReference && risk === "read" && blocks.length > 0 && <details>
        <summary>{tr("选择段落引用", "Choose a block to cite")}</summary>
        {blocks.map(b => <button key={b.id} className="kl-cap-item" type="button"
          onClick={() => onReference(b.id)}>{b.text.slice(0,140)}</button>)}
      </details>}
      {truncated && <small>{tr("仅展示部分正文，请打开原文核对。", "Partial preview. Open the original for the full text.")}</small>}
      {items.map((item, index) => item.canReference && risk === "read" && (onReference || onPick) ? (
        <div className="kl-cap-stack" key={item.id}>
          <strong>{item.title}</strong>
          <small>{item.description}</small>
          <div className="kl-cap-row">
            {onReference && <button type="button" onClick={() => onReference(item.id)}>
              {tr("引用此项", "Cite this item")}
            </button>}
            {onPick && !!Object.keys(item.input).length && <button type="button" onClick={() => onPick(item)}>
              {tr("选择并编辑", "Select to edit")}
            </button>}
          </div>
        </div>
      ) : onPick && (
        <button key={index} type="button" className="kl-cap-item" disabled={!Object.keys(item.input).length}
          onClick={() => onPick(item)}>
          <strong>{item.title}</strong>
          <small>{item.description || item.id}</small>
        </button>
      ))}
      {onPage && page && status === "success" && risk === "read" && action?.expose.includes("panel") && (
        <button type="button" onClick={() => onPage({ ...input, ...page })}>{tr("下一页", "Next page")}</button>
      )}
      {status === "success" && result?.links?.map(link =>
        <button type="button" key={link.id} className="kl-cap-item" onClick={() => onOpen(false,link.id)}>
          <strong>{link.title} ↗</strong><small>{new URL(link.url).hostname}</small>
        </button>)}
      {output.kind === "json" && (
        <details open={!text && !items.length && !blocks.length && !url && !result?.links?.length}>
          <summary>{tr("完整结果", "Full result")}</summary>
          <pre>{output.text}</pre>
        </details>
      )}
      {url && <small>{new URL(url).hostname}</small>}
      {url && webApp && status === "success" && (
        <p>{tr("打开后由你接管。请核对原站账号与项目，编辑完成后点「交还继续」，再核对最新内容。", "You take control when the page opens. Confirm the account and project, then choose Hand Back after editing and review the latest changes.")}</p>
      )}
      <div className="kl-cap-row">
        {url && status === "success" && <button type="button" onClick={() => onOpen()}>{webApp?.homeUrl ? tr("在浏览器打开 {name}","Open {name} in browser",{name:webApp.title}) : webApp?.title ?? tr("内置浏览器打开", "Open in browser")}</button>}
        {Boolean(artifact) && status === "success" && <button type="button" onClick={() => onOpen(true)}>
          {tr("在浏览器查看成果","View output in browser")}</button>}
        {onReference && risk === "read" && status === "success" && (
          <button type="button" onClick={() => onReference(result ? undefined : receipt.reference?.partId)}>{receipt.reference && !result ? tr("重新核对并引用","Recheck and cite") : items.some(item => item.canReference) ? tr("引用全部结果", "Cite all results") : tr("引用到草稿", "Add to draft")}</button>
        )}
      </div>
    </section>
  );
}
