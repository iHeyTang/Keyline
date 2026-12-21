import { useRef, useState } from "react";
import type { AgentProfile, BackgroundTask } from "../../packages/agent/protocol.ts";
import { Modal } from "../../packages/ui/index.js";
import { RevisionSelect } from "./RevisionSelect";
import { useI18n } from "../shared/i18n";
import { triggerRequest } from "./TriggerRevision";

type Props = {
  task: BackgroundTask;
  agents: AgentProfile[];
  owner: AgentProfile;
  previousRecipient?: string;
  onRefresh: (id:string)=>void;
};

// A one-off delivery action next to Shelve / Mark complete. A normal @mention
// continues to invite a collaborator without showing an extra decision.
export function TriggerHandoff({task,agents,owner,previousRecipient,onRefresh}:Props) {
  const {tr}=useI18n();
  const peers=agents.filter(a=>a.orgId===task.orgId && !a.archived && a.id!==owner.id && a.id!==previousRecipient);
  const [open,setOpen]=useState(false);
  const [selected,setSelected]=useState("");
  const [temporary,setTemporary]=useState(false);
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState("");
  const lock=useRef(false);
  if (!peers.length || owner.archived) return null;
  const target=peers.find(a=>a.id===selected);
  const close=()=>{ if (!lock.current) setOpen(false); };
  async function send() {
    if (lock.current || !target) return;
    lock.current=true;
    setBusy(true);
    setIssue("");
    try {
      await triggerRequest({action:"handoff",orgId:task.orgId,taskId:task.id,runId:task.runId,
        lastDeliveredAt:task.lastDeliveredAt,targetAgentId:target.id,confirmed:true,temporary});
      setOpen(false);
      onRefresh(task.id);
    } catch(error) {
      setIssue(error instanceof Error ? error.message : String(error));
    } finally {
      lock.current=false;
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="pp-composer-lifecycle-btn" aria-haspopup="dialog"
      data-open={open||undefined} aria-expanded={open}
      onClick={()=>{setSelected(peers.length===1?peers[0].id:"");setTemporary(false);setIssue("");setOpen(true);}}>
      {tr("交给其他伙伴","Hand off")}
    </button>
    {open && <Modal open className="pp-org-modal sr-modal tr-modal tr-handoff"
      title={tr("交给其他伙伴","Hand off to a partner")} description={task.title} onCancel={close}>
      <div className="pd-draft sr-panel" onKeyDown={e=>{if(e.key!=="Tab" && e.key!=="Escape")e.stopPropagation();}}>
        <fieldset disabled={busy} aria-busy={busy}>
          <label className="pd-field">{tr("接手伙伴","Partner")}
            <RevisionSelect value={target?.id ?? ""} onChange={e=>{setSelected(e.target.value);setIssue("");}}>
              <option value="" disabled>{tr("选择伙伴","Choose a partner")}</option>
              {peers.map(a=><option key={a.id} value={a.id}>{a.name}
                {peers.some(b=>b.id!==a.id && b.name===a.name) ? " · @"+a.slug : ""}</option>)}
            </RevisionSelect>
          </label>
          <div>{tr("接手伙伴可只读查看原始材料、附件和近期进展，按原要求交付本次结果。后续任务仍按原规则处理。",
            "The partner will use this task’s original materials, attachments and recent context in read-only mode to deliver the result. The automation stays unchanged.")}</div>
          <div className="pd-note">{tr("只需协助检查时，在对话中 @ 伙伴即可。","For a check or a second opinion, just @mention a partner in the conversation.")}</div>
          <label className="pd-check"><input type="checkbox" checked={temporary} onChange={e=>setTemporary(e.target.checked)}/>
            {tr("这次是例外，不用于推荐默认伙伴","One-off exception. Exclude from partner suggestions.")}</label>
          {issue && <div role="alert" className="pd-error">{issue}</div>}
          <div className="pd-line pd-actions">
            <button type="button" className="pd-quiet" onClick={close}>{tr("取消","Cancel")}</button>
            <button type="button" className="pd-primary" disabled={!target} onClick={()=>void send()}>
              {tr("确认交接","Confirm handoff")}
            </button>
          </div>
        </fieldset>
      </div>
    </Modal>}
  </>;
}
