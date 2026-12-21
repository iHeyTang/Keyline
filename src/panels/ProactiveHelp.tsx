import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ProactiveKind, ProactiveSuggestion } from "../../packages/agent/proactive-types.ts";
import type { ReuseSource } from "../shared/proactive-revision";
import { useI18n } from "../shared/i18n";
import { ScheduleRevision, scheduleRequest, type ScheduleProposal } from "./ScheduleRevision";
import { ProactiveRevision } from "./ProactiveRevision";
import { ProactiveTool } from "./ProactiveTool";
import { ProactiveDraft } from "./ProactiveDraft";
import "./proactive-help.css";

type Source = { orgId?: string; runId?: string; taskId?: string; stream?: HTMLElement | null };
type Offer = {
  ticket: string;
  collapsed?: boolean;
  mode: "smart" | "prepare";
  projectId?: string;
  agentId?: string;
  channelId?: string;
  schedule?: ScheduleProposal;
  suggestion: ProactiveSuggestion;
};
type Reaction = "shown" | "later" | "never" | "tried" | "collapsed" | "saved";
export const ProactiveActions = createContext<{
  open: (kind: ProactiveKind, id: string, reuse?: ReuseSource) => void;
  saved: () => void;
  openTask?: (id:string)=>void;
  editTrigger?: (kind:"watcher"|"signal_flow"|"github_watcher", id:string)=>void;
  editSchedule?: (id:string)=>void;
} | null>(null);

function request<T>(args: Record<string, unknown>) {
  return invoke<T>("agent_workspace_rpc", { method: "proactive_help", args });
}

// Only the current, completed turn mounts this. No subscription to keystrokes,
// polling or background generation. An old reply cannot update a new thread.
export function ProactiveHelp({ orgId, runId, taskId, stream }: Source) {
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
  return orgId && offer ? <Suggestion key={offer.ticket} orgId={orgId} offer={offer} stream={stream} /> : null;
}

// Load once per visible set of rules. A workspace refresh must not erase an in-progress review.
export function ScheduleInsight({orgId,ids,onTask}:{orgId?:string | null;ids:string[];onTask:(id:string)=>void}) {
  const {locale}=useI18n();
  const [offer,setOffer]=useState<Offer|null>(null);
  const scope=JSON.stringify(ids);
  useEffect(()=>{
    setOffer(null);
    if(!orgId || !ids.length || !isTauri())return;
    let live=true;
    const refresh=()=>void scheduleRequest<Offer|null>({orgId,action:"insights",ids,locale}).then(next=>{
      if(live)setOffer(next);
    }).catch(()=>{if(live)setOffer(null);});
    refresh();
    const stop=listen("proactive-preferences-changed",refresh).catch(()=>undefined);
    return ()=>{live=false;void stop.then(f=>f?.());};
  },[orgId,scope,locale]);
  return orgId && offer && ids.includes(offer.suggestion.existingId ?? "")
    ? <Suggestion key={offer.ticket} orgId={orgId} offer={offer} onTask={onTask}/> : null;
}

function Suggestion({ orgId, offer, stream, onTask }: { orgId: string; offer: Offer; stream?: HTMLElement | null; onTask?:(id:string)=>void }) {
  const { tr } = useI18n();
  const actions = useContext(ProactiveActions);
  const { suggestion, ticket } = offer;
  const { kind, title, reason, existingId, intent } = suggestion;
  const [working, setWorking] = useState(false);
  const [updated, setUpdated] = useState(false);
  // Keep the answer in sight in shallow panes, even for a live calculation.
  const [expanded, setExpanded] = useState(() => intent !== "reuse" && !offer.collapsed
    && (offer.schedule?.explicit || offer.mode === "prepare" || (kind === "calculator" && (stream?.clientHeight ?? window.innerHeight) >= 480)));
  const [visited, setVisited] = useState(expanded);
  const [hidden, setHidden] = useState(false);
  const [saved, setSaved] = useState<{ kind: ProactiveKind; id?: string }>();
  const [error, setError] = useState(false);
  const badge = useRef<HTMLDivElement>(null);
  const touched = useRef(false);
  const revealUntil = useRef(0);

  // A trial or editor can grow after its RPC completes. Only reveal content
  // the user just requested. A wheel or touch scroll immediately takes priority.
  useEffect(() => {
    const panel = badge.current?.parentElement;
    if (!stream || !panel || !expanded || hidden || saved) return;
    const cancel = () => { revealUntil.current = 0; };
    const resize = new ResizeObserver(() => {
      if (performance.now() >= revealUntil.current || document.hidden) return;
      const viewport = stream.getBoundingClientRect();
      const box = panel.getBoundingClientRect();
      if (box.top >= viewport.bottom || box.bottom <= viewport.top) return;
      const overflow = box.bottom - viewport.bottom + 18;
      if (overflow <= 0) return;
      // For a tall editor keep the first fields visible on opening. A trial
      // requested from within the editor reveals its result and actions.
      const opening = badge.current?.contains(document.activeElement);
      const room = Math.max(0, box.top - viewport.top - 12);
      stream.scrollTop += opening ? Math.min(overflow, room) : overflow;
    });
    resize.observe(panel);
    stream.addEventListener("wheel", cancel, { passive: true });
    stream.addEventListener("touchmove", cancel, { passive: true });
    return () => {
      resize.disconnect();
      stream.removeEventListener("wheel", cancel);
      stream.removeEventListener("touchmove", cancel);
    };
  }, [stream, expanded, hidden, saved]);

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
    if (!updated) react("collapsed");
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

  const label = intent === "revise" ? tr("查看调整", "Review changes") : {
    calculator: tr("调整参数", "Adjust values"), tool: suggestion.slug ? tr("试用工具", "Try tool") : tr("查看工具草稿", "Review tool draft"),
    partner: tr("查看名片", "Review partner"), skill: tr("查看规范", "Review guidelines"),
    shortcut: tr("试用快捷指令", "Try shortcut"), schedule: tr("查看定时", "Review schedule"),
    watcher: tr("查看监听", "Review trigger"),
  }[kind];
  const reuseLabel = kind === "partner" ? tr("打开伙伴", "Open partner")
    : kind === "shortcut" ? tr("使用原指令", "Use shortcut")
    : kind === "schedule" || kind === "watcher" ? tr("查看规则", "View rule")
    : kind === "skill" ? tr("查看技能", "View skill") : tr("打开工具", "Open tool");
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
  return <section className="ph-help" data-expanded={expanded || undefined} aria-label={title}
    onClickCapture={event => {
      if ((event.target as Element).closest("button,summary")) revealUntil.current = performance.now() + 2200;
    }}>
    <div className="ph-summary" ref={badge}>
      <button type="button" className="ph-toggle" disabled={working}
        aria-expanded={intent === "reuse" ? undefined : expanded} onClick={() => {
        if (intent === "reuse" && existingId) {
          react("tried");
          setHidden(true);
          actions?.open(kind, existingId, { orgId, agentId: offer.agentId, projectId: offer.projectId });
          return;
        }
        if (expanded) return collapse();
        setVisited(true);
        setExpanded(true);
        react("tried");
      }}>
        <span>{title}</span>
        <span>{intent === "reuse" ? reuseLabel : expanded ? tr("收起", "Collapse")
          : updated ? tr("版本记录", "History") : label}</span>
      </button>
      <button type="button" className="ph-dismiss" disabled={working}
        aria-label={updated ? tr("关闭", "Close") : closeLabel} title={updated ? tr("关闭", "Close") : closeLabel}
        onClick={() => updated ? setHidden(true) : react("later")}>×</button>
    </div>
    {!updated && <div className="ph-reason">{reason}
      {intent === "reuse" && <button type="button" className="ph-never" onClick={() => react("never")}>
        {tr("不再建议这类工作", "Don't suggest this again")}
      </button>}
    </div>}
    {visited && <div hidden={!expanded} className="ph-body">
      {intent === "revise" && existingId && kind === "schedule" && offer.schedule ?
        <ScheduleRevision id={existingId} orgId={orgId} proposal={offer.schedule} ticket={ticket}
          onBusy={setWorking} onTask={onTask ?? actions?.openTask} onClose={collapse}
          onChanged={()=>{setUpdated(true);actions?.saved();}}/>
        : intent === "revise" && existingId && (kind === "partner" || kind === "shortcut") ?
        <ProactiveRevision id={existingId} kind={kind} orgId={orgId} projectId={offer.projectId}
          ticket={ticket} additions={suggestion.brief} onBusy={setWorking}
          onClose={collapse} onChanged={() => { setUpdated(true); actions?.saved(); }}/>
        : kind === "calculator" || kind === "tool" ? <ProactiveTool {...shared} />
        : <ProactiveDraft {...shared} agentId={offer.agentId} projectId={offer.projectId} channelId={offer.channelId} />}
      {!updated && <button type="button" disabled={working} className="ph-never" onClick={() => react("never")}>
        {tr("不再建议这类工作", "Don't suggest this again")}
      </button>}
    </div>}
    {error && <span role="alert">{tr("未能保存偏好，请重试", "Could not save preference. Please retry.")}</span>}
  </section>;
}
