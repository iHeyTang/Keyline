import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useContext, useEffect, useRef, useState } from "react";
import type { InsightRef, TriggerInsight as Offer } from "../../packages/agent/trigger-insights.ts";
import { useI18n } from "../shared/i18n";
import { composerDraftCache, matterDraftKey } from "./draft-cache";
import { ProactiveActions } from "./ProactiveHelp";
import { TriggerRevision } from "./TriggerRevision";
import "./proactive-help.css";

type Props = InsightRef & {onChanged?:()=>void; onTask?:(id:string)=>void; stamp?:string|number};
const ask = <T,>(args:object) => invoke<T>("agent_workspace_rpc",{method:"proactive_help",args});

function writing() {
  const el=document.activeElement;
  return el instanceof HTMLElement && (el.isContentEditable && el.innerText.trim().length>0 ||
    (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.value.trim().length>0);
}

// Never start an optimization while the user is composing, reading a modal or
// moving between tasks. A fresh request belongs to one foreground surface only.
export function TriggerInsight({orgId,kind,id,taskId,onChanged,onTask,stamp}:Props) {
  const {locale,tr}=useI18n();
  const actions=useContext(ProactiveActions);
  const [offer,setOffer]=useState<Offer|null>(null);
  const [review,setReview]=useState<Offer|null>(null);
  const [saved,setSaved]=useState(false);
  const [failed,setFailed]=useState(false);
  const slot=useRef<HTMLElement>(null);
  const reacted=useRef(false);

  useEffect(()=>{
    if (!isTauri() || !orgId || !id) return;
    let timer:number|undefined, generation=0;
    const draft=taskId ? matterDraftKey(taskId) : undefined;
    const busy=()=>document.hidden || !document.hasFocus() || writing() ||
      (draft && composerDraftCache.hasNonEmpty(draft)) || !!document.querySelector('[aria-modal="true"]');
    const load=()=>{
      const request=++generation;
      clearTimeout(timer);
      setOffer(null);setFailed(false);
      if (busy()) return;
      timer=window.setTimeout(()=>{
        if (busy()) return;
        void ask<Offer|null>({action:"trigger_insight",orgId,kind,id,taskId,locale}).then(next=>{
          if (request===generation && !busy()) {
            reacted.current=false;
            setOffer(next);
          }
        }).catch(()=>{ /* Suggestions are optional. */ });
      },taskId ? 850 : 500);
    };
    const quiet=()=>{
      if (draft && composerDraftCache.hasNonEmpty(draft)) {
        generation++;
        clearTimeout(timer);
        setOffer(null);
      }
    };
    load();
    const stop=draft ? composerDraftCache.subscribe(draft,quiet) : undefined;
    const prefs=listen("proactive-preferences-changed",load).catch(()=>undefined);
    return ()=>{
      generation++;
      clearTimeout(timer);
      stop?.();
      void prefs.then(dispose=>dispose?.());
    };
  },[orgId,kind,id,taskId,locale,stamp]);

  useEffect(()=>{
    if (!slot.current || !offer) return;
    let visible=false,timer:number|undefined;
    const update=()=>{
      clearTimeout(timer);
      if (!visible || document.hidden || !document.hasFocus() || reacted.current) return;
      timer=window.setTimeout(()=>{
        if (reacted.current || writing() || document.querySelector('[aria-modal="true"]')) return;
        reacted.current=true;
        void ask({orgId,ticket:offer.ticket,action:"shown"}).then(ok=>{
          if (!ok) setOffer(current=>current===offer?null:current);
        }).catch(()=>{});
      },650);
    };
    const observer=new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;update();});
    observer.observe(slot.current);
    window.addEventListener("focus",update);
    window.addEventListener("blur",update);
    document.addEventListener("visibilitychange",update);
    return ()=>{
      clearTimeout(timer);observer.disconnect();
      window.removeEventListener("focus",update);
      window.removeEventListener("blur",update);
      document.removeEventListener("visibilitychange",update);
    };
  },[orgId,offer]);

  function dismiss(item:Offer,action:"later"|"never") {
    reacted.current=true;
    void ask({orgId,ticket:item.ticket,action}).then(()=>{
      setOffer(null);setReview(null);setFailed(false);
    }).catch(()=>setFailed(true));
  }
  const closeLabel=tr("暂不需要，14 天内不再建议","Dismiss for 14 days");
  const prepare=offer?.mode==="prepare";
  const patch=offer?.plan.intent.scope==="rule" ? offer.plan.intent.patch : undefined;
  const condition=patch?.fieldPredicates?.at(-1);
  const exclude=patch?.globPattern?.split(",").at(-1)?.replace(/^!exclude:\*/, "").replace(/\*$/, "");
  return <>
    {offer && !saved && <section className="ph-help ph-trigger" ref={slot} aria-label={tr("规则调整建议","Suggested rule change")}
      data-expanded={prepare||undefined}>
      <div className="ph-summary">
        <span className="ph-trigger-reason">{offer.reason}
          {offer.type==="correction" && !prepare && tr(" 保存到「{name}」？"," Save to {name}?",{name:offer.title})}
        </span>
        <button type="button" className="ph-trigger-review" onClick={()=>{
          reacted.current=true;
          setReview(offer);
          void ask({orgId,ticket:offer.ticket,action:"tried"}).catch(()=>{});
        }}>{offer.tool ? offer.tool.existingId || offer.tool.options ? tr("试用工具","Try tool") : tr("查看工具草稿","Review tool draft")
          : tr("查看调整","Review changes")}</button>
        <button type="button" className="ph-dismiss" title={closeLabel} aria-label={closeLabel}
          onClick={()=>dismiss(offer,"later")}>×</button>
      </div>
      {prepare && <div className="ph-reason">
        {tr("「{name}」调整草稿","Draft for {name}",{name:offer.title})}
        {patch?.batchWindowSec && <div>{tr("从第一条开始等待约 {n} 分钟，只有一条也会等待。","Wait about {n} minutes from the first item, even for a single item.",{n:patch.batchWindowSec/60})}</div>}
        {patch?.toolGateMode && <div>{tr("继续运行工具，未命中时不调用伙伴。","Keep running the tool. Skip analysis when there is no match.")}</div>}
        {patch?.targetAgentId && <div>{tr("仅改变新任务的执行伙伴。","Only change the partner for new tasks.")}</div>}
        {offer.tool && <div>{offer.tool.description}</div>}
        {patch?.promptTemplate && <div>{patch.promptTemplate.split("\n").at(-1)}</div>}
        {patch?.dedupMode && <div>{offer.type==="continue"
          ?tr("仅续接仍在处理或等待的任务。","Only continue open tasks.")
          :tr("仍然检查，数据没有变化时不新建任务。","Keep checking, without a new task for unchanged data.")}</div>}
        {condition?.op==="neq" && <div>{tr("今后仅处理「{field}」不等于「{value}」的记录。","Only process future records where {field} is not {value}.",{field:condition.field,value:String(condition.value)})}</div>}
        {exclude && <div>{tr("今后排除文件名包含「{text}」的文件。","Exclude future file names containing “{text}”.",{text:exclude})}</div>}
        {patch?.extensions && <div>{tr("保留监听类型 {types}","Keep watching {types}",{types:patch.extensions.join(", ")})}</div>}
      </div>}
      {failed && <span role="alert">{tr("暂未保存偏好，请重试。","Could not save preference. Please retry.")}</span>}
    </section>}
    {review && <TriggerRevision target={{orgId,kind,id}} plan={review.plan} insight={review}
      onTask={key=>{setReview(null);(onTask ?? actions?.openTask)?.(key);}}
      onNever={()=>dismiss(review,"never")}
      onChanged={()=>{setSaved(true);setOffer(null);}}
      onClose={()=>{setReview(null);if(saved) onChanged?.();}}/>}
  </>;
}
