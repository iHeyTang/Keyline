import { matchesWebApp } from "../../packages/agent/plugins/capability-web.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { CapabilitySnapshot } from "../../packages/agent/plugins/capability-types.ts";
import { useI18n } from "../shared/i18n";
import { capabilities, type ConversationScope } from "./capability-rpc";
import { capabilityStatusLabel, declaredViews, safeCapabilityUrl, viewKey } from "./capability-model";
import { CapabilityResult } from "./CapabilityResult";
import "./capability-panel.css";

// Scope keys prevent rendering the previous conversation while a new query is in flight.
export function useCapabilityWorkspace(enabled:boolean, {agentId,channelId,taskId}:ConversationScope) {
  const scope = useMemo(() => ({agentId,channelId,taskId}),[agentId,channelId,taskId]);
  const [state,setState] = useState<{scope:ConversationScope; snapshot:CapabilitySnapshot}>();
  const seq = useRef(0);
  const reload = useCallback(async () => {
    if (!enabled || !scope.agentId || !(scope.channelId || scope.taskId)) return;
    const id = ++seq.current;
    try {
      const snapshot = await capabilities.list(scope);
      if (id === seq.current) setState({scope,snapshot});
    } catch {
      if (id === seq.current) setState(undefined);
    }
  },[enabled,scope]);
  useEffect(() => {
    if (!enabled) return;
    void reload();
    const onFocus = () => void reload();
    const unlisten = listen("plugin-capabilities-changed",onFocus);
    for (const event of ["focus","storage","keyline-views-changed"]) window.addEventListener(event,onFocus);
    return () => {
      ++seq.current;
      void unlisten.then(off => off());
      for (const event of ["focus","storage","keyline-views-changed"]) window.removeEventListener(event,onFocus);
    };
  },[enabled,reload]);
  const snapshot = enabled && state?.scope === scope ? state.snapshot : undefined;
  const views = useMemo(() => snapshot?.plugins.flatMap(declaredViews)
    .filter(v => localStorage.getItem(viewKey(v)) === "1") ?? [],[snapshot]);
  return {views,snapshot,scope,reload};
}

// The original task owns the review and result even when the plugin has no UI.
export function CapabilityDock({workspace,onOpenTab}:{
  workspace:ReturnType<typeof useCapabilityWorkspace>;
  onOpenTab:(id:string)=>void;
}) {
  const { tr } = useI18n();
  const {scope,snapshot,reload} = workspace;
  const [focus,setFocus] = useState("");
  const [error,setError] = useState("");
  const dock = useRef<HTMLDetailsElement>(null);
  const [busy,setBusy] = useState(false);
  const rows = snapshot?.receipts.filter(r => r.risk !== "read" || r.reference?.linked || r.canLink ||
    (r.source === "automation" && r.showChange && r.status === "success" && r.result?.change) ||
    ((r.source === "agent" || r.source === "cli") && r.status === "success" && (safeCapabilityUrl(r.result?.url) || r.result?.links?.length))) ?? [];
  const active = rows.filter(r => ["pending","running","unknown"].includes(r.status));
  const selected = rows.find(r => r.id === focus);
  const plugin = snapshot?.plugins.find(p => p.slug === selected?.slug);
  const action = plugin?.actions.find(a => a.id === selected?.actionId);
  const identity = plugin?.identities.find(i => i.endpointId === selected?.endpointId);
  if (!rows.length) return null;
  const run = async (operation:()=>Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (e) { setError(String(e)); dock.current?.setAttribute("open",""); }
    finally { await reload(); setBusy(false); }
  };
  const first = active[0] ?? selected ?? rows[0];
  const app = snapshot?.plugins.find(p => p.slug === first.slug);
  return <details ref={dock} className="kl-cap kl-cap-dock" onToggle={e => {
    // Once collapsed, the quick action must follow the next result in this conversation.
    if (!e.currentTarget.open) { setError(""); setFocus(""); }
  }}>
    <summary>{first.reference?.linked && tr("已关联 · ","Linked · ")}
      {app?.name} · {first.result?.title || first.reference?.resourceId || app?.actions.find(a => a.id === first.actionId)?.title}
      {" · "}<strong data-status={first.status}>{capabilityStatusLabel(first.status)}</strong>
      {first.status === "success" && safeCapabilityUrl(first.result?.url) &&
        <button type="button" disabled={busy} onClick={e => {
          e.preventDefault();
          void run(async () => onOpenTab((await capabilities.open(scope,first.id)).tabId));
        }}>{tr("打开网页 ↗","Open page ↗")}</button>}
      {active.length > 1 && " · " + tr("{n} 项待处理","{n} active",{n:active.length})}
    </summary>
    <fieldset disabled={busy}>
      {error && <p role="alert">{error}</p>}
      {selected?.reference?.linked && <div className="kl-cap-row">
        <small className="kl-cap-grow">{tr("已关联","Linked")} · {selected.reference.resourceId}
          {selected.reference.version && " · " + selected.reference.version}</small>
        <button type="button" onClick={() => void run(() => capabilities.matterResource(scope,selected.id,"refresh"))}>
          {tr("刷新关联","Refresh")}</button>
        {selected.reference.linked === "manual" &&
          <button type="button" onClick={() => void run(() => capabilities.matterResource(scope,selected.id,"unlink"))}>
            {tr("解除关联","Unlink")}</button>}
      </div>}
      {selected?.canLink && <button type="button" onClick={() =>
        void run(() => capabilities.matterResource(scope,selected.id,"link"))}>
        {tr("关联到当前事项","Link to this task")}</button>}
      {selected?.reference?.linked && !selected.result &&
        <p>{tr("刷新关联以查看最新内容和原网页。","Refresh to view the latest content and original page.")}</p>}
      {selected?.showChange && selected.result?.change && <p>{selected.result.change.summary}</p>}
      {selected && action && identity ?
        <CapabilityResult key={selected.id} receipt={selected} action={action} identity={identity}
          webApp={plugin?.webApps.find(a => a.account === action.account && matchesWebApp(a,selected.result?.url))}
          onBack={() => {setFocus("");setError("");}}
          onDecide={(approve,browserSubject) => void run(() => capabilities.decide(selected.id,approve,browserSubject))}
          onRefresh={() => void run(() => capabilities.refresh(selected.id))}
          onOpen={(artifact,linkId) => void run(async () => {
            const opened = await capabilities.open(scope,selected.id,artifact,linkId);
            onOpenTab(opened.tabId);
          })} />
        : [...active,...rows.filter(r => !active.includes(r))].map(r => {
          const p = snapshot?.plugins.find(item => item.slug === r.slug);
          return <button key={r.id} type="button" className="kl-cap-item" onClick={() => setFocus(r.id)}>
            <strong>{p?.name} · {r.result?.title ?? r.reference?.resourceId ?? p?.actions.find(a => a.id === r.actionId)?.title}</strong>
            {r.reference?.linked && <span>{tr("已关联","Linked")}{r.reference.version && " · " + r.reference.version}</span>}
            {r.showChange && r.result?.change && <span>{r.result.change.summary}</span>}
            <small>{capabilityStatusLabel(r.status)} · {new Date(r.updatedAt).toLocaleString()}</small>
          </button>;
        })}
    </fieldset>
  </details>;
}
