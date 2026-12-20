import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { BrowserWorkspaceSnapshot } from "../../packages/agent/protocol.ts";
import type { CapabilitySite } from "../../packages/agent/plugins/capability-types.ts";
import type { BrowserConversationScope } from "../shared/browser-library";
import { browserScopeId } from "../shared/browser-collaboration";
import { useI18n } from "../shared/i18n";
import { PluginIcon } from "../shared/PluginIcon";
import { capabilities } from "./capability-rpc";
import "./plugin-sites.css";

export interface PluginSitesProps {
  scope:BrowserConversationScope;
  startTabId?:string;
  onPluginOpened:(snapshot:BrowserWorkspaceSnapshot) => void;
}

export function PluginSites({scope,startTabId,onPluginOpened}:PluginSitesProps) {
  const key = JSON.stringify([browserScopeId(scope),scope.agentId]);
  return <SiteList startTabId={startTabId} key={key} storageKey={"keyline.browser.pinned."+key} scope={scope} onPluginOpened={onPluginOpened}/>;
}

function SiteList({scope,startTabId,onPluginOpened,storageKey}:PluginSitesProps & {storageKey:string}) {
  const {tr} = useI18n();
  const [sites,setSites] = useState<CapabilitySite[]>([]);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [pinned,setPinned] = useState<string[]>(() => {
    try {
      const data = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      if (Array.isArray(data)) return data.filter(k=>typeof k === "string");
    } catch { /* The shortcuts also work without storage. */ }
    return [];
  });
  const mounted = useRef(false);
  const {channelId,taskId,agentId} = scope;
  useEffect(() => {
    mounted.current = true;
    let seq = 0;
    const reload = async () => {
      const id = ++seq;
      const rows = await capabilities.sites({channelId,taskId,agentId}).catch(()=>[]);
      // Older hosts may return their full capability snapshot.
      if (id === seq) setSites(Array.isArray(rows) ? rows : []);
    };
    void reload();
    window.addEventListener("focus",reload);
    const unlisten = listen("plugin-capabilities-changed",reload);
    return () => {
      seq++;
      mounted.current = false;
      window.removeEventListener("focus",reload);
      void unlisten.then(off=>off());
    };
  },[channelId,taskId,agentId]);
  if (!sites.length) return null;
  const open = async (site:CapabilitySite) => {
    setError("");
    setBusy(true);
    try {
      const snapshot = await capabilities.openSite(scope,site.key,startTabId);
      if (mounted.current) onPluginOpened(snapshot);
    } catch (e) {
      setError(String(e));
    } finally { setBusy(false); }
  };
  const pin = (key:string) => {
    const next = pinned.includes(key) ? pinned.filter(k=>k!==key) : [key,...pinned];
    setPinned(next);
    try { localStorage.setItem(storageKey,JSON.stringify(next)); } catch { /* session only */ }
  };
  const rank = (key:string) => pinned.includes(key) ? pinned.indexOf(key) : pinned.length;
  return <section className="eb-start-section eb-plugin-sites">
    <div className="eb-start-section-head">
      <span className="eb-start-section-label">{tr("工作网站","Workspace sites")}</span>
    </div>
    <div className="eb-website-list">
      {[...sites].sort((a,b)=>rank(a.key)-rank(b.key)).map(site => {
        const active = pinned.includes(site.key);
        const label = active ? tr("取消置顶","Unpin") : tr("在当前对话置顶","Pin to this conversation");
        const host = new URL(site.homeUrl).hostname;
        const disambiguate = sites.some(other=>other.key !== site.key && other.title === site.title);
        return <div className="eb-website" key={site.key} data-pinned={active}>
          <button type="button" disabled={busy} onClick={()=>void open(site)}
            title={[site.accountLabel,site.homeUrl].filter(Boolean).join(" · ")}>
            <PluginIcon className="eb-website-icon" iconDataUrl={site.iconDataUrl} />
            <span>
              <strong>{site.title}</strong>
              <small>{disambiguate && site.accountLabel || host}</small>
            </span>
          </button>
          <button type="button" aria-pressed={active} title={label} aria-label={label+" "+site.title} onClick={()=>pin(site.key)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill={active ? "currentColor" : "none"}
              stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
              <path d="M14 3l7 7-3.4.8-4.3 4.3-.9 4L5 11.6l4-.9 4.3-4.3L14 3Z M8.5 15.5 3 21"/>
            </svg>
          </button>
        </div>;
      })}
    </div>
    {error && <small role="alert">{error}</small>}
  </section>;
}
