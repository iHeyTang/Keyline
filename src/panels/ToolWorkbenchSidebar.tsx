import {
  Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject,
} from "react";
import { matchAgentMentionQuery } from "../../packages/agent/agent-mention.ts";
import type { AgentProfile, MatterSummary, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import {
  getMatterCurrentStateLine, partitionTaskRailMatters, resolveMatterInteractionState,
  resolveMatterStatusIconKind, selectTaskRailMatters,
} from "../shared/matter-disposition";
import { MatterStatusGlyph } from "../shared/MatterStatusGlyph";
import type { ToolContextCapture, ToolViewContext } from "../shared/tool-view-context";
import {
  SidebarChevronRightGlyph, useConversationSidebar, type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { PartnerAvatar } from "./PartnerAvatar";
import { ToolConversationContext } from "./ToolConversationContext";
import { WorkHistoryIcon } from "./WorkHistoryIcon";
import "./tool-workbench-sidebar.css";

interface SidebarDetail {
  viewKey: string;
  content: ReactNode;
  onOpen: () => void;
  onClose: () => void;
  onReference: (context: ToolViewContext) => void;
}

export interface ToolWorkbenchTask extends SidebarDetail {
  matterId: string;
}

export interface ToolWorkbenchPartner extends SidebarDetail {
  agentId: string;
  channelId?: string | null;
}

export interface ToolWorkbenchActions {
  onSelectToolMatter?: (tool: ToolRegistryRecord, viewKey: string, matter: MatterSummary) => void;
  onSelectToolPartner?: (tool: ToolRegistryRecord, viewKey: string, partner: AgentProfile) => void;
  onCreateToolTask?: (tool: ToolRegistryRecord, viewKey: string, ownerAgentId?: string, context?: ToolViewContext) => void;
}

const glyphs = {
  expand: "M4 12 12 4M4.5 4H12v7.5",
  back: "m10 3-5 5 5 5",
  plus: "M3 8h10M8 3v10",
  quote: "M2 3h8M2 7v5M5 7h9M5 11h6",
};

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={glyphs[name]} />
    </svg>
  );
}

function ListSearch({ label, query, onChange, onEnter, children }: {
  label: string;
  query: string;
  onChange: (query: string) => void;
  onEnter?: () => void;
  children?: ReactNode;
}) {
  const { tr } = useI18n();
  const ime = useImeCompositionGuard();
  return (
    <div className="pp-task-rail-search-row">
      <label className="pp-chat-search">
        <WorkHistoryIcon kind="search" />
        <input type="text" value={query} aria-label={label} placeholder={label + "…"} onChange={e => onChange(e.target.value)}
          onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd} onBlur={ime.onBlur}
          onKeyDown={event => {
            if (ime.shouldIgnoreKeyDown(event)) return;
            if (event.key === "Escape") onChange("");
            if (event.key === "Enter" && onEnter) {
              event.preventDefault();
              onEnter();
            }
          }} />
        {query && (
          <button type="button" className="pp-chat-search-clear" onClick={() => onChange("")}
            aria-label={tr("清空搜索", "Clear search")}><WorkHistoryIcon kind="dismiss" /></button>
        )}
      </label>
      {children}
    </div>
  );
}

export function ToolTaskChooser({
  matters, agents, recentId, onSelect, onCreate,
}: {
  matters: readonly MatterSummary[];
  agents: readonly AgentProfile[];
  recentId?: string | null;
  onSelect: (matter: MatterSummary) => void;
  onCreate: () => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const owners = useMemo(() => new Map(agents.map(a => [a.id, a.name])), [agents]);
  const { openOrdered, closed } = useMemo(() => {
    const term = query.trim().toLowerCase();
    const visible = selectTaskRailMatters(matters).filter(m => !term || [
      m.task.title, m.bossSummary, m.task.text, owners.get(m.ownerAgentId),
    ].some(value => value?.toLowerCase().includes(term)));
    const groups = partitionTaskRailMatters(visible);
    groups.openOrdered.sort((a, b) => b.task.updatedAt - a.task.updatedAt);
    return groups;
  }, [matters, query, owners]);

  return (
    <div className="tools-side tools-side-list">
      <ListSearch label={tr("搜索任务", "Search tasks")} query={query} onChange={setQuery}
        onEnter={openOrdered.length + closed.length === 1 ? () => onSelect(openOrdered[0] ?? closed[0]) : undefined}>
        <button type="button" className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
          aria-label={tr("新建任务", "New task")} title={tr("新建任务", "New task")} onClick={onCreate}>
          <Glyph name="plus" />
        </button>
      </ListSearch>
      {[
        { label: tr("最近任务", "Recent tasks"), items: openOrdered },
        { label: tr("已完成", "Completed"), items: closed },
      ].map(({ label, items }) => items.length > 0 && (
        <Fragment key={label}>
          <div className="tools-side-caption">{label}</div>
          {items.map(m => {
            const detail = [owners.get(m.ownerAgentId), getMatterCurrentStateLine(m)].filter(Boolean).join(" · ");
            return (
              <button type="button" className="tools-side-item" key={m.task.id} onClick={() => onSelect(m)}>
                <MatterStatusGlyph kind={resolveMatterStatusIconKind(m)} />
                <span className="tools-side-copy">
                  <b title={m.task.title}>{m.task.title}</b><small title={detail}>{detail}</small>
                </span>
                {m.task.id === recentId ? <em>{tr("刚才", "Recent")}</em> : <SidebarChevronRightGlyph />}
              </button>
            );
          })}
        </Fragment>
      ))}
      {!openOrdered.length && !closed.length && (
        <div className="tools-side-caption">
          {query.trim() ? tr("未找到匹配的任务", "No matching tasks") : tr("暂无任务", "No tasks yet")}
        </div>
      )}
    </div>
  );
}

export function ToolPartnerChooser({ agents, onChoose }: {
  agents: readonly AgentProfile[];
  onChoose: (agent: AgentProfile) => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const visible = agents.filter(agent => !agent.archived && (!term || matchAgentMentionQuery(agent, term) < Infinity));
  return (
    <div className="tools-side tools-side-list">
      <ListSearch label={tr("搜索伙伴", "Search partners")} query={query} onChange={setQuery}
        onEnter={visible.length === 1 ? () => onChoose(visible[0]) : undefined} />
      {visible.map(agent => (
        <button type="button" className="tools-side-item tools-side-partner" key={agent.id}
          onClick={() => onChoose(agent)}>
          <PartnerAvatar agent={agent} size="sm" />
          <span className="tools-side-copy">
            <b>{agent.name}</b>
            <small>{agent.description || agent.roleTitle || tr("自定义伙伴", "Custom partner")}</small>
          </span>
          <SidebarChevronRightGlyph />
        </button>
      ))}
      {visible.length === 0 && (
        <div className="tools-side-caption">
          {term ? tr("未找到匹配的伙伴", "No matching partners") : tr("暂无伙伴", "No partners yet")}
        </div>
      )}
    </div>
  );
}

interface ToolSideState {
  open?: boolean;
  tab?: "tasks" | "partners";
}

// Only the selected tab and drawer visibility belong to the tool. Task and
// direct-chat drafts live in their normal workspace composers.
export function useToolWorkbenchSession(orgId?: string | null) {
  const [states, setStates] = useState<Record<string, ToolSideState>>({});
  const previousOrg = useRef(orgId);
  useLayoutEffect(() => {
    if (previousOrg.current === orgId) return;
    previousOrg.current = orgId;
    setStates({});
  }, [orgId]);
  const getSide = useCallback((toolId: string): ToolSideState | undefined =>
    states[JSON.stringify([orgId, toolId])], [orgId, states]);
  const patchSide = useCallback((toolId: string, patch: ToolSideState) => {
    const key = JSON.stringify([orgId, toolId]);
    setStates(all => ({ ...all, [key]: { ...all[key], ...patch } }));
  }, [orgId]);
  const showTask = useCallback((toolId: string) => patchSide(toolId, { open: true, tab: "tasks" }), [patchSide]);
  return { getSide, patchSide, showTask };
}

export type ToolWorkbenchSession = ReturnType<typeof useToolWorkbenchSession>;
export const TOOL_SIDEBAR_MIN = 285;

export function useToolWorkbench({
  tool, viewKey, orgId, agents, matters, recentMatterId, task, partner, captureContext, defaultOpen,
  onSelectToolMatter, onSelectToolPartner, onCreateToolTask, session,
}: ToolWorkbenchActions & {
  session?: ToolWorkbenchSession;
  tool: ToolRegistryRecord | null;
  viewKey: string;
  orgId?: string;
  agents: readonly AgentProfile[];
  matters: readonly MatterSummary[];
  recentMatterId?: string | null;
  task?: ToolWorkbenchTask;
  partner?: ToolWorkbenchPartner;
  captureContext: RefObject<ToolContextCapture | null>;
  defaultOpen: boolean;
}) {
  const { tr } = useI18n();
  const notice = useNotice();
  const localSession = useToolWorkbenchSession(orgId);
  const { getSide, patchSide } = session ?? localSession;
  const toolId = tool?.id;
  const state = toolId ? getSide(toolId) : undefined;
  const sidebar = useConversationSidebar({
    widthStorageKey: "keyline.paperclip.toolWorkbenchWidth",
    minWidth: TOOL_SIDEBAR_MIN,
    defaultWidth: 368,
    defaultExtensionId: "tasks",
    open: Boolean(tool && (state?.open ?? defaultOpen)),
    onOpenChange: useCallback((open: boolean) => {
      if (toolId) patchSide(toolId, { open });
    }, [toolId, patchSide]),
    activeExtensionId: state?.tab ?? "tasks",
    onActiveExtensionChange: useCallback((tab: string) => {
      if (toolId && (tab === "tasks" || tab === "partners")) patchSide(toolId, { tab });
    }, [toolId, patchSide]),
  });
  useLayoutEffect(() => sidebar.setFullscreen(false), [viewKey, sidebar.setFullscreen]);

  const roster = useMemo(() => agents.filter(a => !orgId || !a.orgId || a.orgId === orgId), [orgId, agents]);
  const workspaceTasks = useMemo(() => matters.filter(m => !orgId || !m.task.orgId || m.task.orgId === orgId), [orgId, matters]);
  const current = task?.viewKey === viewKey ? workspaceTasks.find(m => m.task.id === task.matterId) : undefined;
  const agent = partner?.viewKey === viewKey ? roster.find(a => !a.archived && a.id === partner.agentId) : undefined;
  const closed = current && resolveMatterInteractionState(current) === "closed";
  const inPartners = sidebar.activeExtensionId === "partners";
  const channelId = inPartners && agent ? partner?.channelId : undefined;
  const matterId = !inPartners ? current?.task.id : undefined;
  const returnScope = channelId ? "channel:" + channelId : matterId ? "task:" + matterId : undefined;

  // The other tab may also have an open detail. An asynchronous capture must
  // only go to the destination visible when the user clicked.
  const [capturing, setCapturing] = useState(false);
  const captureTarget = useRef<object | null>(null);
  useLayoutEffect(() => {
    captureTarget.current = {};
    return () => { captureTarget.current = null; };
  }, [viewKey, inPartners, returnScope, closed, agent?.id]);

  const quoteLabel = inPartners
    ? agent ? tr("引用到伙伴对话", "Reference in partner chat") : undefined
    : current && !closed ? tr("引用到任务", "Reference in task") : tr("引用并新建任务", "New task with reference");
  const quoteDisabled = capturing || (inPartners && !channelId);
  const quoteView = async () => {
    if (!tool || quoteDisabled) return;
    const target = captureTarget.current;
    setCapturing(true);
    const result = await captureContext.current?.().catch(() => undefined);
    setCapturing(false);
    if (!target || captureTarget.current !== target) return;
    if (!result?.selection && !result?.visibleText) {
      notice(tr("当前视图没有可引用的内容。", "There is no content to reference in this view."));
      return;
    }
    if (!inPartners && (!current || closed)) {
      onCreateToolTask?.(tool, viewKey, undefined, result);
      return;
    }
    sidebar.setOpen(true);
    sidebar.setFullscreen(false);
    if (inPartners) partner?.onReference(result);
    else task?.onReference(result);
  };

  const createTask = (ownerId?: string) => {
    if (tool) onCreateToolTask?.(tool, viewKey, ownerId);
  };
  const newTask = tr("新建任务", "New task");
  const backToTasks = tr("返回任务列表", "Back to task list");
  const backToPartners = tr("返回伙伴列表", "Back to partner list");
  const openPartner = tr("在伙伴页打开", "Open in Partners");
  const extensions: ConversationSidebarExtension[] = [
    {
      id: "tasks", label: tr("任务", "Tasks"),
      onReselect: current ? task?.onClose : undefined,
      renderContent: ({ open }) => open && (task && current ? (
        <div className="tools-side">
          <div className="tools-side-top">
            <button type="button" className="tools-side-topic" aria-label={backToTasks} title={backToTasks} onClick={task.onClose}>
              <Glyph name="back" /><span>{current.task.title}</span>
            </button>
            <button type="button" className="tools-side-action" onMouseDown={e => e.preventDefault()} onClick={task.onOpen}
              title={tr("在任务工作台打开，保留当前工具", "Open task workbench with this tool alongside")}>
              <Glyph name="expand" />{tr("在任务工作台打开", "Open task workbench")}
            </button>
          </div>
          <ToolConversationContext.Provider value={(
            <div className="tools-side-prefill">
              {closed ? <span>{tr("已完成", "Completed")}</span> : (
                <button type="button" className="tools-side-action" disabled={quoteDisabled}
                  onMouseDown={e => e.preventDefault()} onClick={quoteView}>
                  <Glyph name="quote" />{tr("引用当前视图", "Reference this view")}
                </button>
              )}
              <button type="button" className="tools-side-action" onClick={() => createTask()}>
                <Glyph name="plus" />{newTask}
              </button>
            </div>
          )}>
            {task.content}
          </ToolConversationContext.Provider>
        </div>
      ) : (
        <ToolTaskChooser matters={workspaceTasks} agents={roster} recentId={recentMatterId}
          onSelect={matter => { if (tool) onSelectToolMatter?.(tool, viewKey, matter); }} onCreate={() => createTask()} />
      )),
    },
    {
      id: "partners", label: tr("伙伴", "Partners"),
      onReselect: agent ? partner?.onClose : undefined,
      renderContent: ({ open }) => open && (partner && agent ? (
        <div className="tools-side tools-side-chat">
          <div className="tools-side-top">
            <button type="button" className="tools-side-topic" aria-label={backToPartners} title={backToPartners} onClick={partner.onClose}>
              <Glyph name="back" /><PartnerAvatar agent={agent} size="xs" /><span>{agent.name}</span>
            </button>
            <button type="button" className="tools-side-action" onClick={() => createTask(agent.id)}>
              <Glyph name="plus" />{newTask}
            </button>
            <button type="button" className="tools-side-action tools-side-open" disabled={!partner.channelId}
              onClick={partner.onOpen} aria-label={openPartner} title={openPartner}>
              <Glyph name="expand" /><span>{openPartner}</span>
            </button>
          </div>
          {partner.content}
        </div>
      ) : (
        <ToolPartnerChooser agents={roster} onChoose={agent => { if (tool) onSelectToolPartner?.(tool, viewKey, agent); }} />
      )),
    },
  ];
  return { sidebar, extensions, quoteDisabled, quoteLabel, quoteView, returnScope };
}
