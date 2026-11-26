import { invoke } from "@tauri-apps/api/core";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { BackgroundTask, BackgroundTaskDetail, TaskSchedule, TaskScheduleInput } from "../../packages/agent/protocol.ts";
import { Button, CapsuleSelect, ConfirmModal } from "../../packages/ui/index.js";
import { AgentLoading } from "./AgentLoading";
import "../../packages/ui/modal.css";

const taskStates: Record<BackgroundTask["status"], string> = {
  queued: "等待开始",
  running: "正在处理",
  completed: "已完成",
  stopped: "已停止",
  failed: "未完成",
  interrupted: "已中断",
};

const cadenceNames: Record<TaskSchedule["cadence"], string> = { once: "一次", daily: "每天", weekly: "每周" };

function taskTime(at: number, timeZone?: string) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone,
  }).format(at);
}

function localDateTime(at: number) {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function AgentTaskStatus({ status, mode }: Pick<BackgroundTask, "status" | "mode">) {
  const label = mode === "foreground" && (status === "queued" || status === "completed") ? "可继续" : taskStates[status];
  return <span className="agent-task-status" data-status={status}>{label}</span>;
}

function TaskDetailView({ taskId, task: knownTask, change, renderRun, onContinue, onOpenMessage }: {
  taskId: string;
  task?: BackgroundTask;
  change(command: string): Promise<void>;
  renderRun(detail: BackgroundTaskDetail): ReactNode;
  onContinue(task: BackgroundTask): void;
  onOpenMessage(id: string): void;
}) {
  const [detail, setDetail] = useState<BackgroundTaskDetail>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const task = knownTask ?? detail?.task;
  const { runId, status, updatedAt } = task ?? {};
  useEffect(() => {
    let mounted = true;
    let reading = false;
    const load = async () => {
      if (reading) return;
      reading = true;
      try {
        const current = await invoke<BackgroundTaskDetail>("agent_task_detail", { taskId });
        if (mounted) {
          setDetail(current);
          setError("");
        }
      } catch (failure) {
        if (mounted) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        reading = false;
      }
    };
    void load();
    const poll = status === "running" ? window.setInterval(() => void load(), 850) : undefined;
    return () => {
      mounted = false;
      window.clearInterval(poll);
    };
  }, [taskId, runId, status, updatedAt]);

  async function action(command: string) {
    if (pending) return;
    setPending(true);
    try { await change(command); }
    finally { setPending(false); }
  }
  if (!task) return error ? <p className="agent-error" role="alert">{error}</p> : <AgentLoading label="正在读取任务…" />;
  const canStop = task.mode !== "foreground" && (status === "queued" || status === "running");
  const canRetry = task.mode !== "foreground" && (status === "failed" || status === "interrupted" || status === "stopped");
  const description = detail?.task.text ?? task.text;
  const sourceMessageId = detail?.task.sourceMessageId ?? task.sourceMessageId;
  const related = [...(detail?.relatedMessages ?? [])].filter(({ id }) => id !== sourceMessageId)
    .sort((a, b) => a.createdAt - b.createdAt);
  return <article className="agent-task-detail">
    <header className="agent-task-detail-heading">
      <div>
        <h2>{task.title}</h2>
        <div className="agent-task-meta">
          <AgentTaskStatus status={task.status} mode={task.mode} />
          <time dateTime={new Date(task.createdAt).toISOString()}>{taskTime(task.createdAt)}</time>
          {task.scheduleId && <span>定时触发</span>}
        </div>
      </div>
      <div className="agent-task-actions">
        <Button variant="capsule" onClick={() => onContinue(task)}>继续这个任务</Button>
        {canStop && <Button variant="text" disabled={pending}
          onClick={() => void action("agent_task_stop")}>停止</Button>}
        {canRetry && <Button variant="text" disabled={pending}
          onClick={() => void action("agent_task_retry")}>重试任务</Button>}
      </div>
    </header>
    {description && <p className="agent-task-description">{description}</p>}
    {sourceMessageId && <Button className="agent-task-back" variant="text" onClick={() => onOpenMessage(sourceMessageId)}>
      查看原消息
    </Button>}
    {error && <p className="agent-error" role="alert">{error}</p>}
    {detail?.run?.id && detail.run.id === runId && renderRun(detail)}
    {!detail && !error && runId && <AgentLoading label="正在读取任务…" />}
    {related.length > 0 && <section className="agent-task-related" aria-label="相关对话">
      <h3>相关对话</h3>
      <ul className="agent-task-list">
        {related.map((message) => <li key={message.id}>
          <button type="button" className="agent-task-row" onClick={() => onOpenMessage(message.id)}>
            <span className="agent-task-row-copy">
              <strong className="agent-task-source">{message.text || message.attachments.map(({ name }) => name).join("、") || "消息"}</strong>
              <span className="agent-task-meta">
                <span>{message.role === "user" ? "你" : "Agent"}</span>
                <time dateTime={new Date(message.createdAt).toISOString()}>{taskTime(message.createdAt)}</time>
              </span>
            </span>
            <TaskArrow />
          </button>
        </li>)}
      </ul>
    </section>}
  </article>;
}

function ScheduleEditor({ schedule, pending, onSave, onCancel }: {
  schedule?: TaskSchedule;
  pending: boolean;
  onSave(request: TaskScheduleInput): void;
  onCancel(): void;
}) {
  const formId = useId();
  const [title, setTitle] = useState(schedule?.title ?? "");
  const [text, setText] = useState(schedule?.text ?? "");
  const [cadence, setCadence] = useState<TaskSchedule["cadence"]>(schedule?.cadence ?? "once");
  const [starts, setStarts] = useState(() => localDateTime(schedule?.startsAt ?? Date.now() + 5 * 60_000));
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const unchangedStart = schedule && starts === localDateTime(schedule.startsAt) ? schedule : undefined;
  const selectedTimeZone = unchangedStart?.timeZone ?? timeZone;
  const changedZone = selectedTimeZone !== timeZone;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const startsAt = unchangedStart?.startsAt ?? new Date(starts).getTime();
    if (!Number.isFinite(startsAt) || !title.trim() || !text.trim() || pending) return;
    onSave({ title: title.trim(), text: text.trim(), startsAt, timeZone: selectedTimeZone, cadence });
  }

  return <form className="agent-schedule-editor" onSubmit={submit}>
    <h3>{schedule ? "编辑定时任务" : "新建定时任务"}</h3>
    <label htmlFor={formId + "-title"}>任务名称</label>
    <input id={formId + "-title"} value={title} required maxLength={100} disabled={pending}
      autoFocus placeholder="例如，整理本周资料" onChange={(event) => setTitle(event.target.value)} />
    <label htmlFor={formId + "-text"}>要做什么</label>
    <textarea id={formId + "-text"} value={text} required rows={4} disabled={pending}
      placeholder="写下希望 Agent 到时完成的事…" onChange={(event) => setText(event.target.value)} />
    <div className="agent-schedule-fields">
      <div>
        <label htmlFor={formId + "-starts"}>开始时间</label>
        <input id={formId + "-starts"} type="datetime-local" value={starts} required disabled={pending}
          onChange={(event) => setStarts(event.target.value)} />
      </div>
      <div>
        <label htmlFor={formId + "-cadence"}>重复</label>
        <CapsuleSelect id={formId + "-cadence"} variant="compact" value={cadence} disabled={pending}
          selectedLabel={cadenceNames[cadence]}
          onChange={(event) => setCadence(event.target.value as TaskSchedule["cadence"])}>
          {Object.entries(cadenceNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </CapsuleSelect>
      </div>
    </div>
    <p className="agent-task-meta">{timeZone}{changedZone && ` · 重复时间按 ${selectedTimeZone}`}</p>
    <footer className="agent-task-actions">
      <Button variant="text" disabled={pending} onClick={onCancel}>取消</Button>
      <Button variant="filled" type="submit" disabled={pending || !title.trim() || !text.trim() || !starts}>
        {schedule ? "保存" : "添加"}
      </Button>
    </footer>
  </form>;
}

export function AgentTasks({ tasks, schedules, selectedTaskId, onSelectTask, onRefresh, renderRun, onLoadEarlier, onContinue, onOpenTopic, onOpenMessage }: {
  tasks: BackgroundTask[];
  schedules: TaskSchedule[];
  selectedTaskId?: string;
  onSelectTask(id?: string): void;
  onRefresh(): Promise<void>;
  renderRun(detail: BackgroundTaskDetail): ReactNode;
  onLoadEarlier?: () => Promise<void>;
  onContinue(task: BackgroundTask): void;
  onOpenTopic(id: string): void;
  onOpenMessage(id: string): void;
}) {
  const [section, setSection] = useState<"tasks" | "schedules" | "topics">("tasks");
  const [editing, setEditing] = useState<TaskSchedule | "new">();
  const [deleting, setDeleting] = useState<TaskSchedule>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const selectedTask = tasks.find(({ id }) => id === selectedTaskId);
  const newest = tasks.filter((task) => !task.discussionOnly).sort((a, b) => b.updatedAt - a.updatedAt);
  const topics = tasks.filter((task) => task.discussionOnly || (task.topicReplyCount ?? 0) > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const inProgress = (task: BackgroundTask) => task.status === "running" || task.mode !== "foreground" && task.status === "queued";
  const groups = [
    { label: "进行中", tasks: newest.filter(inProgress) },
    { label: "任务记录", tasks: newest.filter((task) => !inProgress(task)) },
  ];

  async function loadEarlier() {
    if (!onLoadEarlier || busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    try { await onLoadEarlier(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function change(command: string, args: Record<string, unknown>, after?: () => void) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    try {
      await invoke(command, args);
      after?.();
      await onRefresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function openEditor(schedule: TaskSchedule | "new") {
    setError("");
    requestId.current = crypto.randomUUID();
    setEditing(schedule);
  }

  function show(next: typeof section) {
    setError("");
    setEditing(undefined);
    setSection(next);
    onSelectTask(undefined);
  }

  return <section className="agent-task-center" aria-label="任务">
    <div className="agent-task-center-inner">
      <nav className="agent-task-nav" aria-label="任务视图">
        <Button variant={section === "tasks" ? "capsule" : "text"} aria-pressed={section === "tasks"}
          disabled={pending} onClick={() => show("tasks")}>全部任务</Button>
        <Button variant={section === "schedules" ? "capsule" : "text"} aria-pressed={section === "schedules"}
          disabled={pending} onClick={() => show("schedules")}>定时任务</Button>
        <Button variant={section === "topics" ? "capsule" : "text"} aria-pressed={section === "topics"}
          disabled={pending} onClick={() => show("topics")}>话题</Button>
        {section === "schedules" && !editing && <Button variant="text" className="agent-schedule-add"
          disabled={pending} onClick={() => openEditor("new")}>新建</Button>}
      </nav>
      {error && !deleting && <p className="agent-error" role="alert">{error}</p>}
      {section === "tasks" && (selectedTaskId
        ? <>
          <Button variant="text" className="agent-task-back" onClick={() => onSelectTask(undefined)}>返回任务</Button>
          <TaskDetailView key={selectedTaskId} taskId={selectedTaskId} task={selectedTask} renderRun={renderRun}
            onContinue={onContinue} onOpenMessage={onOpenMessage}
            change={(command) => change(command, { taskId: selectedTaskId })} />
        </>
        : newest.length === 0
          ? <p className="agent-task-empty">还没有任务。Agent 开始处理的工作会显示在这里。</p>
          : <>
            {groups.map((group) => group.tasks.length > 0 && <section className="agent-task-group" key={group.label}>
              <h3>{group.label}</h3>
              <ul className="agent-task-list">
              {group.tasks.map((task) => <li key={task.id}>
                <button type="button" className="agent-task-row" onClick={() => onSelectTask(task.id)}>
                  <span className="agent-task-row-copy">
                    <strong>{task.title}</strong>
                    <span className="agent-task-meta">
                      <span>{task.mode === "foreground" ? "前台处理" : task.scheduleId ? "定时触发" : "后台处理"}</span>
                      <time dateTime={new Date(task.updatedAt).toISOString()}>{taskTime(task.updatedAt)}</time>
                    </span>
                  </span>
                  <AgentTaskStatus status={task.status} mode={task.mode} />
                  <TaskArrow />
                </button>
              </li>)}
              </ul>
            </section>)}
          </>)}
      {section === "tasks" && !selectedTaskId && onLoadEarlier &&
        <Button variant="text" className="agent-task-earlier" disabled={pending}
          onClick={() => void loadEarlier()}>{pending ? "正在读取…" : "更早的任务"}</Button>}
      {section === "topics" && <>
        {topics.length === 0
          ? <p className="agent-task-empty">还没有话题。可以在消息下选择「围绕这条继续」。</p>
          : <ul className="agent-task-list">
            {topics.map((topic) => <li key={topic.id}>
              <button type="button" className="agent-task-row" onClick={() => onOpenTopic(topic.id)}>
                <span className="agent-task-row-copy">
                  <strong>{topic.title}</strong>
                  <span className="agent-task-meta">{topic.topicReplyCount ?? 0} 条话题回复</span>
                </span>
                <TaskArrow />
              </button>
            </li>)}
          </ul>}
        {onLoadEarlier && <Button variant="text" className="agent-task-earlier" disabled={pending}
          onClick={() => void loadEarlier()}>{pending ? "正在读取…" : "查看更多"}</Button>}
      </>}
      {section === "schedules" && (editing
        ? <ScheduleEditor key={editing === "new" ? "new" : editing.id} pending={pending}
          schedule={editing === "new" ? undefined : editing}
          onCancel={() => setEditing(undefined)}
          onSave={(request) => void (editing === "new"
            ? change("agent_schedule_create", { request: { ...request, requestId: requestId.current } }, () => setEditing(undefined))
            : change("agent_schedule_update", { scheduleId: editing.id, request }, () => setEditing(undefined)))} />
        : schedules.length === 0
          ? <p className="agent-task-empty">添加一个时间，Agent 到点开始处理，完成后会在对话里给你结果。</p>
          : <ul className="agent-task-list">
            {schedules.map((schedule) => <li key={schedule.id} className="agent-schedule-row">
              <div className="agent-task-row-copy">
                <strong>{schedule.title}</strong>
                <span className="agent-task-meta">
                  <span>{cadenceNames[schedule.cadence]}</span>
                  {schedule.enabled && schedule.nextAt !== undefined
                    ? <time dateTime={new Date(schedule.nextAt).toISOString()}>
                      下次 {taskTime(schedule.nextAt, schedule.timeZone)}
                    </time>
                    : <span>已停用</span>}
                  <span>{schedule.timeZone}</span>
                </span>
              </div>
              <div className="agent-task-actions">
                <Button variant="text" size="small" disabled={pending} onClick={() => openEditor(schedule)}>编辑</Button>
                <Button variant="text" size="small" disabled={pending}
                  onClick={() => void change("agent_schedule_set_enabled", {
                    scheduleId: schedule.id, enabled: !schedule.enabled,
                  })}>{schedule.enabled ? "暂停" : "启用"}</Button>
                <Button variant="text" size="small" disabled={pending} onClick={() => {
                  setError("");
                  setDeleting(schedule);
                }}>删除</Button>
              </div>
            </li>)}
          </ul>)}
      <ConfirmModal open={Boolean(deleting)} title="删除定时任务" description={deleting?.title}
        confirmLabel="删除" cancelLabel="取消" busy={pending}
        onCancel={() => {
          setError("");
          setDeleting(undefined);
        }}
        onConfirm={() => {
          if (deleting) void change("agent_schedule_delete", { scheduleId: deleting.id }, () => setDeleting(undefined));
        }}>
        {deleting && error && <p className="agent-error" role="alert">{error}</p>}
      </ConfirmModal>
    </div>
  </section>;
}

export function TaskArrow() {
  return <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none"
    stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="m4.5 2.75 3.25 3.25-3.25 3.25" />
  </svg>;
}
