import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ProactiveKind, ProactiveSuggestion } from "../../packages/agent/proactive-types.ts";
import { useI18n } from "../shared/i18n";
import { ProactiveTool } from "./ProactiveTool";
import { ProactiveDraft } from "./ProactiveDraft";
import "./proactive-help.css";

type Source = { orgId?: string; runId?: string; taskId?: string };
type Offer = {
  ticket: string;
  collapsed?: boolean;
  mode: "smart" | "prepare";
  projectId?: string;
  agentId?: string;
  channelId?: string;
  suggestion: ProactiveSuggestion;
};
type Reaction = "shown" | "later" | "never" | "tried" | "collapsed" | "saved";
export const ProactiveActions = createContext<{
  open: (kind: ProactiveKind, id: string) => void;
  saved: () => void;
} | null>(null);

function request<T>(args: Record<string, unknown>) {
  return invoke<T>("agent_workspace_rpc", { method: "proactive_help", args });
}

// Only the current, completed turn mounts this. No subscription to keystrokes,
// polling or background generation. An old reply cannot update a new thread.
export function ProactiveHelp({ orgId, runId, taskId }: Source) {
  const { locale } = useI18n();
  const [offer, setOffer] = useState<Offer | null>(null);
  useEffect(() => {
    setOffer(null);
    if (!orgId || !(runId || taskId) || !isTauri()) return;
    let generation = 0;
    const load = () => {
      // Once the user is writing something else, don't move their conversation.
      const active = document.activeElement;
      if (active instanceof HTMLElement && (active.isContentEditable && active.innerText.trim()
        || (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) && active.value.trim())) return;
      const current = ++generation;
      void request<Offer | null>({ orgId, runId, taskId, locale }).then(next => {
        if (current === generation) setOffer(next);
      }).catch(() => { /* Optional help should never interrupt a conversation. */ });
    };
    const timer = window.setTimeout(load, 350);
    const listening = listen("proactive-preferences-changed", () => {
      setOffer(null);
      load();
    }).catch(() => undefined);
    return () => {
      generation++;
      clearTimeout(timer);
      void listening.then(stop => stop?.()).catch(() => {});
    };
  }, [orgId, runId, taskId, locale]);
  return orgId && offer ? <Suggestion key={offer.ticket} orgId={orgId} offer={offer} /> : null;
}

function Suggestion({ orgId, offer }: { orgId: string; offer: Offer }) {
  const { tr } = useI18n();
  const actions = useContext(ProactiveActions);
  const { suggestion, ticket } = offer;
  const { kind, title, reason } = suggestion;
  const [expanded, setExpanded] = useState(!offer.collapsed && (kind === "calculator" || offer.mode === "prepare"));
  const [visited, setVisited] = useState(expanded);
  const [hidden, setHidden] = useState(false);
  const [saved, setSaved] = useState<{ kind: ProactiveKind; id?: string }>();
  const [error, setError] = useState(false);
  const badge = useRef<HTMLDivElement>(null);
  const touched = useRef(false);

  // Opening the window or scrolling past an off-screen result isn't an impression.
  useEffect(() => {
    if (!badge.current) return;
    let timer: number | undefined;
    let visible = false;
    const update = () => {
      clearTimeout(timer);
      if (!visible || document.hidden || touched.current) return;
      timer = window.setTimeout(() => {
        if (touched.current) return;
        touched.current = true;
        void request({ orgId, ticket, action: offer.collapsed ? "collapsed" : "shown" }).then(ok => {
          if (!ok) setHidden(true);
        }).catch(() => {});
      }, 650);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(badge.current);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [orgId, ticket, offer.collapsed]);

  function react(action: Reaction) {
    touched.current = true;
    const dismiss = action === "never" || action === "later";
    setError(false);
    void request({ orgId, ticket, action }).then(() => {
      if (dismiss) setHidden(true);
    }).catch(() => { if (dismiss) setError(true); });
  }

  function collapse() {
    setExpanded(false);
    react("collapsed");
  }
  if (hidden) return null;
  const automation = saved?.kind === "schedule" || saved?.kind === "watcher";
  if (saved) return <div className="ph-help ph-feedback" role="status">
    <span>{automation ? tr("已保存，规则仍暂停", "Saved and paused")
      : saved.kind === "partner" ? tr("伙伴已创建", "Partner created")
      : tr("已保存", "Saved")}</span>
    {saved.id && actions && <button onClick={() => actions.open(saved.kind, saved.id!)}>
      {automation ? tr("查看规则", "View rule") : tr("打开", "Open")}
    </button>}
  </div>;

  const label = {
    calculator: tr("调整参数", "Adjust values"), tool: suggestion.slug ? tr("试用工具", "Try tool") : tr("查看工具草稿", "Review tool draft"),
    partner: tr("查看名片", "Review partner"), skill: tr("查看规范", "Review guidelines"),
    shortcut: tr("试用快捷指令", "Try shortcut"), schedule: tr("查看定时", "Review schedule"),
    watcher: tr("查看监听", "Review trigger"),
  }[kind];
  const closeLabel = tr("暂不需要，14 天内不再建议", "Dismiss for 14 days");
  const shared = {
    orgId, suggestion,
    onSaved: (id?: string, savedKind?: ProactiveKind) => {
      react("saved");
      setSaved({ id, kind: savedKind ?? kind });
      actions?.saved();
    },
    onClose: () => { setVisited(false); collapse(); },
    onOpen: actions ? (id: string) => actions.open("tool", id) : undefined,
  };
  return <section className="ph-help" data-expanded={expanded || undefined} aria-label={title}>
    <div className="ph-summary" ref={badge}>
      <button type="button" className="ph-toggle" aria-expanded={expanded} onClick={() => {
        if (expanded) return collapse();
        setVisited(true);
        setExpanded(true);
        react("tried");
      }}>
        <span>{title}</span>
        <span>{expanded ? tr("收起", "Collapse") : label}</span>
      </button>
      <button type="button" className="ph-dismiss" aria-label={closeLabel} title={closeLabel} onClick={() => react("later")}>×</button>
    </div>
    <div className="ph-reason">{reason}</div>
    {visited && <div hidden={!expanded} className="ph-body">
      {kind === "calculator" || kind === "tool" ? <ProactiveTool {...shared} />
        : <ProactiveDraft {...shared} agentId={offer.agentId} projectId={offer.projectId} channelId={offer.channelId} />}
      <button type="button" className="ph-never" onClick={() => react("never")}>
        {tr("不再建议这类工作", "Don't suggest this again")}
      </button>
    </div>}
    {error && <span role="alert">{tr("未能保存偏好，请重试", "Could not save preference. Please retry.")}</span>}
  </section>;
}
