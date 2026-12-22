import {
  Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject,
} from "react";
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
import { IsolatedAgentComposer, useIsolatedAgentDraft } from "./AgentComposer";
import { addAgentDraftInput, type AgentDraft } from "./agent-draft";
import {
  SidebarChevronRightGlyph, useConversationSidebar, type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { composerDraftCache } from "./draft-cache";
import { PartnerAvatar } from "./PartnerAvatar";
import { ToolConversationContext } from "./ToolConversationContext";
import type { ToolQuestionSubmission } from "./ToolsWorkspaceView";
import { WorkHistoryIcon } from "./WorkHistoryIcon";
import "./tool-workbench-sidebar.css";

export interface ToolWorkbenchTask {
  matterId: string;
  viewKey: string;
  content: ReactNode;
  onOpen: () => void;
  onClose: () => void;
  onReference: (context: ToolViewContext) => void;
}

const glyphs = {
  expand: "M4 12 12 4M4.5 4H12v7.5",
  down: "M4 6l4 4 4-4",
  plus: "M3 8h10M8 3v10",
  quote: "M2 3h8M2 7v5M5 7h9M5 11h6",
  compose: "M8 2H3a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V8M6 10l.5-2.5 5.7-5.7 2 2-5.7 5.7Z",
  check: "M2 8l4 4 8-8",
};

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={glyphs[name]} />
    </svg>
  );
}

function ToolTaskChooser({
  matters, agents, currentId, recentId, onSelect, onCreate,
}: {
  matters: readonly MatterSummary[];
  agents: readonly AgentProfile[];
  currentId?: string;
  recentId?: string | null;
  onSelect: (matter: MatterSummary) => void;
  onCreate: () => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const ime = useImeCompositionGuard();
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
      <div className="pp-task-rail-search-row">
        <label className="pp-chat-search">
          <WorkHistoryIcon kind="search" />
          <input type="text" value={query} aria-label={tr("搜索任务", "Search tasks")}
            placeholder={tr("搜索任务…", "Search tasks…")} onChange={e => setQuery(e.target.value)}
            onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd} onBlur={ime.onBlur}
            onKeyDown={event => {
              if (ime.shouldIgnoreKeyDown(event)) return;
              if (event.key === "Escape") setQuery("");
              if (event.key === "Enter" && openOrdered.length + closed.length === 1) {
                event.preventDefault();
                onSelect(openOrdered[0] ?? closed[0]);
              }
            }} />
          {query && (
            <button type="button" className="pp-chat-search-clear" onClick={() => setQuery("")}
              aria-label={tr("清空搜索", "Clear search")}><WorkHistoryIcon kind="dismiss" /></button>
          )}
        </label>
        <button type="button" className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
          aria-label={tr("新建任务", "New task")} title={tr("新建任务", "New task")} onClick={onCreate}>
          <Glyph name="plus" />
        </button>
      </div>
      {[
        { label: tr("最近任务", "Recent tasks"), items: openOrdered },
        { label: tr("已完成", "Completed"), items: closed },
      ].map(({ label, items }) => items.length > 0 && (
        <Fragment key={label}>
          <div className="tools-side-caption">{label}</div>
          {items.map(m => {
            const current = m.task.id === currentId;
            const detail = [owners.get(m.ownerAgentId), getMatterCurrentStateLine(m)].filter(Boolean).join(" · ");
            return (
              <button type="button" className="tools-side-item" key={m.task.id}
                aria-current={current || undefined} onClick={() => onSelect(m)}>
                <MatterStatusGlyph kind={resolveMatterStatusIconKind(m)} />
                <span className="tools-side-copy">
                  <b title={m.task.title}>{m.task.title}</b><small title={detail}>{detail}</small>
                </span>
                {current ? <em>{tr("当前", "Current")}</em> : m.task.id === recentId
                  ? <em>{tr("刚才", "Recent")}</em> : <SidebarChevronRightGlyph />}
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

function ToolPartnerChooser({
  agents, current, owner, onChoose,
}: {
  agents: readonly AgentProfile[];
  current?: MatterSummary;
  owner?: AgentProfile;
  onChoose: (agent: AgentProfile) => void;
}) {
  const { tr } = useI18n();
  return (
    <div className="tools-side tools-side-list">
      <div className="tools-side-caption">{tr("选择伙伴，发起新任务", "Choose a partner for a new task")}</div>
      {agents.filter(agent => !agent.archived).map(agent => (
        <button type="button" className="tools-side-item tools-side-partner" key={agent.id}
          onClick={() => onChoose(agent)}>
          <PartnerAvatar agent={agent} size="sm" />
          <span className="tools-side-copy">
            <b>{agent.name}</b>
            <small>{agent.description || agent.roleTitle || tr("自定义伙伴", "Custom partner")}</small>
          </span>
          {current?.ownerAgentId === agent.id ? <em>{tr("当前负责人", "Current lead")}</em>
            : !current && agent.id === owner?.id ? <Glyph name="check" /> : <SidebarChevronRightGlyph />}
        </button>
      ))}
      {current && (
        <p className="tools-side-hint">
          {tr("原任务负责人不会改变。发送第一条消息后，新任务会出现在「任务」里。",
            "The original task keeps its lead. Your new task will appear in Tasks once you send a message.")}
        </p>
      )}
    </div>
  );
}

function ToolDraft({
  draftKey, owner, unavailable, context, pending, onSubmit, onQuote, onClearQuote,
}: {
  draftKey: string;
  owner?: AgentProfile;
  unavailable: boolean;
  context?: ToolViewContext;
  pending: boolean;
  onSubmit: (draft: AgentDraft) => Promise<void>;
  onQuote: () => void;
  onClearQuote: () => void;
}) {
  const { tr } = useI18n();
  const input = useRef<HTMLTextAreaElement>(null);
  const { store, updateDraft, hasText } = useIsolatedAgentDraft(undefined, undefined, draftKey);
  const example = tr("总结当前视图，列出需要关注的变化。", "Summarize this view and highlight changes worth a closer look.");
  useLayoutEffect(() => {
    if (context) input.current?.focus({ preventScroll: true });
  }, [context]);
  return (
    <>
      <div className="tools-side-scroll">
        <div className="tools-side-start">
          <PartnerAvatar agent={owner} size="lg" />
          {unavailable ? (
            <p role="status">{tr("这位伙伴已不可用。草稿已保留，请选择其他伙伴开始新任务。",
              "This partner is unavailable. Your draft is saved. Choose another partner to start a new task.")}</p>
          ) : (
            <>
              <strong>{owner ? tr("与{name}开始新任务", "Start a task with {name}", { name: owner.name })
                : tr("开始新任务", "Start a task")}</strong>
              <p>{owner?.description || owner?.roleTitle}</p>
            </>
          )}
          {!unavailable && !hasText && (
            <button className="tools-side-action tools-side-example" type="button" disabled={pending}
              onMouseDown={event => event.preventDefault()}
              onClick={() => {
                if (!context) onQuote();
                updateDraft(draft => addAgentDraftInput(draft, example, []));
                input.current?.focus();
              }}>
              <span>{example}</span><Glyph name="expand" />
            </button>
          )}
        </div>
      </div>
      <div className="pp-task-thread-composer tools-side-composer">
        {context ? (
          <div className="tools-side-reference">
            <details>
              <summary>
                {context.selection ? tr("已引用选中内容", "Selection included") : tr("已引用当前视图", "Current view included")}
              </summary>
              <pre>{[context.selection, context.visibleText].filter(Boolean).join("\n\n")}</pre>
            </details>
            <button type="button" className="pp-ws-icon-btn" disabled={pending} onClick={onClearQuote}
              aria-label={tr("移除引用", "Remove reference")}><WorkHistoryIcon kind="dismiss" /></button>
          </div>
        ) : <ReferenceButton disabled={pending} onQuote={onQuote} />}
        <IsolatedAgentComposer className="pp-matter-composer" composer={input} draftStore={store}
          label={tr("工作台会话", "Workbench conversation")}
          placeholder={tr("输入问题，发送后创建任务…", "Send a message to start a task…")}
          pending={pending} available={!unavailable} showStop={false} onSubmit={onSubmit}
          submitTooltip={tr("发送并创建任务", "Send and create task")}
          onOpenTask={() => {}} onOpenMessage={() => {}} />
      </div>
    </>
  );
}

function ReferenceButton({ disabled, onQuote }: { disabled: boolean; onQuote: () => void }) {
  const { tr } = useI18n();
  return (
    <button type="button" className="tools-side-action" disabled={disabled}
      onMouseDown={event => event.preventDefault()} onClick={onQuote}>
      <Glyph name="quote" />{tr("引用当前视图", "Reference this view")}
    </button>
  );
}

interface ToolSideState {
  open?: boolean;
  tab?: string;
  ownerId?: string;
}

// The workspace owns these per-tool choices so navigating away does not
// discard a draft's selected partner or attach a quote to a different tool.
export function useToolWorkbenchSession(orgId?: string | null) {
  const [states, setStates] = useState<Record<string, ToolSideState>>({});
  const [references, setReferences] = useState<Record<string, ToolViewContext | undefined>>({});
  const previousOrg = useRef(orgId);
  useLayoutEffect(() => {
    if (previousOrg.current === orgId) return;
    previousOrg.current = orgId;
    setStates({});
    setReferences({});
  }, [orgId]);
  return { states, setStates, references, setReferences };
}

export type ToolWorkbenchSession = ReturnType<typeof useToolWorkbenchSession>;
export const TOOL_SIDEBAR_MIN = 285;

export function useToolWorkbench({
  tool, viewKey, orgId, agents, matters, recentMatterId, task, captureContext, defaultOpen,
  onSelect, onSubmit, session,
}: {
  session?: ToolWorkbenchSession;
  tool: ToolRegistryRecord | null;
  viewKey: string;
  orgId?: string;
  agents: readonly AgentProfile[];
  matters: readonly MatterSummary[];
  recentMatterId?: string | null;
  task: ToolWorkbenchTask | null;
  captureContext: RefObject<ToolContextCapture | null>;
  defaultOpen: boolean;
  onSelect?: (tool: ToolRegistryRecord, viewKey: string, matter: MatterSummary | null) => void;
  onSubmit?: (submission: ToolQuestionSubmission) => Promise<void>;
}) {
  const { tr } = useI18n();
  const notice = useNotice();
  const localSession = useToolWorkbenchSession(orgId);
  const { states, setStates, references, setReferences } = session ?? localSession;
  const scope = JSON.stringify([orgId, tool?.id]);
  const state = states[scope];
  const patch = useCallback((values: ToolSideState) => {
    setStates(all => ({ ...all, [scope]: { ...all[scope], ...values } }));
  }, [scope, setStates]);
  const sidebar = useConversationSidebar({
    widthStorageKey: "keyline.paperclip.toolWorkbenchWidth",
    minWidth: TOOL_SIDEBAR_MIN,
    defaultWidth: 368,
    defaultExtensionId: "conversation",
    open: Boolean(tool && (state?.open ?? defaultOpen)),
    onOpenChange: useCallback((open: boolean) => patch({ open }), [patch]),
    activeExtensionId: state?.tab ?? "conversation",
    onActiveExtensionChange: useCallback((tab: string) => patch({ tab }), [patch]),
  });
  const roster = useMemo(() => agents.filter(a => !orgId || !a.orgId || a.orgId === orgId), [orgId, agents]);
  const workspaceTasks = useMemo(() => matters.filter(m => !orgId || !m.task.orgId || m.task.orgId === orgId), [orgId, matters]);
  const current = task ? workspaceTasks.find(m => m.task.id === task.matterId) : undefined;
  const closed = current && resolveMatterInteractionState(current) === "closed";
  const ownerId = current?.ownerAgentId ?? state?.ownerId;
  const owner = ownerId ? roster.find(a => a.id === ownerId)
    : roster.find(a => a.isSecretary && !a.archived) ?? roster.find(a => !a.archived);
  const unavailable = Boolean(ownerId && (!owner || owner.archived));
  // Bind even an initially suggested partner to the draft. A roster refresh
  // must never move text, attachments or a quote to the new default partner.
  useLayoutEffect(() => {
    if (tool && !task && !ownerId && owner) patch({ ownerId: owner.id });
  }, [tool?.id, task?.matterId, ownerId, owner?.id, patch]);
  const draftKey = "tool-workbench:" + JSON.stringify([orgId, tool?.id, ownerId ?? owner?.id]);
  const context = references[draftKey];
  const [capturing, setCapturing] = useState(false);
  const [sending, setSending] = useState(false);
  const pending = capturing || sending;
  const target = JSON.stringify([viewKey, task?.matterId, draftKey]);
  const liveTarget = useRef<string | null>(null);
  useLayoutEffect(() => {
    liveTarget.current = target;
    return () => { liveTarget.current = null; };
  }, [target]);
  useLayoutEffect(() => sidebar.setFullscreen(false), [viewKey, sidebar.setFullscreen]);

  const startNew = (partner = owner) => {
    if (!tool) return;
    patch({ tab: "conversation", open: true, ownerId: partner?.id ?? ownerId });
    if (task) task.onClose();
    else onSelect?.(tool, viewKey, null);
  };

  const quoteView = async () => {
    if (!tool || pending) return;
    setCapturing(true);
    const result = await captureContext.current?.().catch(() => undefined);
    setCapturing(false);
    if (liveTarget.current !== target) return;
    sidebar.openExtension("conversation");
    sidebar.setFullscreen(false);
    if (!result?.selection && !result?.visibleText) {
      notice(tr("当前视图没有可引用的内容。", "There is no content to reference in this view."));
      return;
    }
    if (task && !closed) task.onReference(result);
    else {
      if (task) startNew();
      setReferences(all => ({ ...all, [draftKey]: result }));
    }
  };

  const submit = async (draft: AgentDraft) => {
    if (!tool || unavailable || pending || !onSubmit) return;
    setSending(true);
    try {
      await onSubmit({
        toolId: tool.id, toolTitle: tool.title, viewKey, requestId: draft.requestId,
        question: draft.text.trim(), ownerAgentId: owner?.id, context, attachments: draft.attachments,
      });
      if (composerDraftCache.clearIfRequestMatches(draftKey, draft.requestId)) {
        setReferences(all => ({ ...all, [draftKey]: undefined }));
      }
    } finally {
      setSending(false);
    }
  };

  const extensions: ConversationSidebarExtension[] = [
    {
      id: "conversation", label: tr("会话", "Conversation"),
      renderContent: ({ open }) => open && (
        <div className="tools-side">
          <div className="tools-side-top">
            {task ? (
              <>
                <button type="button" className="tools-side-topic" title={tr("切换任务", "Switch tasks")}
                  onClick={() => sidebar.openExtension("tasks")}>
                  <span>{current?.task.title || tr("当前任务", "Current task")}</span><Glyph name="down" />
                </button>
                <button type="button" className="tools-side-action" onMouseDown={e => e.preventDefault()} onClick={task.onOpen}
                  title={tr("在任务工作台打开，保留当前工具", "Open task workbench with this tool alongside")}>
                  <Glyph name="expand" />{tr("在任务工作台打开", "Open task workbench")}
                </button>
              </>
            ) : (
              <>
                <button type="button" className="tools-side-topic" title={tr("选择伙伴", "Choose a partner")}
                  onClick={() => sidebar.openExtension("partners")}>
                  <PartnerAvatar agent={owner} size="xs" /><span>{owner?.name || tr("伙伴", "Partner")}</span><Glyph name="down" />
                </button>
                <button type="button" className="tools-side-action" onClick={() => sidebar.openExtension("tasks")}>
                  <WorkHistoryIcon kind="history" />{tr("继续已有任务", "Continue a task")}
                </button>
              </>
            )}
          </div>
          {task ? (
            <ToolConversationContext.Provider value={(
              <div className="tools-side-prefill">
                {closed ? <span>{tr("已完成", "Completed")}</span> : <ReferenceButton disabled={pending} onQuote={quoteView} />}
                <button type="button" className="tools-side-action" onClick={() => startNew()}>
                  <Glyph name="compose" />{tr("新任务", "New task")}
                </button>
              </div>
            )}>
              {task.content}
            </ToolConversationContext.Provider>
          ) : (
            <ToolDraft key={draftKey} draftKey={draftKey} owner={owner} unavailable={unavailable} context={context}
              pending={pending} onSubmit={submit} onQuote={quoteView}
              onClearQuote={() => setReferences(all => ({ ...all, [draftKey]: undefined }))} />
          )}
        </div>
      ),
    },
    {
      id: "tasks", label: tr("任务", "Tasks"),
      renderContent: ({ open }) => open && (
        <ToolTaskChooser matters={workspaceTasks} agents={roster} currentId={task?.matterId} recentId={recentMatterId}
          onSelect={matter => {
            if (tool && task?.matterId !== matter.task.id) onSelect?.(tool, viewKey, matter);
            sidebar.openExtension("conversation");
          }} onCreate={() => startNew()} />
      ),
    },
    {
      id: "partners", label: tr("伙伴", "Partners"),
      renderContent: ({ open }) => open && <ToolPartnerChooser agents={roster} current={current} owner={owner} onChoose={startNew} />,
    },
  ];
  return { sidebar, extensions, pending, quoteView };
}
