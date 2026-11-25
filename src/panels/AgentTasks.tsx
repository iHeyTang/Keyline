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

export function AgentTaskStatus({ status }: { status: BackgroundTask["status"] }) {
  return <span className="agent-task-status" data-status={status}>{taskStates[status]}</span>;
}

function TaskDetailView({ task, change, renderRun }: {
  task: BackgroundTask;
  change(command: string): Promise<void>;
  renderRun(detail: BackgroundTaskDetail): ReactNode;
}) {
  const [detail, setDetail] = useState<BackgroundTaskDetail>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const { id, runId, status } = task;
  useEffect(() => {
    let mounted = true;
    let reading = false;
    const load = async () => {
      if (reading) return;
      reading = true;
      try {
        const current = await invoke<BackgroundTaskDetail>("agent_task_detail", { taskId: id });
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
  }, [id, runId, status]);

  async function action(command: string) {
    if (pending) return;
    setPending(true);
    try { await change(command); }
    finally { setPending(false); }
  }
  const canStop = status === "queued" || status === "running";
  const canRetry = status === "failed" || status === "interrupted" || status === "stopped";
  const description = detail?.task.text ?? task.text;
  return <article className="agent-task-detail">
    <header className="agent-task-detail-heading">
      <div>
        <h2>{task.title}</h2>
        <div className="agent-task-meta">
          <AgentTaskStatus status={status} />
          <time dateTime={new Date(task.createdAt).toISOString()}>{taskTime(task.createdAt)}</time>
          {task.scheduleId && <span>定时触发</span>}
        </div>
      </div>
      {canStop && <Button variant="capsule" disabled={pending}
        onClick={() => void action("agent_task_stop")}>停止</Button>}
      {canRetry && <Button variant="capsule" disabled={pending}
        onClick={() => void action("agent_task_retry")}>重试任务</Button>}
    </header>
    {description && <p className="agent-task-description">{description}</p>}
    {error && <p className="agent-error" role="alert">{error}</p>}
    {detail?.run?.id && detail.run.id === runId && renderRun(detail)}
    {!detail && !error && runId && <AgentLoading label="正在读取任务…" />}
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

export function AgentTasks({ tasks, schedules, selectedTaskId, onSelectTask, onRefresh, renderRun, onLoadEarlier }: {
  tasks: BackgroundTask[];
  schedules: TaskSchedule[];
  selectedTaskId?: string;
  onSelectTask(id?: string): void;
  onRefresh(): Promise<void>;
  renderRun(detail: BackgroundTaskDetail): ReactNode;
  onLoadEarlier?: () => Promise<void>;
}) {
  const [section, setSection] = useState<"tasks" | "schedules">("tasks");
  const [editing, setEditing] = useState<TaskSchedule | "new">();
  const [deleting, setDeleting] = useState<TaskSchedule>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const selectedTask = tasks.find(({ id }) => id === selectedTaskId);
  const newest = [...tasks].sort((a, b) => b.createdAt - a.createdAt);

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

  return <section className="agent-task-center" aria-label="后台任务">
    <div className="agent-task-center-inner">
      <nav className="agent-task-nav" aria-label="后台任务视图">
        <Button variant={section === "tasks" ? "capsule" : "text"} aria-pressed={section === "tasks"}
          disabled={pending} onClick={() => show("tasks")}>任务记录</Button>
        <Button variant={section === "schedules" ? "capsule" : "text"} aria-pressed={section === "schedules"}
          disabled={pending} onClick={() => show("schedules")}>定时任务</Button>
        {section === "schedules" && !editing && <Button variant="text" className="agent-schedule-add"
          disabled={pending} onClick={() => openEditor("new")}>新建</Button>}
      </nav>
      {error && !deleting && <p className="agent-error" role="alert">{error}</p>}
      {section === "tasks" && (selectedTask
        ? <>
          <Button variant="text" className="agent-task-back" onClick={() => onSelectTask(undefined)}>返回任务记录</Button>
          <TaskDetailView key={selectedTask.id} task={selectedTask} renderRun={renderRun}
            change={(command) => change(command, { taskId: selectedTask.id })} />
        </>
        : newest.length === 0
          ? <p className="agent-task-empty">还没有后台任务。发消息时可以选择「在后台处理」，完成后结果会发到对话里。</p>
          : <>
            <ul className="agent-task-list">
              {newest.map((task) => <li key={task.id}>
                <button type="button" className="agent-task-row" onClick={() => onSelectTask(task.id)}>
                  <span className="agent-task-row-copy">
                    <strong>{task.title}</strong>
                    <span className="agent-task-meta">
                      {task.scheduleId && <span>定时触发</span>}
                      <time dateTime={new Date(task.createdAt).toISOString()}>{taskTime(task.createdAt)}</time>
                    </span>
                  </span>
                  <AgentTaskStatus status={task.status} />
                  <TaskArrow />
                </button>
              </li>)}
            </ul>
            {onLoadEarlier && <Button variant="text" className="agent-task-earlier" disabled={pending}
              onClick={() => void loadEarlier()}>{pending ? "正在读取…" : "更早的任务"}</Button>}
          </>)}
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
