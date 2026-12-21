import { CapsuleSelect } from "../../packages/ui/index.js";
import { WorkHistoryIcon } from "./WorkHistoryIcon";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type {
  WorkDetail, WorkMaterial, WorkSearchInput, WorkSnapshot, WorkTask,
} from "../../packages/agent/work-history-types.ts";
import { recommendCapabilities } from "../shared/capability-recommendations";
import { useI18n } from "../shared/i18n";
import { materialDisplayNames, materialLimitError, type MaterialItem } from "../shared/tool-materials";
import {
  autoHistoryRequested, eligibleWorkTasks, initialWorkSelection, replacedWorkIds, selectedWorkItems,
  type WorkRelation,
} from "../shared/work-history-selection";
import { WorkPreview, draftHashes, historyDocument, type WorkPreviewSources } from "./WorkHistoryPreview";
import "./work-history.css";

export type WorkChoice = {
  action: "continue" | "reference" | "new" | "tool";
  task: WorkDetail;
  items: MaterialItem[];
  text: string;
  previous?: WorkSnapshot;
  toolId?: string;
};

type Props = {
  orgId: string;
  projectId?: string;
  currentTaskId?: string;
  initialTaskId?: string;
  question: string;
  items: readonly MaterialItem[];
  tools: readonly ToolRegistryRecord[];
  manual?: boolean;
  pickOnly?: boolean;
  referenceToNewTask?: boolean;
  pickLimits?: {limit: number; extensions?: readonly string[]; bytes?:number};
  onClose: () => void;
  onVisible?: (visible: boolean) => void;
  onAutoMiss?: (query: string) => void;
  onReview?: (active: boolean) => void;
  onResize?: (height: number) => void;
  onApply: (choice: WorkChoice) => Promise<void>;
};

function describeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

const getDetail = (orgId: string, taskId: string) =>
  invoke<WorkDetail>("agent_workspace_rpc", { method: "work_history_get", args: {orgId, taskId} });

function displayDate(ms: number, locale: string) {
  return new Date(ms).toLocaleString(locale, {
    ...(new Date(ms).getFullYear() !== new Date().getFullYear() ? {year:"numeric"} : {}),
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

// Never show results or carry selections across workspace, task or attachment changes.
export function WorkHistoryPanel(props: Props) {
  const key = JSON.stringify([!!props.pickOnly, props.orgId, props.projectId, props.currentTaskId, props.initialTaskId, !!props.manual,
    props.items.map(i => [i.id, i.name, i.size, i.artifactId, i.contextId, i.nativeId, i.file?.lastModified])]);
  return <History key={key} {...props} manual={props.manual || props.pickOnly}/>;
}

function History(props: Props) {
  const {orgId, projectId, currentTaskId, initialTaskId, question, items, tools, manual} = props;
  const {tr, locale} = useI18n();
  const [open, setOpen] = useState(Boolean(initialTaskId || manual));
  const [taskId, setTaskId] = useState(initialTaskId);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<WorkTask[]>([]);
  const [ignored, setIgnored] = useState(new Set<string>());
  const [dismissed, setDismissed] = useState(false);
  const [detail, setDetail] = useState<WorkDetail>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [hashes, setHashes] = useState<Map<string,string>>();
  const enabled = Boolean(orgId && !dismissed && (open || autoHistoryRequested(question, items.length)));
  const candidates = results.filter(t => !ignored.has(t.id));
  const visible = enabled && (open || candidates.length > 0);
  const panel = useRef<HTMLDivElement>(null);
  const callbacks = useRef(props);
  const search = open && !taskId;
  const relatedOnly = search && !manual && !query.trim();
  const automaticQuery = !open || relatedOnly ? question.trim() : "";
  const top = (!open || relatedOnly) && enabled ? recommendCapabilities({tools, question, materials:items})[0] : undefined;
  const toolId = top?.kind === "tool" ? top.id : undefined;

  useLayoutEffect(() => { callbacks.current = props; });
  useLayoutEffect(() => {
    if (!visible || !panel.current) return;
    callbacks.current.onVisible?.(true);
    const el = panel.current;
    const resize = () => callbacks.current.onResize?.(el.offsetHeight);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => {
      observer.disconnect();
      callbacks.current.onVisible?.(false);
      callbacks.current.onResize?.(0);
    };
  }, [visible]);
  useLayoutEffect(() => {
    if (!visible || !open) return;
    callbacks.current.onReview?.(true);
    return () => callbacks.current.onReview?.(false);
  }, [visible, open]);
  useEffect(() => {
    if (!enabled || hashes) return;
    const ac = new AbortController();
    void draftHashes(items, ac.signal).then(h => { if (!ac.signal.aborted) setHashes(h); });
    return () => ac.abort();
  }, [enabled, hashes]);
  useEffect(() => {
    if (!enabled || !hashes) return;
    let active = true;
    setLoading(true);
    setError("");
    setDetail(undefined);
    setResults([]);
    async function load() {
      try {
        if (taskId) {
          const task = await getDetail(orgId, taskId);
          if (!active) return;
          if (task.id !== taskId || !eligibleWorkTasks([task], orgId, projectId).length) {
            throw new Error(tr("任务已不可用，请重新选择。", "Task no longer available. Choose another."));
          }
          setDetail(task);
        } else {
          const args: WorkSearchInput = {
            orgId, projectId, locale,
            ...(search && !relatedOnly ? {manual: true, query: query.trim()} : {
              question: automaticQuery, toolId, onlyTaskId: currentTaskId,
              materials: items.map(i => ({name: i.name, size: i.size ?? i.file?.size, hash: hashes!.get(i.id), keys: i.keys})),
            }),
          };
          const matches = await invoke<WorkTask[]>("agent_workspace_rpc", {method:"work_history_search", args});
          if (!active) return;
          const eligible = eligibleWorkTasks(matches, orgId, projectId, args.excludeTaskId);
          setResults(eligible);
          if (!open && !eligible.length) callbacks.current.onAutoMiss?.(automaticQuery);
        }
      } catch (e) {
        if (!active) return;
        if (open) setError(describeError(e));
        else callbacks.current.onAutoMiss?.(automaticQuery);
      } finally {
        if (active) setLoading(false);
      }
    }
    const timer = window.setTimeout(() => void load(), taskId || (search && !query) ? 0 : search ? 160 : 260);
    return () => { active = false; window.clearTimeout(timer); };
  }, [enabled, orgId, projectId, currentTaskId, taskId, query, locale, hashes, automaticQuery, toolId, revision, search]);
  useEffect(() => {
    if (search) panel.current?.querySelector("input")?.focus({preventScroll:true});
  }, [search]);

  if (!visible) return null;
  const close = () => { setDismissed(true); props.onClose(); };
  const list = () => { setOpen(true); setTaskId(undefined); setError(""); };
  const show = (id: string) => { setOpen(true); setTaskId(id); setDetail(undefined); setError(""); };
  const back = () => taskId && !initialTaskId ? list() : close();
  const best = candidates[0];
  const more = candidates.length > 1;
  return <div ref={panel} className="work-history-panel" role="group" aria-label={tr("历史工作", "Work history")}
    data-open={open || undefined} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); back(); }
    }}>
    {!open && best ? <div className="wh-row wh-suggestion">
      <WorkHistoryIcon kind="history" />
      <button type="button" className="wh-candidate" onClick={() => more ? list() : show(best.id)}
        title={[best.title, best.owner, best.project, best.reason, displayDate(best.updatedAt,locale)].filter(Boolean).join(" · ")}>
        <strong>{more ? tr("找到 {n} 个相关任务", "{n} related tasks", {n:candidates.length}) : best.title}</strong>
        <small>{more ? candidates.map(t => t.title).join(" · ") : [best.reason, best.owner, displayDate(best.updatedAt,locale)].filter(Boolean).join(" · ")}</small>
      </button>
      <button type="button" data-link onClick={() => more ? list() : show(best.id)}>
        {best.id === currentTaskId ? tr("核对材料", "Check files") :
          more ? tr("选择任务", "Choose") : best.status === "closed" || best.status === "cancelled"
          ? tr("查看上次结果", "View previous") : tr("接着做", "Continue")}
      </button>
      <button type="button" aria-label={tr("忽略历史建议", "Dismiss history")} onClick={close}><WorkHistoryIcon kind="dismiss" /></button>
    </div> : <>
      {search && <div className="wh-row wh-search">
        <WorkHistoryIcon kind="search" />
        <input type="search" value={query} placeholder={tr("搜索任务、材料或成果…","Search tasks, files or results…")}
          aria-label={tr("搜索历史工作","Search work history")} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!loading && candidates.length) show(candidates[0].id);
            }
          }}/>
        <button type="button" onClick={close}>{tr("取消","Cancel")}</button>
      </div>}
      {detail && taskId === detail.id && hashes ?
        <Review {...props} task={detail} hashes={hashes} onClose={close}
          back={initialTaskId ? undefined : list} refresh={() => setRevision(n => n+1)}
          unrelated={() => { setIgnored(prev => new Set(prev).add(detail.id)); list(); }}/>
        : error ? <div className="wh-row">
          <span role="alert">{error}</span>
          <button type="button" onClick={() => setRevision(n => n+1)}>{tr("重试","Retry")}</button>
          {!search && <button type="button" onClick={back}>{tr("返回","Back")}</button>}
        </div>
        : loading || !search ? <div className="wh-row">
          <small role="status">{tr("查找历史工作…","Finding past work…")}</small>
          {!search && <button type="button" onClick={close}>{tr("取消","Cancel")}</button>}
        </div>
        : <div className="wh-scroll" role="group" aria-label={tr("历史任务","Past tasks")}>
          {candidates.length ? candidates.map(task => <button key={task.id} type="button" className="wh-candidate" onClick={() => show(task.id)}>
            <strong>{task.title}</strong>
            <small>{[task.reason, task.owner, task.project, displayDate(task.updatedAt, locale)].filter(Boolean).join(" · ")}</small>
          </button>) : <small role="status">{tr("没有找到相关任务，可更换关键词。", "No tasks found. Try a different search.")}</small>}
        </div>}
    </>}
  </div>;
}

interface ReviewProps extends Props {
  task: WorkDetail;
  hashes: ReadonlyMap<string,string>;
  back?: () => void;
  unrelated: () => void;
  refresh: () => void;
}

function Review(props: ReviewProps) {
  const {task} = props;
  const {tr, locale} = useI18n();
  const [snapshotId,setSnapshotId] = useState("");
  const snapshot = task.snapshots.find(s => s.id === snapshotId) ?? task.snapshots[0];
  const [preview, setPreview] = useState<WorkPreviewSources>();
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!preview) heading.current?.focus({preventScroll:true});
  }, [preview]);
  const versionLabel = (index: number) => index === 0 ? tr("最近一次","Latest") :
    tr("第 {n} 次","Run {n}", {n:task.snapshots.length-index});
  return <div className="wh-review" onKeyDown={e => {
    if (preview || busy) {
      e.stopPropagation();
      if (e.key === "Escape" && preview) {e.preventDefault(); setPreview(undefined);}
    }
  }}>
    {preview && <WorkPreview task={task} sources={preview} onBack={() => setPreview(undefined)}/>}
    <div className="wh-review" hidden={!!preview}>
      <div className="wh-row wh-heading">
        <button type="button" ref={heading} disabled={busy} onClick={props.back ?? props.onClose}
          aria-label={props.back ? tr("返回历史任务列表","Back to past tasks") : tr("返回任务","Back to task")}><WorkHistoryIcon kind="back" /></button>
        <strong title={task.title}>{task.title}</strong>
        {task.snapshots.length > 1 && <CapsuleSelect variant="compact" selectedLabel={versionLabel(snapshot ? task.snapshots.indexOf(snapshot) : 0)}
          aria-label={tr("历史版本","Previous versions")} value={snapshot?.id}
          title={snapshot && displayDate(snapshot.savedAt,locale)} disabled={busy} onChange={e => setSnapshotId(e.target.value)}>
          {task.snapshots.map((s,i) => <option value={s.id} key={s.id}>
            {versionLabel(i)}
          </option>)}
        </CapsuleSelect>}
        <button type="button" disabled={busy} onClick={props.onClose}>{tr("取消","Cancel")}</button>
      </div>
      <Selection key={snapshot?.id ?? task.id} {...props} snapshot={snapshot} busy={busy} setBusy={setBusy} preview={setPreview}/>
    </div>
  </div>;
}

function toggle<T>(values: Set<T>, key: T) {
  const next = new Set(values);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function Selection(props: ReviewProps & {
  snapshot?: WorkSnapshot;
  busy: boolean;
  setBusy: (b:boolean) => void;
  preview: (sources:WorkPreviewSources) => void;
}) {
  const {task, snapshot, question, items, tools, orgId, hashes, manual, busy, setBusy, preview, pickOnly} = props;
  const {tr, locale} = useI18n();
  const latest = !snapshot || snapshot === task.snapshots[0];
  const originals = latest ? task.materials : snapshot.materials;
  const documents = task.documents.filter(d => !task.snapshots.some(s => d.docKey === "history-" + s.id));
  const outputs = task.outputs.filter(a => !originals.some(o => o.id === a.id));
  const toolId = snapshot?.toolId ?? (latest ? task.toolId : undefined);
  const tool = tools.find(t => t.id === toolId && t.enabled && t.hasCustomView && t.materialInput && (!t.uiKind || t.uiKind === "a2ui"));
  const canCompare = Boolean(snapshot?.data && snapshot.toolId === tool?.id);
  const summary = !pickOnly && (snapshot?.summary || (latest ? task.summary : ""));
  const prior = snapshot && task.snapshots[task.snapshots.indexOf(snapshot) + 1];
  const comparisonLabel = (version: WorkSnapshot) => {
    if (snapshot && prior && displayDate(prior.savedAt,locale) === displayDate(snapshot.savedAt,locale)) {
      return tr("第 {n} 次","Run {n}",{n:task.snapshots.length-task.snapshots.indexOf(version)});
    }
    return displayDate(version.savedAt,locale);
  };
  const closed = task.status === "closed", cancelled = task.status === "cancelled";
  const [action, setAction] = useState<WorkChoice["action"]>(() => manual && !props.initialTaskId ? "reference"
    : tool && !cancelled ? "tool" : cancelled || !task.agentId || (closed && !items.length) ? "reference" : "continue");
  const applyTool = action === "tool";
  const [compare, setCompare] = useState(canCompare);
  const [useSummary, setUseSummary] = useState(false);
  const [docs, setDocs] = useState(new Set<string>());
  const [selection, setSelection] = useState(() => initialWorkSelection(items, hashes, originals, question,
    !manual || !!props.initialTaskId));
  const [error,setError] = useState("");
  const [stale,setStale] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const [remaining,setRemaining] = useState(false);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const check = () => setRemaining(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
    const observer = new ResizeObserver(check);
    observer.observe(el);
    check();
    el.addEventListener("scroll", check, {passive:true});
    return () => { observer.disconnect(); el.removeEventListener("scroll", check); };
  }, [selection, action]);
  const active = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const replaced = replacedWorkIds(items, selection);
  const available = originals.filter(m => !replaced.has(m.id));
  const selected = selectedWorkItems(items,[...originals, ...outputs],selection);
  const labels = materialDisplayNames(items);
  const oldLabels = materialDisplayNames(originals);
  const missing = originals.filter(m => m.missing && !replaced.has(m.id));
  const limits = props.pickLimits;
  const unsupported = (name:string) => !!limits?.extensions?.length &&
    !limits.extensions.some(ext => name.toLowerCase().endsWith("."+ext));
  const tooMany = !applyTool && selected.length > (limits?.limit ?? 6);
  const conflicting = selected.some((m,i) => m.previousId && selected.slice(0,i).some(o => o.previousId === m.previousId));
  const toolError = conflicting ? tr("多份文件更新同一原件，请只选一份作为新版。","Choose just one revision for each previous file.")
    : tooMany ? tr("最多选择 {n} 份材料。","Choose up to {n} files.",{n:limits?.limit ?? 6})
    : limits && selected.some(m => unsupported(m.name)) ? tr("包含不支持的格式。","Unsupported format.")
    : limits && selected.reduce((total,m) => total + (m.size ?? 0), 0) > (limits.bytes ?? 12 * 1024 * 1024)
      ? tr("材料过大，请减少勾选。","Too large. Choose fewer files.")
    : applyTool ? !tool?.materialInput ? tr("原工具不可用，请改用草稿。","Tool unavailable. Choose a draft.")
    : materialLimitError(tool.materialInput, selected) : "";
  const noReference = action === "reference" && !useSummary && !docs.size
    && !selected.some(item => item.id.startsWith("history:"));
  const noContent = !selected.length && !question.trim() && !(useSummary || docs.size || (action === "new" && task.question));
  const disabled = busy || !!toolError || noReference || noContent || stale;
  const relationText = {
    revision:tr("本次更新","Revision"), batch:tr("独立批次","New batch"),
    supplement:tr("补充材料","Supplement"), duplicate:tr("内容相同","Duplicate"), both:tr("同时使用","Use both"),
  };
  const statusText = {
    closed:tr("已完成","Completed"), active:tr("进行中","Active"), waiting:tr("等待中","Waiting"), cancelled:tr("已终止","Cancelled"),
  };
  const status = [statusText[task.status],task.owner || tr("未指定负责人","Unassigned"),task.project,displayDate(snapshot?.savedAt ?? task.updatedAt, locale)].filter(Boolean).join(" · ");
  const actionLabels = {
    tool: tool?.title ?? "",
    reference: props.referenceToNewTask ? tr("引用到新任务草稿","Quote in new task draft") : tr("引用到当前草稿","Quote in draft"),
    new: tr("按上次方式新建","Start a similar task"),
    continue: tr("继续原任务","Continue task"),
  };
  const buttonText = {
    continue:closed ? tr("带回原任务","Open draft") : tr("接着做","Continue"),
    reference:pickOnly ? tr("引用所选材料","Use files") : tr("引用","Reference"), new:tr("填写新任务","Draft task"), tool:tr("打开工具","Open tool"),
  };

  const submit = async (openSource = false) => {
    if (busy || (disabled && !openSource)) return;
    setBusy(true);
    setError("");
    try {
      const now = await getDetail(orgId,task.id);
      if (!active.current) return;
      if (now.id !== task.id || now.orgId !== orgId || now.projectId !== task.projectId ||
          now.updatedAt !== task.updatedAt || now.status !== task.status || now.snapshots[0]?.id !== task.snapshots[0]?.id ||
          now.agentId !== task.agentId) {
        setStale(true);
        return;
      }
      if (openSource) {
        await invoke("agent_workspace_open", {target: {taskId: task.id, returnOrgId: orgId, historySource: {taskId: task.id, updatedAt: task.updatedAt}}});
        if (active.current) props.onClose();
        return;
      }
      const current = latest ? now.materials : now.snapshots.find(s => s.id === snapshot?.id)?.materials ?? [];
      if (selected.some(item => item.id.startsWith("history:") &&
          ![...current,...now.outputs].some(m => m.id === item.artifactId && !m.missing))) {
        setStale(true);
        return;
      }
      const excerpts: string[] = [];
      if (!applyTool) {
        if (useSummary && summary) excerpts.push(tr("「{title}」上次结论","Previous result · {title}",{title:task.title}) + "\n" + summary);
        for (const id of docs) {
          const doc = await historyDocument(now,id);
          if (!active.current) return;
          excerpts.push(doc.title + " · v" + doc.currentRevision + "\n" + doc.content);
        }
      }
      await props.onApply({action, task:now, items:selected, text:excerpts.join("\n\n"),
        ...(applyTool ? {toolId:tool?.id, ...(compare && canCompare ? {previous:snapshot} : {})} : {}),
      });
    } catch (e) {
      if (active.current) setError(describeError(e));
    } finally {
      if (active.current) setBusy(false);
    }
  };

  const incoming = (item: MaterialItem, index:number) => {
    const relation = selection.relations[index];
    const previous = originals.find(o => o.id === relation.oldId);
    const checked = selection.incoming.has(item.id);
    const revise = (name: string) => tr("更新「{name}」","Revise “{name}”",{name});
    const update = (relation: WorkRelation) => {
      const relations = [...selection.relations]; relations[index] = relation;
      const reused = new Set(selection.reused);
      if (relation.kind === "both" && relation.oldId && !previous?.missing) reused.add(relation.oldId);
      setSelection({...selection, relations, reused});
      setError("");
    };
    return <div key={item.id}>
      <div className="wh-row wh-material">
        <input className="keyline-checkbox" type="checkbox" disabled={busy} checked={checked} aria-label={labels[index]}
          onChange={() => { setSelection({...selection,incoming:toggle(selection.incoming,item.id)}); setError(""); }}/>
        <button type="button" className="wh-name" title={item.name} disabled={busy}
          onClick={() => preview([{name:item.name,incoming:item}])}>{labels[index]}</button>
        {originals.length > 0 && <CapsuleSelect variant="compact" selectedLabel={relation.kind === "revision" && previous
          ? revise(oldLabels[originals.indexOf(previous)]) : relationText[relation.kind]}
          aria-label={tr("「{name}」与上次的关系","Relation to previous · {name}",{name:item.name})}
          disabled={busy || !checked} value={relation.kind === "revision" ? "revision:"+relation.oldId : relation.kind}
          onChange={e => {
            const value = e.target.value;
            if (value.startsWith("revision:")) update({kind:"revision",oldId:value.slice(9)});
            else if (value === "supplement") update({kind:"supplement"});
            else update({kind:value as WorkRelation["kind"], oldId:previous?.id ?? (originals.length === 1 ? originals[0].id : undefined),
              batch:relation.batch});
          }}>
          {relation.kind === "duplicate" && <option value="duplicate">{relationText.duplicate}</option>}
          {previous && <option value="both">{relationText.both}</option>}
          <option value="supplement">{relationText.supplement}</option>
          <option value="batch">{relationText.batch}</option>
          {originals.map((m,i) => <option value={"revision:"+m.id} key={m.id}>
            {revise(oldLabels[i])}
          </option>)}
        </CapsuleSelect>}
      </div>
      {previous && checked && <div className="wh-row wh-prior">
        <small title={previous.name}>{tr("上次 · {name}", "Previous · {name}", {name:previous.name})}</small>
        {!previous.missing && relation.kind !== "duplicate" && <button type="button" disabled={busy} data-link
          onClick={() => preview([{name:previous.name,history:previous},{name:item.name,incoming:item}])}>{tr("查看差异","Compare")}</button>}
      </div>}
    </div>;
  };
  const file = (m:WorkMaterial) => {
    const older = m.previousId && task.snapshots.flatMap(s => s.materials).find(o => o.id === m.previousId && !o.missing);
    return <div className="wh-row wh-material" key={m.id}>
      <input className="keyline-checkbox" type="checkbox" aria-label={m.name} checked={selection.reused.has(m.id)}
        disabled={busy || m.missing || unsupported(m.name)} onChange={() => {
          setSelection({...selection,reused:toggle(selection.reused,m.id)}); setError("");
        }}/>
      <button type="button" className="wh-name" title={m.name} disabled={busy || m.missing}
        onClick={() => preview([{name:m.name,history:m}])}>{m.name}</button>
      {older && !m.missing && <button type="button" data-link disabled={busy}
        onClick={() => preview([{name:older.name,history:older},{name:m.name,history:m}])}>{tr("查看差异","Compare")}</button>}
      {m.missing ? <small>{tr("原件不可用","Unavailable")}</small>
        : unsupported(m.name) ? <small>{tr("格式不支持","Unsupported")}</small>
        : m.batch ? <small>{m.batch}</small> : null}
    </div>;
  };
  return <>
    <div className="wh-scroll" ref={scroll}>
      <div className="wh-row">
        <small title={status}>{status}</small>
        {!props.initialTaskId && !pickOnly && <button type="button" data-link disabled={busy} onClick={() => void submit(true)}>{tr("查看原任务","View task")}</button>}
      </div>
      {summary && <div className="wh-row wh-material">
        {!applyTool && <input aria-label={tr("引用上次结论","Quote previous result")} className="keyline-checkbox" type="checkbox" disabled={busy}
          checked={useSummary} onChange={() => setUseSummary(!useSummary)}/>}
        <button type="button" disabled={busy} className="wh-name" title={summary}
          onClick={() => preview([{name:task.title,text:summary}])}>{tr("上次结论","Previous")} · {summary.split("\n").find(line => line.trim())}</button>
        {prior?.summary && <button type="button" data-link disabled={busy}
          onClick={() => preview([{name:comparisonLabel(prior),text:prior.summary},
            {name:comparisonLabel(snapshot!),text:summary}])}>{tr("比较结论","Compare")}</button>}
      </div>}
      {items.length > 0 && <section><strong>{tr("本次材料 · {n}","Current files · {n}",{n:items.length})}</strong>{items.map(incoming)}</section>}
      {available.length > 0 && <section><strong>{tr("上次材料 · {n}","Previous files · {n}",{n:available.length})}</strong>{available.map(file)}</section>}
      {!items.length && !available.length && !outputs.length && <small>{tr("这次没有保存原件。","No originals saved for this run.")}</small>}
      {missing.length > 0 && <small className="wh-note">{tr("部分原件失效，请补充所需文件或仅使用已选材料。","Some originals are missing. Replace them or use only selected files.")}</small>}
      {(outputs.length > 0 || (!applyTool && !pickOnly && documents.length > 0)) && <section>
        <strong>{tr("任务成果","Task outputs")}</strong>{outputs.map(file)}
        {!applyTool && !pickOnly && documents.map(d => <div className="wh-row wh-material" key={d.id}>
          <input className="keyline-checkbox" type="checkbox" aria-label={d.title} disabled={busy} checked={docs.has(d.id)} onChange={() => setDocs(toggle(docs,d.id))}/>
          <button type="button" className="wh-name" disabled={busy} onClick={() => preview([{name:d.title,docId:d.id}])}>{d.title}</button>
          <small>{tr("文档","Document")}</small>
        </div>)}
      </section>}
      {props.back && !manual && <button type="button" disabled={busy} onClick={props.unrelated}>{tr("与此任务无关","Unrelated task")}</button>}
    </div>
    {remaining && <button type="button" className="wh-more" onClick={() => {
      const el = scroll.current;
      if (el) el.scrollTop += Math.max(el.clientHeight - 40, 48);
    }}>{tr("更多内容 ↓","More ↓")}</button>}
    {stale ? <div className="wh-row">
      <small role="alert">{tr("原任务已变化，请刷新后重新选择。","The task changed. Refresh and check your selection.")}</small>
      <button type="button" data-link onClick={props.refresh}>{tr("刷新","Refresh")}</button>
    </div> : error || toolError ? <div role="alert">{error || toolError}</div>
      : applyTool && canCompare ? <label className="wh-row wh-compare">
        <input className="keyline-checkbox" type="checkbox" checked={compare} disabled={busy} onChange={() => setCompare(!compare)}/>
        {tr("将上次结果交给同一工具对比","Compare with the saved result in the same tool")}
      </label>
      : <small className="wh-note">{pickOnly ? tr("仅向工具提供勾选的文件。","Only checked files go to the tool.") : action === "continue" && closed
        ? tr("发送后会重新打开原任务。","Sending will reopen the task.")
        : noReference ? tr("勾选要引用的历史内容。","Select previous content to reference.")
        : applyTool ? tr("只使用勾选的材料，历史版本保留。","Only checked files will be used. History is kept.")
        : tr("勾选的内容将带入草稿，确认后发送。","Review the selected content in your draft before sending.")}</small>}
    <div className="wh-row wh-actions">
      {!pickOnly && <CapsuleSelect variant="compact" selectedLabel={actionLabels[action]} aria-label={tr("处理方式","Action")} value={action} disabled={busy}
        onChange={e => { setAction(e.target.value as WorkChoice["action"]); setError(""); }}>
        {tool && <option value="tool">{actionLabels.tool}</option>}
        <option value="reference">{actionLabels.reference}</option>
        <option value="new">{actionLabels.new}</option>
        {!cancelled && task.agentId && <option value="continue">{actionLabels.continue}</option>}
      </CapsuleSelect>}
      <small>{tr("已选 {n} 项","{n} selected",{n:selected.length + (applyTool ? 0 : docs.size + Number(useSummary))})}</small>
      <button type="button" data-primary disabled={disabled} onClick={() => void submit()}>
        {busy ? tr("读取中…","Loading…") : buttonText[action]}
      </button>
    </div>
  </>;
}
