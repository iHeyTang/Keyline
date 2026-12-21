import { WorkHistoryIcon } from "./WorkHistoryIcon";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useState, useEffect, useRef, useLayoutEffect } from "react";
import type { AgentProfile, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type { RecommendationListing } from "../../packages/agent/recommendation-catalog.ts";
import { recommendCapabilities } from "../shared/capability-recommendations";
import { useI18n } from "../shared/i18n";
import type { MaterialItem } from "../shared/tool-materials";
import type { InlineToolSidebarRequest } from "./AgentSnippetCard";
import { capabilityQuestion } from "../shared/suggestion-intent";
import { autoHistoryRequested } from "../shared/work-history-selection";
import { WorkHistoryPanel } from "./WorkHistoryPanel";
import { applyWork, type WorkReference } from "../shared/work-handoff";
import { ToolMaterialPicker, type PickerSelection } from "./ToolMaterialPicker";

type Match = ReturnType<typeof recommendCapabilities>[number];
type Options = {
  historyMode?: "search" | "versions";
  onReference?: WorkReference;
  onHistoryClose?: () => void;
  disableHistory?: boolean;
  paused?: boolean;
  question: string;
  tools: readonly ToolRegistryRecord[];
  items: readonly MaterialItem[];
  agents?: readonly AgentProfile[];
  projectAgentId?: string;
  currentAgentId?: string;
  appId?: string;
  appName?: string;
  url?: string;
  returnOrgId?: string;
  returnScope?: string;
  contextId?: string;
  origin?: "launcher" | "context";
  projectId?: string;
  onAgent?: (agent: AgentProfile) => void;
  onTool?: (request: InlineToolSidebarRequest) => void;
  onResize?: (height: number) => void;
  onClose?: () => void;
  onReview?: (reviewing: boolean) => void;
  onVisible?: (shown: boolean) => void;
  onMore?: () => void;
};

// A short-lived, per-window catalogue. Neither a draft nor its attachments
// are sent to the directory. Network access never blocks installed tools.
let publicCache: { orgId: string; expires: number; result: Promise<RecommendationListing[]> } | undefined;
function getDirectory(orgId: string, includePublic: boolean) {
  if (includePublic && publicCache?.orgId === orgId && Date.now() < publicCache.expires) return publicCache.result;
  const result = invoke<RecommendationListing[]>("agent_workspace_rpc", {
    method: "recommendation_catalog", args: { orgId, includePublic },
  }).then(r => Array.isArray(r) ? r : []).catch(() => []);
  if (includePublic) publicCache = { orgId, expires: Date.now() + 90_000, result };
  return result;
}

// Keep one suggestion slot. A late history hit must never interrupt an open tool picker.
export function CapabilitySuggestion(props: Options) {
  const { returnOrgId:orgId, returnScope, historyMode, question, items, projectId, tools,
    onVisible, onResize, onReview } = props;
  const [historyShown,setHistoryShown] = useState(false);
  const [historyReview,setHistoryReview] = useState(false);
  const [capabilityShown,setCapabilityShown] = useState(false);
  const [capabilityReview,setCapabilityReview] = useState(false);
  const [historyHeight,setHistoryHeight] = useState(0);
  const [capabilityHeight,setCapabilityHeight] = useState(0);
  const [dismissed,setDismissed] = useState(false);
  const running = useRef<AbortController | null>(null);
  const currentTaskId = returnScope?.startsWith("task:") ? returnScope.slice(5) : undefined;
  const checkingTaskFiles = !props.origin && items.some(item => !item.artifactId);
  // Parent keys scope dismissal to this draft and its attachments. Keep it through IME composition.
  const automatic = !dismissed && !props.paused && !historyMode;
  const autoHistory = automatic && !props.disableHistory && (!currentTaskId || checkingTaskFiles)
    && autoHistoryRequested(question, items.length);
  const [miss, setMiss] = useState<string>();
  const [timedOut, setTimedOut] = useState(false);
  const query = question.trim();
  useLayoutEffect(() => {
    setMiss(undefined);
    setTimedOut(false);
  }, [orgId, projectId, query, automatic]);
  const showHistory = !!orgId && !capabilityReview && (historyMode || (autoHistory && !timedOut));
  const waiting = !!showHistory && !historyMode && !historyShown && miss !== query;
  const showCapability = automatic && !historyShown && !waiting;
  // Bound the wait for automatic history. Ignore late replies once a tool is offered.
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setTimedOut(true), 1000);
    return () => window.clearTimeout(timer);
  }, [waiting, query]);
  useLayoutEffect(() => () => { running.current?.abort(); }, [orgId,returnScope,question,historyMode,projectId]);
  useLayoutEffect(() => { onVisible?.(waiting || historyShown || capabilityShown); }, [waiting,historyShown,capabilityShown,onVisible]);
  useLayoutEffect(() => { onReview?.(historyReview || capabilityReview); }, [historyReview,capabilityReview,onReview]);
  useLayoutEffect(() => { onResize?.(historyShown ? historyHeight : capabilityHeight); },
    [onResize,historyShown,historyHeight,capabilityHeight]);
  useLayoutEffect(() => () => { onVisible?.(false); onReview?.(false); onResize?.(0); },[onVisible,onReview,onResize]);
  const close=()=>{
    running.current?.abort();
    setDismissed(true);
    props.onHistoryClose?.();
    props.onClose?.();
  };
  return <>
    {showHistory && <WorkHistoryPanel orgId={orgId} items={items} question={question} tools={tools}
      projectId={projectId} currentTaskId={currentTaskId} manual={!!historyMode}
      referenceToNewTask={props.origin === "context"}
      initialTaskId={historyMode==="versions" ? currentTaskId : undefined}
      onAutoMiss={setMiss} onReview={setHistoryReview} onVisible={setHistoryShown} onResize={setHistoryHeight}
      onClose={close} onApply={async choice=>{
        running.current?.abort();
        const controller = new AbortController();
        running.current=controller;
        await applyWork(choice,orgId,props.origin === "launcher" ? undefined : returnScope,
          question,tools,controller.signal,props.onReference);
        if (!controller.signal.aborted) close();
      }}/>}
    {showCapability && <CapabilityOnly {...props} onDismiss={close} onResize={setCapabilityHeight}
      onReview={setCapabilityReview} onVisible={setCapabilityShown}/>}
  </>;
}

function CapabilityOnly(props: Options & { onDismiss: () => void }) {
  const { question, tools, items, agents, projectAgentId, currentAgentId, appName, appId, url, returnOrgId,
    returnScope, onAgent, onTool, onResize, onClose, onVisible, onReview, onMore } = props;
  const { tr } = useI18n();
  const [directory, setDirectory] = useState<{ org: string; entries: RecommendationListing[] }>();
  const [selected, setSelected] = useState<{ target: Match; question: string }>();
  const review = selected?.question === question ? selected.target : undefined;
  const recent = useRef<{ id: string; selection: PickerSelection } | null>(null);
  const node = useRef<HTMLDivElement>(null);
  const query = question.trim();
  const input = { question: query, tools, materials: items, agents: onAgent ? agents : undefined,
    projectAgentId, currentAgentId, appName, appId, url };
  const best = recommendCapabilities(input)[0];
  const lookup = Boolean(!best && query.length >= 2 && returnOrgId && capabilityQuestion(query.normalize("NFKC")) !== undefined);
  const hasLocal = directory?.org === returnOrgId && directory?.entries.some(t => t.localKitId);
  const catalogMatch = directory && directory.org === returnOrgId && !best
    ? recommendCapabilities({ ...input, catalog: directory.entries })[0] : undefined;
  const match = best ?? catalogMatch;
  useEffect(() => {
    if (!lookup || !returnOrgId || !isTauri() || catalogMatch) return;
    let active = true;
    const load = async () => {
      const local = hasLocal && directory ? directory.entries : await getDirectory(returnOrgId, false);
      if (!active) return;
      if (!hasLocal && local.length) setDirectory({ org: returnOrgId, entries: local });
      if (recommendCapabilities({ ...input, catalog: local }).length) return;
      const all = await getDirectory(returnOrgId, true);
      if (active && all.length) setDirectory({ org: returnOrgId, entries: all });
    };
    const timer = window.setTimeout(() => void load(), 360);
    return () => { active = false; window.clearTimeout(timer); };
  }, [returnOrgId, lookup, query, catalogMatch?.id]);
  const visible = Boolean(review || match);
  useLayoutEffect(() => {
    onVisible?.(visible);
    const el = node.current;
    if (!el || !onResize) return;
    const observer = new ResizeObserver(() => onResize(el.offsetHeight));
    observer.observe(el);
    return () => { observer.disconnect(); onResize(0); };
  }, [visible, onResize, onVisible]);
  useLayoutEffect(() => {
    if (selected && !review) setSelected(undefined);
    onReview?.(Boolean(review));
    return () => onReview?.(false);
  }, [onReview, selected, review]);
  useLayoutEffect(() => () => onVisible?.(false), [onVisible]);
  if (!visible) return null;
  const close = () => { setSelected(undefined); onClose?.(); };
  const target = review ?? match!;
  const installing = target.kind === "install";
  const partner = target.kind === "agent";
  const title = target.title;
  const label = installing
    ? tr("安装并继续", "Install & continue")
    : partner ? tr("选择伙伴", "Select partner") : tr("使用工具", "Use tool");
  return <div className="capability-suggestion" ref={node}>
    {review ? (
      <ToolMaterialPicker
        initialSelection={recent.current?.id === target.id ? recent.current.selection : undefined}
        remember={selection => { recent.current = { id: target.id, selection }; }}
        items={items} question={question} shareQuestion contextId={props.contextId} origin={props.origin} projectId={props.projectId}
        tools={review.kind === "tool" ? tools.filter(t => t.enabled && t.id === review.tool.id && t.version === review.tool.version) : []}
        toolId={review.kind === "tool" ? review.tool.id : undefined}
        listing={review.kind === "install" ? review.item : undefined}
        onTool={onTool} returnOrgId={returnOrgId} returnScope={returnScope}
        onCancel={close} onDone={() => {
          publicCache = undefined;
          // A sidebar handoff consumed the suggestion. An install preview
          // can still be cancelled, so keep its selection available.
          if (onTool && !installing) props.onDismiss();
          else close();
        }}
      />
    ) : <div className="capability-row" role="group" aria-label={tr("处理建议", "Suggestion")}
      onKeyDown={e => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}>
      <WorkHistoryIcon kind={partner ? "partner" : "tool"} />
      <span className="capability-copy" title={target.reason}>
        <strong>{title}</strong>
        <span>{installing ? tr("官方提供 · 安装前可查看权限", "Official · Review access first")
          : !partner && items.length > 1 ? tr("可一起处理 {n} 份材料", "Can open all {n} items", {n: items.length})
          : target.reason}</span>
      </span>
      {onMore && <button type="button" onClick={onMore}>{tr("其他工具", "Other tools")}</button>}
      <button type="button" data-use onClick={() => {
        if (target.kind === "agent") onAgent?.(target.agent);
        else setSelected({ target, question });
      }}>{label}</button>
      <button type="button" aria-label={tr("忽略建议", "Dismiss suggestion")}
        onClick={props.onDismiss}><WorkHistoryIcon kind="dismiss" /></button>
    </div>}
  </div>;
}
