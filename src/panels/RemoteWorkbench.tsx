import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type { MatterXray, Snapshot } from "../../packages/agent/protocol.ts";
import { deviceDisplayName, type CloudDeviceView } from "../shared/cloud-presentation";
import { formatDateTime, useI18n } from "../shared/i18n";
import type { WorkspaceBundle } from "./workspace-window-helpers";
import "./styles/remote-workbench.css";

type Bundle = Partial<WorkspaceBundle> & { workspaceOffline?: boolean; lastRecordAt?: number };
type Selection = { kind: "tasks" | "partners"; id?: string };
type Receipt = { queued?: boolean };
type Props = {
  device: CloudDeviceView;
  userId: string;
  serverUrl: string;
  onClose: () => void;
};

const date = (at?: number) => (at ? formatDateTime(at, { dateStyle: "medium", timeStyle: "short" }) : "");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** No local IDs, account-wide RPCs or write-through to the current workbench. */
export function RemoteWorkbench({ device, userId, serverUrl, onClose }: Props) {
  const { tr } = useI18n();
  const targetDeviceId = device.deviceId;
  const deviceName = deviceDisplayName(device);
  const rpc = useCallback(
    <T,>(method: string, args: Record<string, unknown> = {}) =>
      invoke<T>("agent_workspace_rpc", {
        method: "cloud_remote_workspace",
        args: { targetDeviceId, userId, serverUrl, method, args },
      }),
    [targetDeviceId, userId, serverUrl],
  );
  const [bundle, setBundle] = useState<Bundle>();
  const [org, setOrg] = useState("");
  // Keep the original workspace if the person at the host switches workspaces mid-draft.
  const initialOrg = useRef("");
  const [selected, setSelected] = useState<Selection>({ kind: "tasks" });
  const [detail, setDetail] = useState<{ key: string; snapshot?: Snapshot; xray?: MatterXray }>();
  const [readError, setReadError] = useState("");
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed?: boolean }>();
  const [revision, bump] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const retry = useRef<{ key: string; text: string; id: string } | undefined>(undefined);
  const thread = useRef<HTMLDivElement>(null);
  const key = [org, selected.kind, selected.id ?? ""].join("/");
  const draft = drafts[key] ?? "";
  const onSelect = (next: Selection) => {
    setSelected(next);
    setDetail(undefined);
    setFeedback(undefined);
  };
  const refresh = () => bump((v) => v + 1);
  const offline = bundle?.workspaceOffline ?? !device.online;
  const taskView = selected.kind === "tasks";
  const current = detail?.key === key ? detail : undefined;

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    async function load() {
      try {
        const workspace = org || initialOrg.current;
        const context = workspace ? { orgId: workspace } : {};
        const data = await rpc<Bundle>("channel_workspace_bundle", context);
        if (cancelled) return;
        if (!workspace && data.activeOrgId) initialOrg.current = data.activeOrgId;
        setBundle(data);
        if (selected.id) {
          const detailArgs = taskView ? { taskId: selected.id } : { channelId: selected.id };
          const res = await rpc<Snapshot | MatterXray>(taskView ? "matter_xray" : "snapshot", { ...context, ...detailArgs });
          if (cancelled) return;
          setDetail(taskView ? { key, xray: res as MatterXray } : { key, snapshot: res as Snapshot });
        }
        setReadError("");
      } catch (e) {
        if (!cancelled) setReadError(message(e));
      }
      if (!cancelled)
        timer = window.setTimeout(
          () => {
            if (document.visibilityState === "visible") void load();
          },
          selected.id ? 5000 : 15000,
        );
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    void load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [device.online, key, org, revision, rpc, selected.id, taskView]);

  useEffect(() => {
    if (selected.id && thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [selected.id, current?.snapshot?.messages?.length, current?.xray?.timeline?.length]);

  const send = async () => {
    const text = draft.trim();
    if (!bundle || !text || sending || readError) return;
    setSending(true);
    setFeedback(undefined);
    const requestId = retry.current?.key === key && retry.current.text === text ? retry.current.id : crypto.randomUUID();
    retry.current = { key, text, id: requestId };
    try {
      const method = taskView ? (selected.id ? "matter_instruct" : "matter_create") : "send";
      const receipt = await rpc<Receipt>(method, {
        ...(method === "matter_instruct" ? { instruction: text } : { text }),
        requestId,
        orgId: org || initialOrg.current || bundle.activeOrgId || undefined,
        ...(selected.id ? (taskView ? { taskId: selected.id } : { channelId: selected.id }) : {}),
      });
      if (!receipt) {
        throw new Error(tr("未收到确认，请刷新后检查。", "No confirmation. Refresh to check."));
      }
      retry.current = undefined;
      setDrafts((prev) => ({ ...prev, [key]: "" }));
      setFeedback({
        text: receipt.queued
          ? tr("已排队，等待「{name}」上线。", "Queued until {name} is online.", { name: deviceName })
          : tr("已发给「{name}」。", "Sent to {name}.", { name: deviceName }),
      });
      refresh();
    } catch (e) {
      setFeedback({ text: message(e), failed: true });
    } finally {
      setSending(false);
    }
  };
  const openWeb = async () => {
    try {
      const url = new URL("/app/", serverUrl);
      url.searchParams.set("device", targetDeviceId);
      await invoke("agent_runtime_open_url", { url: url.href });
    } catch (e) {
      setFeedback({ text: message(e), failed: true });
    }
  };
  const tasks = bundle?.matters ?? [];
  const partners = (bundle?.agents ?? [])
    .filter((a) => !a.archived)
    .flatMap((a) => {
      const channel = bundle?.channels?.find((c) => c.kind === "direct" && c.primaryAgentId === a.id);
      return channel ? [{ id: channel.id, name: a.name, label: a.roleTitle }] : [];
    });
  const title =
    selected.id &&
    (taskView
      ? current?.xray?.matter?.task?.title || tasks.find((m) => m.task.id === selected.id)?.task.title
      : partners.find((p) => p.id === selected.id)?.name);
  const connected = !!bundle && !readError;
  const needsSetup = !!bundle && !offline && !bundle.agents?.some((a) => !a.archived);
  const canCompose = !needsSetup && (taskView || !!selected.id);
  return (
    <Modal
      open
      title={deviceName}
      className="kl-remote-modal"
      onCancel={() => {
        if (!sending) onClose();
      }}
      actions={
        <>
          <Button size="small" variant="text" disabled={!bundle || sending} onClick={() => void openWeb()}>
            {tr("在网页打开", "Open in browser")}
          </Button>
          <Button variant="glass" size="small" disabled={sending} onClick={onClose}>
            {tr("关闭", "Close")}
          </Button>
        </>
      }
    >
      <section className="kl-remote">
        <div className="kl-remote-info">
          <span data-live={connected && !offline}>
            {!connected
              ? readError
                ? tr("连接中断", "Disconnected")
                : tr("连接中…", "Connecting…")
              : offline
                ? tr("离线", "Offline")
                : tr("在线", "Online")}
          </span>
          {connected && (
            <small>
              {offline
                ? bundle?.lastRecordAt
                  ? tr("记录截至 {date}", "Records as of {date}", { date: date(bundle.lastRecordAt) })
                  : tr("没有已保存的近期记录", "No saved records")
                : tr("任务和对话在这台电脑上执行", "Tasks and chats run on this computer")}
            </small>
          )}
          <Button size="small" variant="text" disabled={sending} onClick={() => { setFeedback(undefined); refresh(); }}>
            {tr("刷新", "Refresh")}
          </Button>
        </div>
        {readError && <p role="alert">{readError}</p>}
        {needsSetup && <p>{tr("请先在这台电脑上设置一位伙伴。", "Set up a partner on this computer first.")}</p>}
        {bundle && (
          <>
            {(bundle.organizations?.length ?? 0) > 1 && (
              <select
                aria-label={tr("工作区", "Workspace")}
                disabled={sending}
                value={org || bundle.activeOrgId || ""}
                onChange={(e) => {
                  setOrg(e.target.value);
                  setBundle(undefined);
                  onSelect({ kind: "tasks" });
                }}
              >
                {bundle.organizations?.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            )}
            <nav>
              {selected.id ? (
                <>
                  <button disabled={sending} onClick={() => onSelect({ kind: selected.kind })}>
                    {taskView ? tr("‹ 任务", "‹ Tasks") : tr("‹ 伙伴", "‹ Partners")}
                  </button>
                  <strong>{title}</strong>
                </>
              ) : (
                (["tasks", "partners"] as const).map((kind) => (
                  <button
                    disabled={sending}
                    key={kind}
                    aria-pressed={kind === selected.kind}
                    onClick={() => onSelect({ kind })}
                  >
                    {kind === "tasks" ? tr("任务", "Tasks") : tr("伙伴", "Partners")}
                  </button>
                ))
              )}
            </nav>
            <div ref={thread} className="kl-remote-list">
              {!selected.id &&
                (taskView ? (
                  tasks.length ? (
                    tasks.map((m) => (
                      <button key={m.task.id} disabled={sending} onClick={() => onSelect({ kind: "tasks", id: m.task.id })}>
                        <strong>{m.task.title || m.task.text}</strong>
                        <small>
                          {m.task.cloudQueued
                            ? tr("等待电脑上线", "Waiting for computer")
                            : m.task.status === "queued"
                              ? tr("等待执行", "Queued")
                              : date(m.task.updatedAt)}
                        </small>
                      </button>
                    ))
                  ) : (
                    <p>
                      {offline
                        ? tr(
                            "电脑上线后才能查看未保存的任务。",
                            "Unsaved tasks will be available when this computer reconnects.",
                          )
                        : tr("暂无任务", "No tasks yet")}
                    </p>
                  )
                ) : partners.length ? (
                  partners.map((p) => (
                    <button key={p.id} disabled={sending} onClick={() => onSelect({ kind: "partners", id: p.id })}>
                      <strong>{p.name}</strong>
                      <small>{p.label} ›</small>
                    </button>
                  ))
                ) : (
                  <p>{tr("暂无可访问的伙伴", "No partners available")}</p>
                ))}
              {selected.id && !current && !readError && <p>{tr("正在读取…", "Loading…")}</p>}
              {current?.snapshot &&
                (current.snapshot.messages?.length ? (
                  current.snapshot.messages.slice(-40).map((m) => (
                    <article key={m.id}>
                      <small>
                        {m.role === "user" ? tr("我", "Me") : title} · {date(m.createdAt)}
                      </small>
                      <div>{m.text || tr("附件", "Attachment")}</div>
                    </article>
                  ))
                ) : (
                  <p>{tr("暂无可查看的对话", "No messages available")}</p>
                ))}
              {current?.xray && (
                <>
                  <article>
                    <div>{current.xray.matter?.task?.text}</div>
                  </article>
                  {current.xray.timeline?.slice(-20).map((event) => (
                    <article key={event.id}>
                      <small>
                        {event.title} · {date(event.at)}
                      </small>
                      <div>{event.body}</div>
                    </article>
                  ))}
                </>
              )}
            </div>
            {canCompose && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void send();
                }}
              >
                <textarea
                  rows={2}
                  disabled={sending}
                  value={draft}
                  aria-label={tr("发送给 {name}", "Send to {name}", { name: deviceName })}
                  placeholder={
                    !selected.id
                      ? tr("给这台电脑安排新任务…", "Create a task on this computer…")
                      : tr("继续对话…", "Follow up…")
                  }
                  onChange={(e) => {
                    setDrafts({ ...drafts, [key]: e.target.value });
                    setFeedback(undefined);
                  }}
                />
                <div>
                  <small>
                    {offline
                      ? tr(
                          "内容将保存在云端，等待这台电脑上线后执行。",
                          "Stored in the cloud until this computer reconnects.",
                        )
                      : ""}
                  </small>
                  <Button
                    size="small"
                    variant="filled"
                    type="submit"
                    disabled={!connected || !draft.trim() || sending || (!!selected.id && !current)}
                  >
                    {sending ? tr("发送中…", "Sending…") : offline ? tr("排队发送", "Queue") : tr("发送", "Send")}
                  </Button>
                </div>
              </form>
            )}
          </>
        )}
        {feedback && <p role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}
      </section>
    </Modal>
  );
}
