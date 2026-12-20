import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { aiUpgradeOffer, type ServiceResult } from "../../packages/agent/service-entitlements.ts";
import type { CloudStatusSnapshotView } from "./cloud-presentation";
import { useNotice } from "./FloatingNotice";
import { formatNumber, useI18n } from "./i18n";
import { isWebShellDocument } from "./mobile-web";
import "./plan-guide.css";

const plansUrl = "https://keyline.iheytang.com/services";

export function PlanGuide({ serverUrl, upgrade }: { serverUrl: string; upgrade?: string }) {
  const { tr } = useI18n();
  const showError = useNotice("error");
  try {
    const origin = new URL(serverUrl);
    if (origin.protocol !== "https:" || origin.origin !== "https://keyline.iheytang.com") return null;
  } catch { return null; }
  const url = upgrade ? plansUrl + "#ai-upgrade" : plansUrl;
  return (
    <a className="service-guide" href={url} target="_blank" rel="noopener noreferrer" onClick={event => {
      if (isWebShellDocument()) return;
      event.preventDefault();
      void invoke("agent_runtime_open_url", { url }).catch(() =>
        showError(tr("无法打开套餐说明。", "Could not open plan details.")));
    }}>
      {upgrade ?? tr("套餐说明", "Plan details")}<span aria-hidden="true"> ↗</span>
    </a>
  );
}

export function AiUpgrade({ result }: { result: ServiceResult }) {
  const { tr } = useI18n();
  const offer = aiUpgradeOffer(result);
  if (!offer || result.state !== "ready") return null;
  const price = formatNumber(offer.priceFen / 100, { style: "currency", currency: "CNY", minimumFractionDigits: 0 });
  const label = tr("升级 AI 进阶 · {price} / {days} 天", "Upgrade to AI Plus · {price} / {days} days",
    { price, days: offer.durationDays });
  return <PlanGuide serverUrl={result.serverUrl} upgrade={label} />;
}

// Error cards can be restored from history. Verify current eligibility before
// offering an upgrade and dismiss it on account switches or allowance resets.
export function LiveAiUpgrade() {
  const [result, setResult] = useState<ServiceResult>();
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let owner: string | undefined;
    const hide = () => {
      if (active) setResult(undefined);
      active = false;
    };
    const unlisten = listen<CloudStatusSnapshotView>("cloud-state-update", ({ payload }) => {
      if (!payload.signedIn || (owner && owner !== payload.serverUrl + "|" + payload.user?.id)) hide();
    }).catch(() => undefined);
    const refresh = async () => {
      if (!active) return;
      const next = await invoke<ServiceResult>("agent_workspace_rpc", { method: "cloud_entitlements_get", args: {} })
        .catch(() => null);
      if (!active || !next || next.state !== "ready" || !aiUpgradeOffer(next)) return hide();
      const key = next.serverUrl + "|" + next.summary.account.id;
      if (owner && owner !== key) return hide();
      owner = key;
      setResult(next);
      window.clearTimeout(timer);
      const { resetsAt, requestBlockedUntil } = next.summary.ai;
      const expires = Math.min(resetsAt ?? Infinity, requestBlockedUntil ?? Infinity);
      if (Number.isFinite(expires)) timer = window.setTimeout(hide, Math.max(0, expires - Date.now()));
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      void unlisten.then(stop => stop?.());
    };
  }, []);
  return result ? <AiUpgrade result={result} /> : null;
}
