import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, SegmentedCapsule, Tooltip } from "../../packages/ui/index.js";
import type { BackgroundTask, BackgroundTaskDetail, ExtensionHandoff, MessageReference, SendReceipt, TaskSchedule } from "../../packages/agent/protocol.ts";
import { ExtensionViewHeader } from "../extensions/ExtensionViewHeader";
import { AgentBrainGlyph, AgentGlyph, AgentQuoteGlyph, AgentTopicGlyph } from "./AgentGlyph";
import { AgentLoading } from "./AgentLoading";
import { AgentMarkdown, agentInternalLink } from "./AgentMarkdown";
import { AgentTasks, AgentTaskStatus, TaskArrow } from "./AgentTasks";
import { addAgentDraftInput, emptyAgentDraft, type AgentDraft } from "./agent-draft";
import { getAgentToolPresentation, type AgentToolCall } from "./agent-tool-presentation";
import { AgentArtifactCard, AgentArtifactPreview, type AgentArtifactFile as Artifact } from "./AgentArtifactPreview";
import { AgentComposer, MAX_ATTACHMENT_BYTES, type DraftUpdate } from "./AgentComposer";
import { AgentWorkbench, WorkbenchIcon, useWorkbenchLayout } from "./AgentWorkbench";
import "../../packages/ui/tooltip.css";
import "./agent.css";

interface Message {
  id: string;
  runId: string;
  role: "user" | "assistant";
  text: string;
  attachments?: Artifact[];
  createdAt?: number;
  replyTo?: MessageReference;
}

interface ThinkingStep {
  id: number;
  startedAt: number;
  finishedAt?: number;
  detail?: string;
  order: number;
}

interface Run {
  id: string;
  status: "running" | "completed" | "failed" | "stopped" | "interrupted";
  phase?: "thinking" | "tool" | "answer";
  draftText?: string;
  error?: string;
  createdAt?: number;
  updatedAt?: number;
  restartAfter?: number;
  backgroundTaskId?: string;
  taskId?: string;
  topicId?: string;
  thinking?: ThinkingStep[];
  tools?: AgentToolCall[];
  artifacts?: Artifact[];
  extensions?: ExtensionHandoff[];
}

interface Snapshot {
  messages: Message[];
  runs: Run[];
  memory?: Memory[];
  hasEarlier?: boolean;
  tasks?: BackgroundTask[];
  schedules?: TaskSchedule[];
  hasEarlierTasks?: boolean;
  nextTaskCursor?: string;
  activeTopicRun?: Run;
  latestTopicReply?: { runId: string; taskId: string };
  anchorTopicId?: string;
}

interface Memory {
  scope: string;
  key: string;
  value: string;
  source: string;
  updatedAt: number;
}

type TopicView = { kind: "existing"; id: string } | { kind: "draft"; anchor: Message };
type WorkbenchPlace = { section: "tasks"; taskId?: string } | { section: "topics" } | { section: "topic"; topic: TopicView };

const INTERNAL_OVERVIEW_TOOL = "capability_overview";
const LEGACY_OVERVIEW_LABEL = "核对可用能力";
const restartTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

function displayError(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "操作失败，请重试。";
}

function acceptLatest(previous: Snapshot | undefined, latest: Snapshot): Snapshot {
  if (!previous) return latest;
  const tasks = mergeTaskPages(previous.tasks, latest.tasks);
  if (!latest.runs.length) return { ...latest, tasks };
  const match = previous.runs.findIndex((run) => run.id === latest.runs[0].id);
  if (match <= 0) return { ...latest, tasks };
  const earlier = previous.runs.slice(0, match);
  const ids = new Set(earlier.map((run) => run.id));
  return {
    ...latest,
    hasEarlier: previous.hasEarlier,
    runs: [...earlier, ...latest.runs],
    messages: [...previous.messages.filter((message) => ids.has(message.runId)), ...latest.messages],
    tasks,
  };
}

function mergeTaskPages(earlier: BackgroundTask[] = [], later: BackgroundTask[] = []) {
  const tasks = new Map(earlier.map((task) => [task.id, task]));
  for (const task of later) tasks.set(task.id, task);
  return [...tasks.values()];
}

function groupMessages(messages: readonly Message[] = []) {
  const turns = new Map<string, { prompts: Message[]; replies: Message[] }>();
  for (const message of messages) {
    let turn = turns.get(message.runId);
    if (!turn) {
      turn = { prompts: [], replies: [] };
      turns.set(message.runId, turn);
    }
    (message.role === "user" ? turn.prompts : turn.replies).push(message);
  }
  return turns;
}

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(text);
}

const endedStatuses = { running: "", completed: "", failed: "运行失败", stopped: "已停止", interrupted: "上次运行已中断" };

function AgentDisclosureChevron() {
  return <svg className="agent-disclosure-chevron" aria-hidden="true" width="12" height="12"
    viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="m4.5 2.75 3.25 3.25-3.25 3.25" />
  </svg>;
}

function AgentTimelineStep({ label, icon, title, onToggle, children }: {
  label: string;
  icon?: ReactNode;
  title?: string;
  onToggle?(open: boolean): void;
  children?: ReactNode;
}) {
  const row = <>{icon}<span>{label}</span></>;
  return <li className="agent-timeline-step">
    {children ? <details className="agent-disclosure" onToggle={(event) => onToggle?.(event.currentTarget.open)}>
      <summary className="agent-timeline-row">{row}<AgentDisclosureChevron /></summary>
      <div className="agent-step-previews">{children}</div>
    </details> : <div className="agent-timeline-row" title={title}>{row}</div>}
  </li>;
}

function AgentThoughtStep({ step, draft, active, onOpenLink }: {
  step: ThinkingStep;
  draft?: string;
  active: boolean;
  onOpenLink(url: string): void;
}) {
  const summary = step.detail?.trim();
  const stream = draft?.trim();
  const text = summary || stream || (active ? "正在思考…" : "思考摘要未保存");
  const breakIndex = text.search(/[\r\n]/);
  const line = breakIndex === -1 ? text : text.slice(0, breakIndex);
  const lineRef = useRef<HTMLSpanElement>(null);
  const detailId = useId();
  const [overflow, setOverflow] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const preview = lineRef.current;
    if (!preview) return;
    const measure = () => {
      if (preview.clientWidth) setOverflow(preview.scrollWidth > preview.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(preview);
    return () => observer.disconnect();
  }, [line]);

  const canExpand = breakIndex !== -1 || overflow;
  const open = canExpand && expanded;
  return <li className="agent-timeline-step">
    <div className="agent-timeline-row agent-thought-row">
      <AgentBrainGlyph />
      <div className="agent-thought-copy">
        <span ref={lineRef} className="agent-thought-line" aria-hidden={open || undefined}>
          {line}{breakIndex !== -1 && "…"}
        </span>
        <div id={detailId} className="agent-thought-detail" hidden={!open} tabIndex={open && !summary ? 0 : undefined}>
          {open && (summary
            ? <p>{summary}</p>
            : <AgentMarkdown text={text} incomplete onOpenLink={onOpenLink} />)}
        </div>
      </div>
      {canExpand && <button className="agent-thought-toggle" type="button" aria-expanded={open}
        aria-controls={detailId} aria-label={open ? "收起思考内容" : "展开思考内容"}
        onClick={() => setExpanded(!open)}>
        <AgentDisclosureChevron />
      </button>}
    </div>
  </li>;
}

function AgentToolStep({ runId, tool, onOpenLink }: { runId: string; tool: AgentToolCall; onOpenLink(url: string): void }) {
  const { Icon, label, Details, hasDetails } = getAgentToolPresentation(tool);
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<{ output: string } | { error: string }>();
  const reading = useRef(false);
  useEffect(() => {
    if (!open || !tool.outputDeferred || read || reading.current) return;
    reading.current = true;
    void (async () => {
      try {
        setRead(await invoke<{ output: string }>("agent_tool_output", { runId, toolCallId: tool.id }));
      } catch (error) {
        setRead({ error: displayError(error) });
      } finally {
        reading.current = false;
      }
    })();
  }, [open, read, runId, tool.id, tool.outputDeferred]);

  const output = read && "output" in read ? read.output : undefined;
  let details: ReactNode;
  if (hasDetails) {
    if (!tool.outputDeferred || output !== undefined) {
      details = <Details tool={output !== undefined ? { ...tool, output } : tool} onOpenLink={onOpenLink} />;
    } else if (read && "error" in read) {
      details = <div className="agent-tool-load-error">
        <span role="status">{read.error}</span>
        <Button variant="text" onClick={() => setRead(undefined)}>重试</Button>
      </div>;
    } else {
      details = <span role="status">正在读取搜索结果…</span>;
    }
  }
  return <AgentTimelineStep label={label} icon={<Icon />} onToggle={setOpen}
    title={!hasDetails && tool.status !== "running" ? "详情未保存" : undefined}>
    {details}
  </AgentTimelineStep>;
}

function describeDuration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes === 0) return `${remainder} 秒`;
  return remainder === 0 ? `${minutes} 分钟` : `${minutes} 分 ${remainder} 秒`;
}

function elapsedSeconds(start: number, end: number) {
  return Math.max(0, Math.floor((end - start) / 1000));
}

function visibleThinkingStep(step: ThinkingStep, internalLabels: ReadonlySet<string>): ThinkingStep[] {
  // Older runs save the tool labels in a generated footer rather than as separate fields.
  const { detail } = step;
  if (!detail) return [step];
  const footer = detail.match(/(?:^|\n\n)准备调用「([^」\n]+(?:」、「[^」\n]+)*)」。$/u);
  if (!footer) return [step];
  const labels = footer[1].split("」、「");
  const visible = labels.filter((label) => !internalLabels.has(label));
  if (visible.length === labels.length) return [step];
  if (!visible.length) return [];
  const preparation = `准备调用「${visible.join("」、「")}」。`;
  const note = detail.slice(0, footer.index);
  return [{ ...step, detail: note ? note + "\n\n" + preparation : preparation }];
}

function AgentRunProgress({ run, onOpenLink }: { run: Run; onOpenLink(url: string): void }) {
  const running = run.status === "running";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const end = running ? now : run.status === "interrupted" ? undefined : run.updatedAt;
  const seconds = run.createdAt !== undefined && end !== undefined
    ? elapsedSeconds(run.createdAt, end) : undefined;
  const title = seconds === undefined ? "执行过程"
    : <span>用时 <time dateTime={`PT${seconds}S`}>{describeDuration(seconds)}</time></span>;
  const recordedTools = run.tools ?? [];
  const internalLabels = new Set([INTERNAL_OVERVIEW_TOOL, LEGACY_OVERVIEW_LABEL]);
  const tools = recordedTools.filter(({ name, label }) => {
    if (name !== INTERNAL_OVERVIEW_TOOL) return true;
    if (label) internalLabels.add(label);
    return false;
  });
  const thinking = (run.thinking ?? []).flatMap((step) => visibleThinkingStep(step, internalLabels));
  const phase = run.phase ?? (recordedTools.some(({ status }) => status === "running") ? "tool" : "thinking");
  const preparing = running && (phase === "thinking" || phase === "tool" && !tools.some(({ status }) => status === "running"));
  const activeThinking = preparing
    ? thinking.filter(({ finishedAt }) => finishedAt === undefined).at(-1) : undefined;
  const steps = [
    ...thinking.map((step) => ({
      order: step.order,
      element: <AgentThoughtStep key={`thinking-${step.id}`} step={step} active={step === activeThinking}
        draft={step === activeThinking ? run.draftText : undefined} onOpenLink={onOpenLink} />,
    })),
    ...tools.map((tool) => ({
      order: tool.order ?? Number.MAX_SAFE_INTEGER,
      element: <AgentToolStep key={`tool-${tool.id}`} runId={run.id} tool={tool} onOpenLink={onOpenLink} />,
    })),
  ].sort((a, b) => a.order - b.order);

  if (steps.length === 0 && (!running || phase === "answer")) return null;
  return <details className="agent-disclosure agent-run-progress">
    <summary className="agent-run-summary">{title}<AgentDisclosureChevron /></summary>
    <ol className="agent-timeline" role="list" aria-label="执行过程">
      {steps.map(({ element }) => element)}
      {preparing && !activeThinking &&
        <AgentTimelineStep label="正在思考…" icon={<AgentBrainGlyph />} />}
    </ol>
  </details>;
}

function AgentExtensionLink({ extension, onOpen }: {
  extension: ExtensionHandoff;
  onOpen(extension: ExtensionHandoff): Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function open() {
    setPending(true);
    setError("");
    try { await onOpen(extension); }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }
  return <>
    <div className="agent-artifact">
      <span className="agent-artifact-name">{extension.title}</span>
      <Button variant="capsule" disabled={pending} onClick={() => void open()}>{pending ? "正在打开…" : "打开"}</Button>
    </div>
    {error && <div className="agent-error" role="alert">{error}</div>}
  </>;
}

function AgentOutputs({ artifacts, extensions, onOpenArtifact, onOpenExtension }: Pick<Run, "artifacts" | "extensions"> & {
  onOpenArtifact(artifact: Artifact): void;
  onOpenExtension(extension: ExtensionHandoff): Promise<void>;
}) {
  if (!artifacts?.length && !extensions?.length) return null;
  return <div className="agent-artifacts">
    {artifacts?.map((artifact) => <AgentArtifactCard key={artifact.id} artifact={artifact} onOpenPreview={onOpenArtifact} />)}
    {extensions?.map((extension) => <AgentExtensionLink
      key={JSON.stringify([extension.extensionId, extension.input, extension.image?.id])}
      extension={extension} onOpen={onOpenExtension} />)}
  </div>;
}

function AgentRunOutcome({ run, onOpenArtifact, onOpenExtension }: {
  run: Run;
  onOpenArtifact(artifact: Artifact): void;
  onOpenExtension(extension: ExtensionHandoff): Promise<void>;
}) {
  const status = run.status === "running" ? "" : run.error || endedStatuses[run.status];
  return <>
    <AgentOutputs artifacts={run.artifacts} extensions={run.extensions} onOpenArtifact={onOpenArtifact} onOpenExtension={onOpenExtension} />
    {status && <div className={`agent-run-outcome ${run.status === "failed" ? "agent-error" : ""}`} role="status">{status}</div>}
  </>;
}

function AgentMessageQuote({ reference, onOpenMessage, label }: {
  reference: MessageReference;
  onOpenMessage(id: string): void;
  label?: string;
}) {
  return <button className="agent-message-quote" type="button" onClick={() => onOpenMessage(reference.id)}
    title="查看原消息">
    <strong>{label ?? (reference.role === "user" ? "你" : "Agent")}</strong><span>{reference.excerpt}</span>
  </button>;
}

function AgentTaskReceipt({ task, attempt, source, onOpen, onOpenLink, onOpenMessage, onOpenArtifact, onOpenExtension }: {
  task: BackgroundTask;
  attempt: Pick<BackgroundTask, "status" | "error" | "result">;
  source?: MessageReference;
  onOpen(): void;
  onOpenLink(url: string): void;
  onOpenMessage(id: string): void;
  onOpenArtifact(artifact: Artifact): void;
  onOpenExtension(extension: ExtensionHandoff): Promise<void>;
}) {
  return <div className="agent-reply agent-task-receipt">
    <article className="agent-message" data-role="assistant" aria-label="后台任务结果">
      <AgentGlyph size={18} />
      <div>
        <button type="button" className="agent-task-reference" onClick={onOpen}>
          <span>
            <strong>{task.title}</strong>
            {!source && task.text !== task.title && <span className="agent-task-source" title={task.text}>{task.text}</span>}
          </span>
          <AgentTaskStatus status={attempt.status} />
          <TaskArrow />
        </button>
        {source && <AgentMessageQuote reference={source} onOpenMessage={onOpenMessage} label="原消息" />}
        {attempt.result?.text && <AgentMarkdown text={attempt.result.text}
          incomplete={attempt.status !== "completed"} onOpenLink={onOpenLink} />}
        {attempt.error && <p className="agent-task-run-error" role="status">{attempt.error}</p>}
      </div>
    </article>
    <AgentOutputs artifacts={attempt.result?.artifacts} extensions={attempt.result?.extensions} onOpenArtifact={onOpenArtifact} onOpenExtension={onOpenExtension} />
  </div>;
}

function AgentConversationMessage({ message, incomplete, onOpenLink, onOpenMessage, onQuote, topicAction, topicLink, focused, referenceable = true }: {
  message: Message;
  incomplete: boolean;
  onOpenLink(url: string): void;
  onOpenMessage(id: string): void;
  onQuote?(message: Message): void;
  topicAction?: { label: "创建话题" | "回复话题"; onClick(): void };
  topicLink?: ReactNode;
  focused?: boolean;
  referenceable?: boolean;
}) {
  const assistant = message.role === "assistant";
  const { replyTo } = message;
  const hasContent = Boolean(message.text || message.attachments?.length);
  const canReference = referenceable && hasContent && (onQuote || topicAction);
  return <article className="agent-message" data-role={message.role} aria-label={assistant ? "Agent" : "你"}
    data-message-id={message.id} data-message-highlight={focused || undefined} tabIndex={-1}>
    {assistant && <AgentGlyph size={18} />}
    <div className="agent-message-body">
      {replyTo && <AgentMessageQuote reference={replyTo} onOpenMessage={onOpenMessage} />}
      {message.text && (assistant
        ? <AgentMarkdown text={message.text} incomplete={incomplete} onOpenLink={onOpenLink} />
        : <p className="agent-user-text">{message.text}</p>)}
      {Boolean(message.attachments?.length) && <div className="agent-attachments">
        {message.attachments?.map((attachment) => <span key={attachment.id}><b>{attachment.name}</b></span>)}
      </div>}
    </div>
    {topicLink}
    {canReference && <div className="agent-message-actions" role="group" aria-label="消息操作">
      {onQuote && <Tooltip content="引用" placement="up" renderAnchor={(props) =>
        <Button {...props} variant="text" size="small" iconOnly aria-label="引用" onClick={() => onQuote(message)}>
          <AgentQuoteGlyph />
        </Button>} />}
      {topicAction && <Tooltip content={topicAction.label} placement="up" renderAnchor={(props) =>
        <Button {...props} variant="text" size="small" iconOnly aria-label={topicAction.label} onClick={topicAction.onClick}>
          <AgentTopicGlyph create={topicAction.label === "创建话题"} />
        </Button>} />}
    </div>}
  </article>;
}

const memoryGroups = [
  { kind: "global", label: "全局" },
  { kind: "topic", label: "主题" },
  { kind: "project", label: "项目" },
  { kind: "task", label: "任务" },
] as const;
const AgentMemoryGraph = lazy(() => import("./AgentMemoryGraph"));

function AgentMemory({ entries, active, onRefresh, onOpenMessage }: {
  entries: Memory[] | undefined;
  active: boolean;
  onRefresh(): Promise<void>;
  onOpenMessage(id: string): void;
}) {
  const [view, setView] = useState<"list" | "graph">("list");
  const [fallback, setFallback] = useState<{ entries?: Memory[]; error?: string }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (entries !== undefined) return;
    let mounted = true;
    void invoke<Memory[]>("agent_memory_list").then((result) => {
      if (mounted) setFallback({ entries: result });
    }).catch((failure) => {
      if (mounted) setFallback({ error: displayError(failure) });
    });
    return () => { mounted = false; };
  }, [entries]);

  async function forget(entry: Memory) {
    if (pending || active) return;
    setPending(true);
    setError("");
    try {
      await invoke("agent_memory_delete", { scope: entry.scope, key: entry.key });
      if (entries === undefined) {
        setFallback({ entries: await invoke<Memory[]>("agent_memory_list") });
      } else {
        await onRefresh();
      }
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      setPending(false);
    }
  }

  const saved = entries ?? fallback?.entries;
  const statusError = error || (entries === undefined && fallback?.error);
  const groups: Record<(typeof memoryGroups)[number]["kind"], { entry: Memory; scopeLabel?: string }[]> = {
    global: [], topic: [], project: [], task: [],
  };
  for (const entry of saved ?? []) {
    const scope = entry.scope.trim();
    if (scope.toLowerCase() === "global") {
      groups.global.push({ entry });
      continue;
    }
    if (/^task:/i.test(scope)) {
      groups.task.push({ entry });
      continue;
    }
    const prefix = /^(topic|project):(.+)$/i.exec(scope);
    const kind = prefix?.[1].toLowerCase() === "project" ? "project" : "topic";
    groups[kind].push({ entry, scopeLabel: prefix?.[2].trim() || scope });
  }

  return <section className="agent-memory" data-view={view} aria-labelledby="agent-memory-title">
    <div className="agent-memory-inner">
      <div className="agent-memory-heading">
        <h2 id="agent-memory-title">记忆</h2>
        <SegmentedCapsule aria-label="记忆视图">
          <Button variant="capsule" aria-pressed={view === "list"} onClick={() => setView("list")}>列表</Button>
          <Button variant="capsule" aria-pressed={view === "graph"} onClick={() => setView("graph")}>关系图</Button>
        </SegmentedCapsule>
      </div>
      {view === "graph" ? <Suspense fallback={<AgentLoading label="正在打开关系图…" />}>
        <AgentMemoryGraph revision={JSON.stringify(saved?.map(({ scope, key, updatedAt }) => [scope, key, updatedAt])) ?? ""}
          onOpenMessage={onOpenMessage} />
      </Suspense> : <>
      <p>Agent 会保存长期偏好、约定和任务限制。你可以在对话中请它更新或忘记。</p>
      {statusError && <div className="agent-error" role="alert">{statusError}</div>}
      {saved === undefined && !statusError && <p role="status">正在读取记忆…</p>}
      {saved?.length === 0 && <p role="status">还没有保存的记忆。</p>}
      {memoryGroups.map(({ kind, label }) => groups[kind].length > 0 &&
        <section className="agent-memory-group" key={kind} aria-labelledby={`agent-memory-${kind}`}>
          <h3 id={`agent-memory-${kind}`}>{label}</h3>
          {groups[kind].map(({ entry, scopeLabel }) => {
            const updatedAt = new Date(entry.updatedAt);
            const source = entry.source === "agent" ? "Agent 保存" : entry.source === "user" ? "手动保存" : "";
            return <article className="agent-memory-entry" key={JSON.stringify([entry.scope, entry.key])}>
              <h4>{entry.key}</h4>
              <p>{entry.value}</p>
              <div>
                <div className="agent-memory-meta">
                  {scopeLabel && <span>{scopeLabel}</span>}
                  {source && <span>{source}</span>}
                  <time dateTime={updatedAt.toISOString()}>{updatedAt.toLocaleString()}</time>
                </div>
                <Button variant="text" disabled={pending || active} aria-label={`忘记${scopeLabel ? ` ${scopeLabel} 的` : ""} ${entry.key}`}
                  onClick={() => void forget(entry)}>忘记</Button>
              </div>
            </article>;
          })}
        </section>)}
      </>}
    </div>
  </section>;
}

export function AgentView({ draft: mainDraft, onDraftChange: onMainDraftChange, searchSubmission, onTakeSearchSubmission, onBack, onOpenExtension }: {
  draft: AgentDraft; onDraftChange: DraftUpdate; onBack(): void;
  searchSubmission?: AgentDraft;
  onTakeSearchSubmission(submission: AgentDraft): void;
  onOpenExtension(extension: ExtensionHandoff): Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [archive, setArchive] = useState<Snapshot>();
  const [jumpTarget, setJumpTarget] = useState<{ id: string; selection: number }>();
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [trail, setTrail] = useState<WorkbenchPlace[]>([{ section: "tasks" }]);
  const place = trail[trail.length - 1];
  const section = place.section;
  const selectedTaskId = place.section === "tasks" ? place.taskId : undefined;
  const previewOrigin = useRef<{ openedFromChat: boolean; element: HTMLElement | null } | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [artifact, setArtifact] = useState<Artifact>();
  const layout = useWorkbenchLayout();
  const showWorkbench = layout.show;
  const workbenchId = useId();
  const workbenchToggle = useRef<HTMLButtonElement>(null);
  const [topicDetail, setTopicDetail] = useState<BackgroundTaskDetail>();
  const [topicError, setTopicError] = useState("");
  const [topicLoad, setTopicLoad] = useState(0);
  const [showTopicLatest, setShowTopicLatest] = useState(false);
  const [sentRunId, setSentRunId] = useState<string>();
  const [topicDrafts, setTopicDrafts] = useState<Record<string, AgentDraft>>({});
  const [blankTopicDraft] = useState(emptyAgentDraft);
  const [taskPageCursor, setTaskPageCursor] = useState<string | null>();
  const [moving, setMoving] = useState(false);
  const [showLatest, setShowLatest] = useState(false);
  const history = useRef<HTMLDivElement>(null);
  const topicHistory = useRef<HTMLDivElement>(null);
  const topicPinned = useRef(true);
  const topicPositions = useRef(new Map<string, number>());
  const composer = useRef<HTMLTextAreaElement>(null);
  const topicComposer = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);
  const earlierAnchor = useRef<{ height: number; top: number } | undefined>(undefined);
  const changingConversation = useRef(false);
  const anchorRequest = useRef(0);
  const scrolledSelection = useRef<number | undefined>(undefined);
  const submittedFromSearch = useRef<string | undefined>(undefined);
  const pending = submitting || Boolean(searchSubmission);
  const active = snapshot?.activeTopicRun ?? snapshot?.runs.find((run) => run.status === "running" && !run.backgroundTaskId);
  const runningTopicId = active?.topicId;
  const visibleHistory = archive ?? snapshot;
  const currentTopic = place.section === "topic" ? place.topic : undefined;
  const openedTopicId = currentTopic?.kind === "existing" ? currentTopic.id : undefined;
  const draftAnchor = currentTopic?.kind === "draft" ? currentTopic.anchor : undefined;
  const topicDraftKey = openedTopicId ?? draftAnchor?.id;
  const discussion = topicDetail?.task.id === openedTopicId ? topicDetail?.discussion : undefined;
  const topicAnchor = draftAnchor ?? discussion?.anchor;
  const topicSummary = snapshot?.tasks?.find(({ id }) => id === openedTopicId);
  const topicTitle = topicSummary?.title ?? (topicDetail?.task.id === openedTopicId ? topicDetail?.task.title : undefined);
  const activeTopic = openedTopicId !== undefined && snapshot?.activeTopicRun?.topicId === openedTopicId;
  const draft = topicDraftKey ? topicDrafts[topicDraftKey] ?? blankTopicDraft : mainDraft;
  const onTopicDraftChange: DraftUpdate = (update) => {
    if (!topicDraftKey) return;
    const key = topicDraftKey;
    setTopicDrafts((current) => ({
      ...current,
      [key]: typeof update === "function" ? update(current[key] ?? blankTopicDraft) : update,
    }));
  };
  const historyWindows = useRef({ latest: snapshot, visible: visibleHistory });
  const lastRun = snapshot?.runs.at(-1);
  const available = Boolean(snapshot && !pending && !restarting && !moving && !active);
  const hasCurrentMessages = Boolean(lastRun && lastRun.restartAfter === undefined);
  const canRestart = hasCurrentMessages && !pending && !active && !restarting && !moving && !loadingEarlier;
  useLayoutEffect(() => {
    historyWindows.current = { latest: snapshot, visible: visibleHistory };
  }, [snapshot, visibleHistory]);

  const enterWorkbench = useCallback((next: WorkbenchPlace, replace = false) => {
    setTrail((previous) => {
      const current = previous[previous.length - 1];
      if (current.section === "tasks" && next.section === "tasks" && current.taskId === next.taskId) return previous;
      if (current.section === "topic" && next.section === "topic" && current.topic.kind === "existing"
        && next.topic.kind === "existing" && current.topic.id === next.topic.id) return previous;
      // A card in chat has the relevant index as its parent. Links inside a detail lead back to that detail.
      if (current.section !== "topic" && !(current.section === "tasks" && current.taskId)) {
        return [{ section: next.section === "topic" ? "topics" : "tasks" }, next];
      }
      return [...(replace ? previous.slice(0, -1) : previous), next];
    });
    setMemoryOpen(false);
    setArtifact(undefined);
    showWorkbench(true);
  }, [showWorkbench]);
  const showTopic = useCallback((topic: TopicView, replace = false) => {
    ++anchorRequest.current;
    setSentRunId(undefined);
    setJumpTarget(undefined);
    setError("");
    setTopicError("");
    topicPinned.current = true;
    topicPositions.current.delete(topic.kind === "existing" ? topic.id : topic.anchor.id);
    setShowTopicLatest(false);
    enterWorkbench({ section: "topic", topic }, replace);
  }, [enterWorkbench]);
  const openTopic = useCallback((id: string) => showTopic({ kind: "existing", id }), [showTopic]);

  const openMessage = useCallback(async (id: string) => {
    const selection = ++anchorRequest.current;
    setError("");
    setSentRunId(undefined);
    try {
      const { latest, visible } = historyWindows.current;
      if (!visible?.messages.some((message) => message.id === id)) {
        const window = latest?.messages.some((message) => message.id === id)
          ? undefined : await invoke<Snapshot>("agent_history_anchor", { messageId: id });
        if (selection !== anchorRequest.current) return;
        if (window?.anchorTopicId) {
          openTopic(window.anchorTopicId);
          topicPinned.current = false;
          setJumpTarget({ id, selection });
          return;
        }
        if (window && !window.messages.some((message) => message.id === id)) throw new Error("找不到这条消息。");
        setArchive(window);
      }
      pinned.current = false;
      setShowLatest(true);
      setMemoryOpen(false);
      if (layout.compact) showWorkbench(false);
      setJumpTarget({ id, selection });
    } catch (failure) {
      if (selection === anchorRequest.current) setError(displayError(failure));
    }
  }, [openTopic, layout.compact, showWorkbench]);

  const openTasks = useCallback((id?: string) => {
    ++anchorRequest.current;
    setSentRunId(undefined);
    if (id) enterWorkbench({ section: "tasks", taskId: id });
  }, [enterWorkbench]);

  function openArtifact(file: Artifact) {
    ++anchorRequest.current;
    setSentRunId(undefined);
    previewOrigin.current = {
      openedFromChat: !layout.open,
      element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    setArtifact(file);
    showWorkbench(true);
  }

  const openLink = useCallback((url: string) => {
    const target = agentInternalLink(url);
    if (target?.kind === "message") void openMessage(target.id);
    else if (target?.kind === "task") {
      const { latest, visible } = historyWindows.current;
      const task = latest?.tasks?.find(({ id }) => id === target.id) ?? visible?.tasks?.find(({ id }) => id === target.id);
      if (task?.mode === "foreground" || task?.topicReplyCount !== undefined) openTopic(target.id);
      else openTasks(target.id);
    }
    else if (/^https?:\/\//i.test(url)) void invoke("agent_open_link", { url }).catch((failure) => setError(displayError(failure)));
  }, [openMessage, openTasks, openTopic]);

  async function refresh() {
    const latest = await invoke<Snapshot>("agent_snapshot");
    setSnapshot((previous) => acceptLatest(previous, latest));
  }

  useEffect(() => {
    if (!sentRunId || snapshot?.latestTopicReply?.runId !== sentRunId) return;
    showTopic({ kind: "existing", id: snapshot.latestTopicReply.taskId }, Boolean(draftAnchor));
  }, [sentRunId, snapshot?.latestTopicReply, draftAnchor, showTopic]);

  useEffect(() => {
    if (!openedTopicId) return;
    let mounted = true;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const detail = await invoke<BackgroundTaskDetail>("agent_task_detail", { taskId: openedTopicId });
        if (!mounted) return;
        if (!detail.discussion) throw new Error("找不到这段话题讨论。");
        setTopicDetail(detail);
        setTopicError("");
      } catch (failure) {
        if (mounted) setTopicError(displayError(failure));
      } finally {
        loading = false;
      }
    }
    void load();
    const poll = activeTopic ? window.setInterval(() => void load(), 850) : undefined;
    return () => {
      mounted = false;
      window.clearInterval(poll);
    };
  }, [openedTopicId, activeTopic, topicSummary?.topicReplyCount, topicSummary?.updatedAt, topicLoad]);

  async function loadEarlier() {
    const beforeRunId = visibleHistory?.runs[0]?.id;
    if (!beforeRunId || loadingEarlier || restarting) return;
    setLoadingEarlier(true);
    setError("");
    try {
      const earlier = await invoke<Snapshot>("agent_snapshot", { beforeRunId });
      if (history.current) earlierAnchor.current = { height: history.current.scrollHeight, top: history.current.scrollTop };
      const update = archive ? setArchive : setSnapshot;
      update((current) => !current || current.runs[0]?.id !== beforeRunId ? current : {
        ...current,
        hasEarlier: earlier.hasEarlier,
        runs: [...earlier.runs, ...current.runs],
        messages: [...earlier.messages, ...current.messages],
        tasks: mergeTaskPages(earlier.tasks, current.tasks),
      });
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      setLoadingEarlier(false);
    }
  }

  const beforeTaskId = taskPageCursor === undefined ? snapshot?.nextTaskCursor : taskPageCursor;
  async function loadEarlierTasks() {
    if (!beforeTaskId) return;
    const earlier = await invoke<Pick<Snapshot, "tasks" | "hasEarlierTasks" | "nextTaskCursor">>("agent_task_list", { beforeTaskId });
    setSnapshot((current) => current && ({ ...current, tasks: mergeTaskPages(earlier.tasks, current.tasks) }));
    setTaskPageCursor(earlier.nextTaskCursor ?? null);
  }

  useEffect(() => {
    let mounted = true;
    let streamed = false;
    const subscription = listen<Snapshot>("agent-event", ({ payload }) => {
      if (!mounted) return;
      streamed = true;
      setSnapshot((previous) => acceptLatest(previous, payload));
    });
    const runtimeErrors = listen<string>("agent-runtime-error", ({ payload }) => {
      if (!mounted) return;
      setError(payload);
      setSnapshot((previous) => previous && ({ ...previous,
        activeTopicRun: undefined,
        runs: previous.runs.map((run) => run.status === "running" ? { ...run, status: "interrupted" } : run),
      }));
    });
    void subscription.then(() => invoke<Snapshot>("agent_snapshot")).then((result) => {
      if (mounted && !streamed) setSnapshot(result);
    }).catch((failure) => { if (mounted) setError(displayError(failure)); });
    return () => {
      mounted = false;
      void subscription.then((unlisten) => unlisten(), () => {});
      void runtimeErrors.then((unlisten) => unlisten(), () => {});
    };
  }, []);

  useLayoutEffect(() => {
    if (artifact && layout.open) {
      document.getElementById(workbenchId)?.querySelector<HTMLElement>(".agent-workbench-bar h2")?.focus({ preventScroll: true });
    }
  }, [artifact, layout.open, workbenchId]);
  useLayoutEffect(() => {
    composer.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (layout.open && !artifact && currentTopic && !memoryOpen) topicComposer.current?.focus({ preventScroll: true });
  }, [topicDraftKey, layout.open, artifact, memoryOpen, currentTopic]);

  useLayoutEffect(() => {
    const area = history.current;
    if (!area) return;
    // Dropping a file, opening the inspector or resizing a draft can change the history viewport.
    const observer = new ResizeObserver(() => {
      if (pinned.current && area.clientHeight) area.scrollTop = area.scrollHeight;
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  function followLatest() {
    ++anchorRequest.current;
    setArchive(undefined);
    setJumpTarget(undefined);
    pinned.current = true;
    setShowLatest(false);
    const area = history.current;
    if (area) area.scrollTop = area.scrollHeight;
  }

  useLayoutEffect(() => {
    const area = topicHistory.current;
    if (!area || !area.clientHeight || !topicDraftKey || (openedTopicId && !discussion)) return;
    const savedTop = topicPositions.current.get(topicDraftKey);
    topicPinned.current = savedTop === undefined;
    area.scrollTop = savedTop ?? area.scrollHeight;
    setShowTopicLatest(!topicPinned.current);
  }, [discussion, artifact, layout.open, topicDraftKey, openedTopicId]);

  useLayoutEffect(() => {
    const area = history.current;
    const anchor = earlierAnchor.current;
    earlierAnchor.current = undefined;
    if (!area) return;
    if (anchor) area.scrollTop = anchor.top + area.scrollHeight - anchor.height;
    else if (pinned.current) area.scrollTop = area.scrollHeight;
  }, [visibleHistory, layout.open, memoryOpen]);

  const jumpInTopic = Boolean(jumpTarget && discussion?.messages.some(({ id }) => id === jumpTarget.id));
  useLayoutEffect(() => {
    if (!jumpTarget || scrolledSelection.current === jumpTarget.selection) return;
    const area = jumpInTopic ? topicHistory.current : history.current;
    const target = area?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jumpTarget.id)}"]`);
    if (!area || !target || !area.clientHeight || target.closest("[inert]")) return;
    scrolledSelection.current = jumpTarget.selection;
    target.focus({ preventScroll: true });
    const rect = target.getBoundingClientRect();
    const spaceAbove = Math.max(0, (area.clientHeight - rect.height) / 2);
    area.scrollTop += rect.top - area.getBoundingClientRect().top - spaceAbove;
  }, [jumpTarget, jumpInTopic, layout.open, memoryOpen]);

  async function submit(submission: AgentDraft, fromSearch = false, topic?: TopicView) {
    function preserveSearchSubmission(failure: unknown) {
      onMainDraftChange((current) => current.text.trim() || current.attachments.length || current.replyTo || current.task
        ? addAgentDraftInput(current, submission.text, submission.attachments)
        : submission);
      setError(displayError(failure) + " 这条消息已保留在输入框。");
    }
    if (changingConversation.current) {
      if (fromSearch) preserveSearchSubmission("Agent 正在处理另一条操作。");
      return;
    }
    changingConversation.current = true;
    const navigation = anchorRequest.current;
    setSubmitting(true);
    setError("");
    let accepted = false;
    try {
      if (active) throw "Agent 正在处理另一条消息。";
      const attachments = [];
      for (const { contextId, file, name, id, type } of submission.attachments) {
        if (file) {
          if (file.size > MAX_ATTACHMENT_BYTES) throw new Error("附件超过 16 MB，请缩小后重试。");
          attachments.push({ name, mime: type || "application/octet-stream", base64: toBase64(await file.arrayBuffer()) });
        } else if (contextId) {
          attachments.push({ contextId, id });
        }
      }
      const result = await invoke<SendReceipt>("agent_send", {
        request: { requestId: submission.requestId, text: submission.text, attachments,
          replyTo: submission.replyTo?.id,
          taskId: topic?.kind === "existing" ? topic.id : topic ? undefined : submission.task?.id,
          topicAnchorId: topic?.kind === "draft" ? topic.anchor.id : undefined },
      });
      accepted = true;
      if (!fromSearch) {
        const update = topic ? onTopicDraftChange : onMainDraftChange;
        update((current) => current === submission ? emptyAgentDraft() : current);
      }
      if (topic?.kind === "existing") {
        topicPositions.current.delete(topic.id);
        topicPinned.current = true;
        setTopicLoad((current) => current + 1);
      } else if (anchorRequest.current === navigation) {
        if (topic && result.topicId) showTopic({ kind: "existing", id: result.topicId }, true);
        else {
          if (!topic) followLatest();
          setSentRunId(result.runId);
        }
      }
      await refresh();
    } catch (failure) {
      if (fromSearch && !accepted) {
        preserveSearchSubmission(failure);
      } else if (fromSearch) {
        setError(displayError(failure));
      } else {
        throw failure;
      }
    } finally {
      changingConversation.current = false;
      setSubmitting(false);
    }
  }

  const sendFromSearch = useEffectEvent(() => {
    if (!searchSubmission || submittedFromSearch.current === searchSubmission.requestId) return;
    submittedFromSearch.current = searchSubmission.requestId;
    setMemoryOpen(false);
    if (layout.compact) showWorkbench(false);
    onTakeSearchSubmission(searchSubmission);
    void submit(searchSubmission, true);
  });
  useEffect(() => { sendFromSearch(); }, [searchSubmission]);

  async function restart() {
    if (!canRestart || changingConversation.current) return;
    changingConversation.current = true;
    setRestarting(true);
    setError("");
    try {
      const latest = await invoke<Snapshot>("agent_restart");
      followLatest();
      setSnapshot((previous) => acceptLatest(previous, latest));
      composer.current?.focus({ preventScroll: true });
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      changingConversation.current = false;
      setRestarting(false);
    }
  }

  async function stop() {
    if (stopping || !active) return;
    setStopping(true);
    setError("");
    try {
      await invoke("agent_stop", { runId: active.id });
      await refresh();
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      setStopping(false);
    }
  }

  async function moveToBackground() {
    if (!active || stopping || moving || changingConversation.current) return;
    changingConversation.current = true;
    setMoving(true);
    setError("");
    try {
      await invoke("agent_task_move", { runId: active.id });
      await refresh();
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      changingConversation.current = false;
      setMoving(false);
    }
  }

  function stageTask(task: BackgroundTask) {
    if (task.mode === "foreground" || task.topicReplyCount !== undefined) {
      openTopic(task.id);
      return;
    }
    onMainDraftChange((current) => ({ ...current, task: { id: task.id, title: task.title }, requestId: crypto.randomUUID() }));
    setMemoryOpen(false);
    if (layout.compact) showWorkbench(false);
    requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }));
  }

  function quoteMessage(message: Message, inTopic = false) {
    const onDraftChange = inTopic ? onTopicDraftChange : onMainDraftChange;
    const excerpt = message.text.replace(/\s+/g, " ").trim().slice(0, 180)
      || message.attachments?.map(({ name }) => name).join("、") || "这条消息";
    onDraftChange((current) => ({ ...current,
      replyTo: { id: message.id, role: message.role, excerpt }, requestId: crypto.randomUUID(),
    }));
    (inTopic ? topicComposer : composer).current?.focus({ preventScroll: true });
  }

  function renderTaskRun({ run, messages }: BackgroundTaskDetail) {
    if (!run) return null;
    const replies = messages.filter((message) => message.role === "assistant" && (message.text || message.attachments.length));
    return <div className="agent-reply">
      <AgentRunProgress run={run} onOpenLink={openLink} />
      {replies.map((message) => <AgentConversationMessage key={message.id} message={message}
        incomplete={run.status !== "completed" && run.phase !== "answer"} onOpenLink={openLink}
        onOpenMessage={(id) => void openMessage(id)} />)}
      <AgentRunOutcome run={run} onOpenArtifact={openArtifact} onOpenExtension={onOpenExtension} />
    </div>;
  }

  const tasks = mergeTaskPages(archive?.tasks, snapshot?.tasks);
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const messagesById = new Map(visibleHistory?.messages.map((message) => [message.id, message]));
  const turns = groupMessages(visibleHistory?.messages);
  const topicsByMessage = new Map<string, BackgroundTask>();
  for (const task of tasks) {
    if (task.sourceMessageId && (task.topicReplyCount ?? 0) > 0) {
      topicsByMessage.set(task.sourceMessageId, task);
    }
  }
  const mainMessageActions = {
    onOpenLink: openLink,
    onOpenMessage: (id: string) => void openMessage(id),
    onQuote: pending ? undefined : quoteMessage,
  };
  function renderMainMessage(message: Message, run: Run, incomplete: boolean, referenceable = true) {
    const topic = topicsByMessage.get(message.id);
    const associatedTask = run.taskId ? tasksById.get(run.taskId) : undefined;
    const existingTopic = topic ?? ((associatedTask?.topicReplyCount ?? 0) > 0 ? associatedTask : undefined);
    return <AgentConversationMessage key={message.id} message={message} incomplete={incomplete}
      {...mainMessageActions} focused={jumpTarget?.id === message.id} referenceable={referenceable}
      topicAction={pending || restarting ? undefined : existingTopic
        ? { label: "回复话题", onClick: () => openTopic(existingTopic.id) }
        : { label: "创建话题", onClick: () => showTopic({ kind: "draft", anchor: message }) }}
      topicLink={topic && <Button variant="text" size="small" className="agent-topic-link"
        onClick={() => openTopic(topic.id)}>{topic.topicReplyCount} 条话题回复</Button>} />;
  }
  const topicTurns = groupMessages(discussion?.messages);
  const topicTasks = mergeTaskPages(discussion?.tasks, snapshot?.tasks?.filter(({ topicId }) => topicId === openedTopicId))
    .filter(({ topicId }) => openedTopicId && topicId === openedTopicId);
  const timeline: { key: string; at: number; content: ReactNode }[] = [];
  for (const run of visibleHistory?.runs ?? []) {
    const runId = run.id;
    const { prompts, replies } = run.topicId ? { prompts: [], replies: [] } : turns.get(runId) ?? { prompts: [], replies: [] };
    const start = run.createdAt ?? prompts[0]?.createdAt ?? 0;
    const taskId = run.backgroundTaskId ?? run.taskId;
    const task = taskId ? tasksById.get(taskId) : undefined;
    const showTaskLink = taskId && !run.topicId && (run.backgroundTaskId || (task && task.mode !== "foreground"));
    const taskTitle = task?.title.trim();
    const taskLabel = taskTitle && !prompts.some(({ text }) => text.trim() === taskTitle)
      ? `任务 · ${taskTitle}`
      : "查看任务";
    if (prompts.length) timeline.push({ key: runId, at: start, content: <>
      {showTaskLink && <Button variant="text" size="small" className="agent-turn-task"
        onClick={() => openTasks(taskId)} title={taskLabel}><span>{taskLabel}</span></Button>}
      {prompts.map((message) => renderMainMessage(message, run, false))}
    </> });
    if (!run.topicId && !run.backgroundTaskId && (replies.length || prompts.length)) {
      const replyAt = replies.at(-1)?.createdAt ?? run.updatedAt ?? start;
      timeline.push({ key: `${runId}-reply`, at: replyAt, content: <div className="agent-reply">
        <AgentRunProgress run={run} onOpenLink={openLink} />
        {replies.map((message) => renderMainMessage(message, run, run.status !== "completed" && run.phase !== "answer", run.status !== "running"))}
        <AgentRunOutcome run={run} onOpenArtifact={openArtifact} onOpenExtension={onOpenExtension} />
      </div> });
    }
    if (run?.restartAfter !== undefined) {
      const boundary = new Date(run.restartAfter);
      timeline.push({ key: `${runId}-restart`, at: run.restartAfter, content: <div className="agent-restart-divider" role="separator"
        aria-label={`重新开始 · ${boundary.toLocaleString("zh-CN")}`}>
        <span>重新开始 · <time dateTime={boundary.toISOString()} title={boundary.toLocaleString("zh-CN")}>
          {restartTime.format(boundary)}
        </time></span>
      </div> });
    }
  }
  const earliest = visibleHistory?.hasEarlier ? visibleHistory.runs[0]?.createdAt ?? 0 : 0;
  for (const task of (archive ? archive.tasks ?? [] : tasks)) {
    if (task.mode === "foreground" || task.topicId) continue;
    if (task.createdAt >= earliest) timeline.push({
      key: task.id, at: task.createdAt, content: <button type="button" className="agent-task-reference agent-task-start"
        onClick={() => openTasks(task.id)}>
        <span><span className="agent-task-source">{task.scheduleId ? "定时任务" : "后台任务"}</span><strong>{task.title}</strong></span>
        <AgentTaskStatus status={task.status} />
        <TaskArrow />
      </button>,
    });
    const sourceMessage = task.sourceMessageId ? messagesById.get(task.sourceMessageId)
      : task.sourceRunId ? turns.get(task.sourceRunId)?.prompts[0] : undefined;
    const sourceId = task.sourceMessageId ?? sourceMessage?.id;
    const source: MessageReference | undefined = sourceId ? { id: sourceId, role: sourceMessage?.role ?? "user",
      excerpt: sourceMessage?.text || task.text || task.title } : undefined;
    const attempts = [...(task.previousAttempts ?? []), task];
    for (const attempt of attempts) {
      if (attempt.finishedAt === undefined || attempt.finishedAt < earliest) continue;
      timeline.push({
        key: `${task.id}-${attempt.runId ?? attempt.finishedAt}`, at: attempt.finishedAt,
        content: <AgentTaskReceipt task={task} attempt={attempt} source={source} onOpen={() => openTasks(task.id)} onOpenArtifact={openArtifact}
          onOpenLink={openLink} onOpenMessage={(id) => void openMessage(id)} onOpenExtension={onOpenExtension} />,
      });
    }
  }
  timeline.sort((a, b) => a.at - b.at);

  function selectWorkbenchTab(tab: "tasks" | "topics") {
    ++anchorRequest.current;
    setSentRunId(undefined);
    setArtifact(undefined);
    setTrail([{ section: tab }]);
  }

  function toggleWorkbench() {
    ++anchorRequest.current;
    setSentRunId(undefined);
    const next = memoryOpen || !layout.open;
    setMemoryOpen(false);
    showWorkbench(next, true);
    if (!next) workbenchToggle.current?.focus({ preventScroll: true });
  }

  function backInWorkbench() {
    ++anchorRequest.current;
    setSentRunId(undefined);
    if (artifact) {
      const origin = previewOrigin.current;
      previewOrigin.current = null;
      setArtifact(undefined);
      if (origin?.openedFromChat) showWorkbench(false);
      requestAnimationFrame(() => { if (origin?.element?.isConnected) origin.element.focus({ preventScroll: true }); });
    } else if (trail.length > 1) {
      setJumpTarget(undefined);
      setTopicError("");
      setTrail((previous) => previous.slice(0, -1));
    } else toggleWorkbench();
  }

  function back() {
    ++anchorRequest.current;
    setSentRunId(undefined);
    if (memoryOpen) setMemoryOpen(false);
    else if (archive) followLatest();
    else onBack();
  }

  function renderComposer(isTopic: boolean) {
    const showStop = Boolean(active && (isTopic ? activeTopic : !runningTopicId));
    return <AgentComposer key={isTopic ? topicDraftKey : "main"} composer={isTopic ? topicComposer : composer}
      draft={isTopic ? draft : mainDraft} onDraftChange={isTopic ? onTopicDraftChange : onMainDraftChange}
      label={isTopic ? "话题回复" : "消息"} placeholder={isTopic ? (draftAnchor ? "写下第一条回复…" : "回复话题…") : "输入消息…"}
      pending={pending} available={available && (!isTopic || !openedTopicId || Boolean(discussion))}
      notice={!isTopic || layout.compact ? error : undefined} showStop={showStop}
      recipient={isTopic ? topicTitle || "新话题" : undefined}
      onSubmit={(submission) => submit(submission, false, isTopic ? currentTopic : undefined)}
      onOpenTask={openTasks} onOpenMessage={(id) => void openMessage(id)}
      leadingAction={!isTopic && hasCurrentMessages && (
        <Tooltip className="agent-composer-restart" placement="up"
          content="接下来的回答从这里开始，旧消息和记忆都保留。"
          renderAnchor={(props) => (
            <Button {...props} variant="text" disabled={!canRestart} aria-busy={restarting}
              onClick={() => void restart()}>重新开始</Button>
          )} />
      )} runActions={<>
        {runningTopicId && !(isTopic && activeTopic) && <Button variant="text"
          onClick={() => openTopic(runningTopicId)}>查看正在回复的话题</Button>}
        {showStop && <Button variant="text" disabled={moving || stopping || submitting} aria-busy={moving}
          onClick={() => void moveToBackground()}>在后台继续</Button>}
        {showStop && <Button variant="filled" iconOnly disabled={stopping || moving}
            aria-label={stopping ? "正在停止" : "停止"} title="停止" onClick={() => void stop()}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
              <rect x="4" y="4" width="8" height="8" rx="1.5" />
            </svg>
          </Button>}
      </>} />;
  }

  return <main className="launcher agent-view" onKeyDown={(event) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.repeat || event.defaultPrevented
      || event.currentTarget.querySelector("[data-tooltip-visible]")) return;
    event.preventDefault();
    if (layout.open && !memoryOpen) backInWorkbench();
    else back();
  }}>
    <ExtensionViewHeader title="Agent" onBack={back}>
      <div className="agent-header-actions">
        <Button variant="text" aria-pressed={memoryOpen} disabled={restarting} onClick={() => {
          ++anchorRequest.current;
          setSentRunId(undefined);
          setMemoryOpen(!memoryOpen);
        }}>记忆</Button>
        <Button variant="text" onClick={() => void invoke("show_settings", { page: "agent" }).catch((failure) => setError(displayError(failure)))}>Agent 设置</Button>
        <Tooltip content={layout.open && !memoryOpen ? "收起工作台" : "展开工作台"} renderAnchor={(props) =>
          <Button {...props} ref={workbenchToggle} className="agent-workbench-toggle" variant="text"
            aria-label="工作台" aria-expanded={layout.open && !memoryOpen} aria-controls={workbenchId} onClick={toggleWorkbench}>
            <WorkbenchIcon />工作台
          </Button>} />
      </div>
    </ExtensionViewHeader>
    {memoryOpen && <AgentMemory entries={snapshot?.memory} active={pending || Boolean(active)} onRefresh={refresh}
      onOpenMessage={(id) => void openMessage(id)} />}
    <div className="agent-workspace" data-compact={layout.compact} ref={layout.container} hidden={memoryOpen}>
      <div className="agent-main-chat" inert={layout.compact && layout.open}>
        <div className="agent-conversation">
          <div className="agent-history" ref={history} role="region" aria-label="对话记录" tabIndex={0} onScroll={(event) => {
            const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
            pinned.current = scrollHeight - scrollTop - clientHeight < 52;
            setShowLatest(!pinned.current);
          }}>
            <div className="agent-history-inner">
              {visibleHistory?.hasEarlier && <Button variant="text" className="agent-earlier" disabled={loadingEarlier || restarting}
                onClick={() => void loadEarlier()}>{loadingEarlier ? "正在读取…" : "查看更早的消息"}</Button>}
              {timeline.length === 0 && (!snapshot && !error ? <AgentLoading label="正在读取对话…" /> : <div className="agent-empty">
                <AgentGlyph size={26} />
                <h2>{snapshot ? "有什么想问的？" : "Agent 暂不可用"}</h2>
                {snapshot && <p>输入问题，也可以拖入文件或粘贴图片。</p>}
                {!snapshot && error && <Button variant="text" onClick={() => {
                  setError("");
                  void refresh().catch((failure) => setError(displayError(failure)));
                }}>重试</Button>}
              </div>)}
              {timeline.map(({ key, content }) => <div key={key} className="agent-turn">{content}</div>)}
            </div>
          </div>
          {archive
            ? <Button variant="glass" size="small" className="agent-latest" onClick={followLatest}>回到最新</Button>
            : showLatest && timeline.length > 0 && <Button variant="glass" size="large" iconOnly className="agent-latest"
            aria-label="回到底部" title="回到底部" onClick={followLatest}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
              stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 3.25v9.5m-4-4 4 4 4-4" />
            </svg>
          </Button>}
        </div>
        {renderComposer(false)}
      </div>
      <AgentWorkbench layout={layout} id={workbenchId} tab={section === "tasks" ? "tasks" : "topics"} onTab={selectWorkbenchTab}
        detailTitle={artifact ? "成果预览" : selectedTaskId ? "任务详情" : draftAnchor ? "创建话题" : topicTitle || "话题"}
        detailMeta={!artifact && openedTopicId && topicSummary?.topicReplyCount ? `${topicSummary.topicReplyCount} 条回复` : undefined}
        onBack={artifact || trail.length > 1 ? backInWorkbench : undefined}>
        <div className="agent-workbench-content" hidden={Boolean(artifact)}>
          {currentTopic ? <>
            <div className="agent-conversation">
              <div key={topicDraftKey} className="agent-history" ref={topicHistory} role="region" aria-label={draftAnchor ? "话题草稿" : "话题讨论"} tabIndex={0}
                onScroll={(event) => {
                  const area = event.currentTarget;
                  if (!area.clientHeight || !topicDraftKey) return;
                  topicPinned.current = area.scrollHeight - area.scrollTop - area.clientHeight < 52;
                  if (topicPinned.current) topicPositions.current.delete(topicDraftKey);
                  else topicPositions.current.set(topicDraftKey, area.scrollTop);
                  setShowTopicLatest(!topicPinned.current);
                }}>
                <div className="agent-history-inner">
                  {topicAnchor && <div className="agent-topic-source">
                    <div><span>{topicAnchor.role === "user" ? "你的原消息" : "Agent 的原消息"}</span>
                      <Button variant="text" size="small" onClick={() => void openMessage(topicAnchor.id)}>查看原消息</Button>
                    </div>
                    <p>{topicAnchor.text || topicAnchor.attachments?.map(({ name }) => name).join("、")}</p>
                  </div>}
                  {topicError && <div className="agent-topic-error" role="alert">
                    {topicError} <Button variant="text" onClick={() => setTopicLoad((current) => current + 1)}>重试</Button>
                  </div>}
                  {openedTopicId && !discussion && !topicError && <AgentLoading label="正在读取话题…" />}
                  {discussion?.runs.map((run) => {
                    const { prompts, replies } = topicTurns.get(run.id) ?? { prompts: [], replies: [] };
                    const render = (message: Message) => <AgentConversationMessage key={message.id} message={message}
                      incomplete={message.role === "assistant" && run.status !== "completed" && run.phase !== "answer"}
                      onOpenLink={openLink} onOpenMessage={(id) => void openMessage(id)}
                      onQuote={pending ? undefined : (selected) => quoteMessage(selected, true)} focused={jumpTarget?.id === message.id}
                      referenceable={message.role === "user" || run.status !== "running"} />;
                    return <div className="agent-turn" key={run.id}>
                      {prompts.map(render)}
                      <div className="agent-reply">
                        <AgentRunProgress run={run} onOpenLink={openLink} />
                        {replies.filter(({ text, attachments }) => text || attachments?.length).map(render)}
                        <AgentRunOutcome run={run} onOpenArtifact={openArtifact} onOpenExtension={onOpenExtension} />
                        {topicTasks.filter(({ sourceRunId }) => sourceRunId === run.id).map((task) =>
                          <button key={task.id} type="button" className="agent-task-reference agent-topic-task" onClick={() => openTasks(task.id)}>
                            <span><span className="agent-task-source">后台任务</span><strong>{task.title}</strong></span>
                            <AgentTaskStatus status={task.status} />
                            <TaskArrow />
                          </button>)}
                      </div>
                    </div>;
                  })}
                </div>
              </div>
              {showTopicLatest && <Button variant="glass" size="small" className="agent-latest" onClick={() => {
                topicPinned.current = true;
                if (topicDraftKey) topicPositions.current.delete(topicDraftKey);
                setShowTopicLatest(false);
                if (topicHistory.current) topicHistory.current.scrollTop = topicHistory.current.scrollHeight;
              }}>回到最新回复</Button>}
            </div>
            {renderComposer(true)}
          </> : !snapshot ? (error ? <div className="agent-empty" role="alert">
            {error} <Button variant="text" onClick={() => void refresh().catch((failure) => setError(displayError(failure)))}>重试</Button>
          </div> : <AgentLoading label="正在读取工作台…" />) : <AgentTasks section={section === "tasks" ? "tasks" : "topics"} tasks={tasks} schedules={snapshot?.schedules ?? []}
            selectedTaskId={selectedTaskId} onSelectTask={openTasks} onRefresh={refresh} renderRun={renderTaskRun}
            onContinue={stageTask} onOpenTopic={openTopic} onOpenMessage={(id) => void openMessage(id)}
            onLoadEarlier={beforeTaskId ? loadEarlierTasks : undefined} />}
        </div>
        {artifact && <AgentArtifactPreview key={artifact.id} artifact={artifact} onOpenLink={openLink} />}
      </AgentWorkbench>
    </div>
  </main>;
}
