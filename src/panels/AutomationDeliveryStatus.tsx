import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AutomationDelivery } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { Button } from "../../packages/ui/index.js";

export interface DeliveryControls {
  orgId?: string | null;
  onSetupSource?: (page: "plugins" | "connectors") => void;
  onDeliveryChange?: (delivery: AutomationDelivery) => void;
}

export function AutomationDeliveryStatus({ receipt, orgId, detail, onSetupSource, onDeliveryChange, onEdit }: DeliveryControls & {
  receipt: AutomationDelivery;
  detail?: boolean;
  onEdit?: () => void;
}) {
  const { tr, isEn } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { taskId, status, action, destination, attempts, updatedAt } = receipt;
  const labels = {
    accepted: receipt.manuallyConfirmed ? tr("已核实收到", "Receipt verified") : tr("渠道已受理", "Accepted by channel"),
    failed: tr("推送失败", "Notification failed"),
    unknown: tr("待核实是否收到", "Check delivery"),
    unchanged: tr("已跳过推送", "Notification skipped"),
    sending: tr("正在推送", "Sending"),
  };
  const run = async (method: "automation_delivery_retry" | "automation_delivery_confirm" | "automation_delivery_get", received?: boolean) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const args = { taskId, orgId: orgId ?? undefined, updatedAt, received };
    try {
      const next = await invoke<AutomationDelivery | null>("agent_workspace_rpc", { method, args });
      if (next) onDeliveryChange?.(next);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      if (method !== "automation_delivery_get") {
        const current = await invoke<AutomationDelivery | null>("agent_workspace_rpc", {
          method: "automation_delivery_get", args: { taskId, orgId: orgId ?? undefined },
        }).catch(() => null);
        if (current) onDeliveryChange?.(current);
      }
    } finally {
      setBusy(false);
    }
  };
  const time = new Date(updatedAt).toLocaleString(isEn ? "en-US" : "zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const info = [destination, time, attempts > 1 && tr("共尝试 {count} 次", "{count} attempts", { count: attempts })].filter(Boolean).join(" · ");
  const needsAction = status === "failed" || status === "unknown";
  if (!detail && !needsAction) return <span className="pp-auto-badge" title={[info, receipt.reason].filter(Boolean).join(" · ")}>{labels[status]}</span>;
  return <div className="pp-auto-delivery" data-detail={detail || undefined} data-attention={needsAction || undefined} aria-live="polite">
    <div className="pp-auto-delivery-info">
      <div className="pp-delivery-meta"><strong>{labels[status]}</strong><span>{info}</span></div>
      {(receipt.reason || error) && <div role={error ? "alert" : undefined}>{error || receipt.reason}</div>}
      {detail && receipt.externalMessageId && <details><summary>{tr("渠道回执", "Channel receipt")}</summary>{receipt.externalMessageId}</details>}
    </div>
    {needsAction && <div className="pp-auto-delivery-actions" aria-busy={busy}>
      {status === "unknown" ? <>
        <Button variant="text" size="small" disabled={busy} onClick={() => void run("automation_delivery_confirm", true)}>{tr("已核实收到", "Confirmed received")}</Button>
        <Button variant="text" size="small" disabled={busy} onClick={() => void run("automation_delivery_confirm", false)}>{tr("已核实未收到", "Confirmed missing")}</Button>
      </> : <>
        {action === "reconnect" && onSetupSource && <Button variant="text" size="small" onClick={() => onSetupSource("connectors")}>{tr("检查连接", "Check connection")}</Button>}
        {action === "check_target" && onEdit && <Button variant="text" size="small" onClick={onEdit}>{tr("检查去向", "Check destination")}</Button>}
        {receipt.canRetry
          ? <Button variant="glass" size="small" disabled={busy} title={tr("仅补发原消息，不重新取数或调用伙伴", "Retry the original message without running the tool or Partner again")} onClick={() => void run("automation_delivery_retry")}>
              {busy ? tr("补发中…", "Retrying…") : tr("仅补发原消息", "Retry notification")}
            </Button>
          : <Button variant="text" size="small" disabled={busy} onClick={() => void run("automation_delivery_get")}>{tr("刷新状态", "Refresh")}</Button>}
      </>}
    </div>}
  </div>;
}
