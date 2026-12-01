import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import type {
  AgentProfile, ApprovalRequest, Artifact, BackgroundTask, Channel, ChannelRole,
  LightBrainConfig, MailboxMessage, Run, RuntimeProviderRecord, Snapshot, TaskReview,
  WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentMarkdown } from "./AgentMarkdown";
import "./agent-workspace.css";

interface WorkspaceBundle {
  channels: Channel[];
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  lightBrain: LightBrainConfig;
  approvals: ApprovalRequest[];
  mailbox: MailboxMessage[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  snapshot: Snapshot;
}

interface CliLogEntry {
  seq: number;
  stream: string;
  line: string;
  createdAt: number;
}

interface WorkspaceOpenTarget {
  channelId?: string;
  taskId?: string;
  draftText?: string;
}

type RightTab = "tasks" | "team" | "approvals" | "artifacts";

const DEFAULT_CHANNEL = "channel:general";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorText(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "操作失败，请重试。";
}

export function AgentWorkspaceWindow() {
  const [bundle, setBundle] = useState<WorkspaceBundle | null>(null);
  const [channelId, setChannelId] = useState<string>(DEFAULT_CHANNEL);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<RightTab>("tasks");
  const [pinnedTop, setPinnedTop] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [probing, setProbing] = useState(false);
  const [logsByRun, setLogsByRun] = useState<Record<string, CliLogEntry[]>>({});
  const [reviewsByTask, setReviewsByTask] = useState<Record<string, TaskReview[]>>({});
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);
  const [modal, setModal] = useState<"agent" | "team" | "task" | null>(null);

  // Agent creation form state
  const [agentName, setAgentName] = useState("");
  const [agentSlug, setAgentSlug] = useState("");
  const [agentDesc, setAgentDesc] = useState("");
  const [agentProviderId, setAgentProviderId] = useState("builtin-api");
  const [agentCwd, setAgentCwd] = useState("");
  const [agentPolicy, setAgentPolicy] = useState<WorkspacePolicy>("isolated_dir");
  const [agentPrompt, setAgentPrompt] = useState("");

  // Team creation form state
  const [teamTitle, setTeamTitle] = useState("");
  const [teamCwd, setTeamCwd] = useState("");
  const [teamLeaderId, setTeamLeaderId] = useState("agent:coordinator");
  const [teamWorkerIds, setTeamWorkerIds] = useState<string[]>(["agent:coder", "agent:ppt"]);
  const [teamReviewerId, setTeamReviewerId] = useState<string>("agent:reviewer");
  const [teamMaxReviews, setTeamMaxReviews] = useState(3);

  // Task creation form state
  const [taskTitle, setTaskTitle] = useState("");
  const [taskText, setTaskText] = useState("");
  const [taskAssigneeId, setTaskAssigneeId] = useState("");
  const [taskReviewerId, setTaskReviewerId] = useState("");
  const [taskDepId, setTaskDepId] = useState("");

  const streamEndRef = useRef<HTMLDivElement>(null);

  const loadBundle = useCallback(async (targetChannel?: string) => {
    const cid = targetChannel ?? channelId;
    try {
      const next = await workspaceRpc<WorkspaceBundle>("channel_workspace_bundle", { channelId: cid });
      setBundle(next);
      setError("");
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [channelId]);

  useEffect(() => {
    void loadBundle(channelId);
  }, [channelId, loadBundle]);

  useEffect(() => {
    let mounted = true;
    const applyTarget = (target: WorkspaceOpenTarget | null) => {
      if (!target || !mounted) return;
      if (target.channelId) setChannelId(target.channelId);
      if (target.draftText) setDraft((prev) => prev ? `${prev}\n${target.draftText}` : target.draftText!);
      if (target.taskId) {
        setRightOpen(true);
        setRightTab("tasks");
      }
    };
    void invoke<WorkspaceOpenTarget | null>("agent_workspace_take_target").then(applyTarget).catch(() => {});
    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<Snapshot>("agent-event", (event) => {
        if (!mounted) return;
        const incoming = event.payload;
        setBundle((current) => {
          if (!current) return current;
          if (incoming.channelId && incoming.channelId !== channelId) return current;
          return { ...current, snapshot: incoming };
        });
        void loadBundle(channelId);
      }),
      listen<WorkspaceOpenTarget>("agent-workspace-open", (event) => applyTarget(event.payload)),
      listen<string>("agent-runtime-error", (event) => {
        if (mounted) setError(event.payload);
      }),
    ]).then((list) => {
      if (mounted) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });
    return () => {
      mounted = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [channelId, loadBundle]);

  const currentChannel = useMemo(
    () => bundle?.channels.find((c) => c.id === channelId) ?? bundle?.channels[0],
    [bundle, channelId],
  );
  const agentsById = useMemo(
    () => new Map((bundle?.agents ?? []).map((a) => [a.id, a])),
    [bundle],
  );
  const providersById = useMemo(
    () => new Map((bundle?.providers ?? []).map((p) => [p.id, p])),
    [bundle],
  );

  const primaryAgent = currentChannel?.primaryAgentId ? agentsById.get(currentChannel.primaryAgentId) : undefined;
  const primaryProvider = primaryAgent ? providersById.get(primaryAgent.runtimeProviderId) : undefined;
  const runningRun = bundle?.snapshot.runs.find((r) => r.status === "running");

  const channelArtifacts = useMemo(() => {
    const map = new Map<string, Artifact>();
    for (const run of bundle?.snapshot.runs ?? []) {
      for (const art of run.artifacts) map.set(art.id, art);
    }
    for (const task of bundle?.snapshot.tasks ?? []) {
      for (const art of task.result?.artifacts ?? []) map.set(art.id, art);
    }
    return [...map.values()].sort((a, b) => b.createdAt - a.createdAt);
  }, [bundle]);

  const openDirectForAgent = async (agent: AgentProfile) => {
    const existing = bundle?.channels.find((c) => c.kind === "direct" && c.primaryAgentId === agent.id);
    if (existing) {
      setChannelId(existing.id);
      return;
    }
    try {
      const created = await workspaceRpc<Channel>("channel_create", {
        kind: "direct",
        title: agent.name,
        description: agent.description,
        primaryAgentId: agent.id,
        defaultCwd: agent.defaultCwd,
      });
      setChannelId(created.id);
      await loadBundle(created.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending || !currentChannel) return;
    setSending(true);
    setError("");
    const mentions = [...text.matchAll(/@([a-z0-9_-]{1,32})/gi)].map((m) => m[1]!.toLowerCase());
    try {
      await invoke("agent_send", {
        request: {
          requestId: crypto.randomUUID(),
          text,
          attachments: [],
          channelId: currentChannel.id,
          mentions,
        },
      });
      setDraft("");
      await loadBundle(currentChannel.id);
      streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleStop = async (runId: string) => {
    try {
      await invoke("agent_stop", { runId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleRestartChannel = async () => {
    if (!currentChannel) return;
    try {
      await invoke("agent_restart", { channelId: currentChannel.id });
      await loadBundle(currentChannel.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleResetCliSession = async () => {
    if (!currentChannel) return;
    try {
      await workspaceRpc("channel_session_reset", { channelId: currentChannel.id });
      await loadBundle(currentChannel.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleDiscoverCli = async () => {
    setProbing(true);
    setError("");
    try {
      await workspaceRpc("runtime_discover");
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setProbing(false);
    }
  };

  const toggleAlwaysOnTop = async () => {
    const next = !pinnedTop;
    try {
      await invoke("agent_workspace_set_always_on_top", { alwaysOnTop: next });
      setPinnedTop(next);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const loadRunLogs = async (runId: string) => {
    try {
      const entries = await workspaceRpc<CliLogEntry[]>("run_logs", { runId, limit: 200 });
      setLogsByRun((prev) => ({ ...prev, [runId]: entries }));
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const loadTaskReviews = async (taskId: string) => {
    try {
      const list = await workspaceRpc<TaskReview[]>("task_reviews_list", { taskId });
      setReviewsByTask((prev) => ({ ...prev, [taskId]: list }));
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const resolveApproval = async (approvalId: string, status: "approved" | "rejected") => {
    try {
      await workspaceRpc("approval_resolve", { approvalId, status });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitAgentForm = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const created = await workspaceRpc<AgentProfile>("agent_upsert", {
        name: agentName.trim(),
        slug: agentSlug.trim().toLowerCase(),
        description: agentDesc.trim(),
        runtimeProviderId: agentProviderId,
        defaultCwd: agentCwd.trim() || undefined,
        workspacePolicy: agentPolicy,
        systemPrompt: agentPrompt.trim(),
      });
      setModal(null);
      setAgentName("");
      setAgentSlug("");
      setAgentDesc("");
      setAgentCwd("");
      setAgentPrompt("");
      await loadBundle();
      await openDirectForAgent(created);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitTeamForm = async (event: FormEvent) => {
    event.preventDefault();
    const members: { agentId: string; role: ChannelRole }[] = [{ agentId: teamLeaderId, role: "leader" }];
    for (const id of teamWorkerIds) {
      if (id !== teamLeaderId && id !== teamReviewerId) members.push({ agentId: id, role: "worker" });
    }
    if (teamReviewerId && teamReviewerId !== teamLeaderId) {
      members.push({ agentId: teamReviewerId, role: "reviewer" });
    }
    try {
      const created = await workspaceRpc<Channel>("channel_create", {
        kind: "team",
        title: teamTitle.trim(),
        primaryAgentId: teamLeaderId,
        defaultCwd: teamCwd.trim() || undefined,
        guardrails: { maxReviewRounds: teamMaxReviews },
        members,
      });
      setModal(null);
      setTeamTitle("");
      setTeamCwd("");
      setChannelId(created.id);
      await loadBundle(created.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitTaskForm = async (event: FormEvent) => {
    event.preventDefault();
    if (!currentChannel) return;
    try {
      const created = await invoke<BackgroundTask>("agent_task_submit", {
        request: {
          title: taskTitle.trim(),
          requestId: crypto.randomUUID(),
          text: taskText.trim(),
          attachments: [],
          channelId: currentChannel.id,
          agentId: taskAssigneeId || currentChannel.primaryAgentId,
        },
      });
      if (taskDepId) {
        await workspaceRpc("task_dependency_add", { taskId: created.id, dependsOnTaskId: taskDepId });
      }
      setModal(null);
      setTaskTitle("");
      setTaskText("");
      setTaskDepId("");
      await loadBundle(currentChannel.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const teamChannels = (bundle?.channels ?? []).filter((c) => c.kind === "team");
  const pendingCount = bundle?.approvals.length ?? 0;

  return (
    <div className="maw-shell" data-right-open={rightOpen}>
      {/* Left Column: Channels & Agents */}
      <aside className="maw-sidebar" aria-label="频道与智能体">
        <div className="maw-titlebar-drag">
          <span className="maw-brand">Keyline 工作台</span>
          <Button variant="text" size="small" onClick={() => { void toggleAlwaysOnTop(); }}>
            {pinnedTop ? "取消置顶" : "置顶"}
          </Button>
        </div>

        <div className="maw-sidebar-scroll">
          <div>
            <div className="maw-section-head">
              <span>协作群聊</span>
              <Button variant="text" size="small" onClick={() => setModal("team")}>+ 新建</Button>
            </div>
            <div className="maw-channel-list">
              {teamChannels.length === 0 ? (
                <div className="maw-card-sub" style={{ padding: "4px 8px" }}>暂无群聊，可新建多角色团队</div>
              ) : teamChannels.map((ch) => (
                <button key={ch.id} className="maw-channel-item" data-active={ch.id === currentChannel?.id}
                  onClick={() => setChannelId(ch.id)}>
                  <span className="maw-channel-meta">
                    <span className="maw-dot" data-ready="true" />
                    <span className="maw-channel-title">{ch.title}</span>
                  </span>
                  <span className="maw-badge">{ch.members?.length ?? 1}人</span>
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="maw-section-head">
              <span>专职智能体</span>
              <Button variant="text" size="small" onClick={() => setModal("agent")}>+ 新建</Button>
            </div>
            <div className="maw-channel-list">
              {(bundle?.agents ?? []).map((agent) => {
                const direct = bundle?.channels.find((c) => c.kind === "direct" && c.primaryAgentId === agent.id);
                const provider = providersById.get(agent.runtimeProviderId);
                const activeCount = bundle?.activeRunCounts.byAgent[agent.id] ?? 0;
                return (
                  <button key={agent.id} className="maw-channel-item"
                    data-active={Boolean(direct && direct.id === currentChannel?.id)}
                    onClick={() => { void openDirectForAgent(agent); }}>
                    <span className="maw-channel-meta">
                      <span className="maw-dot" data-ready={provider?.available ? "true" : "false"} />
                      <span className="maw-channel-title">{agent.name}</span>
                    </span>
                    <span className="maw-badge" data-tone={activeCount > 0 ? "accent" : undefined}>
                      {activeCount > 0 ? `运行中 ${activeCount}` : provider?.preset ?? "API"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="maw-sidebar-footer">
          <Button variant="capsule" size="small" disabled={probing} onClick={() => { void handleDiscoverCli(); }}>
            {probing ? "探测中…" : "扫描本地 CLI"}
          </Button>
          {pendingCount > 0 && (
            <Button variant="capsule" size="small" onClick={() => { setRightOpen(true); setRightTab("approvals"); }}>
              待审批 {pendingCount}
            </Button>
          )}
        </div>
      </aside>

      {/* Center Column: Conversation & Collaboration Stream */}
      <main className="maw-main">
        <header className="maw-header">
          <div className="maw-header-title">
            <h1>{currentChannel?.title ?? "加载中…"}</h1>
            <span className="maw-badge" data-tone="accent">
              {currentChannel?.kind === "team" ? "协作群聊" : primaryProvider?.name ?? "单聊"}
            </span>
            {currentChannel?.defaultCwd && (
              <span className="maw-header-sub" title={currentChannel.defaultCwd}>{currentChannel.defaultCwd}</span>
            )}
          </div>
          <div className="maw-header-actions">
            {primaryProvider && primaryProvider.kind !== "builtin_api" && (
              <Button variant="text" size="small" onClick={() => { void handleResetCliSession(); }}>重置会话</Button>
            )}
            <Button variant="text" size="small" onClick={() => { void handleRestartChannel(); }}>新上下文</Button>
            <Button variant="text" size="small" onClick={() => setRightOpen((v) => !v)}>
              {rightOpen ? "隐藏工作台" : "显示工作台"}
            </Button>
          </div>
        </header>

        {error && <div className="maw-error" role="alert">{error}</div>}

        <div className="maw-stream">
          {!bundle?.snapshot.runs.length ? (
            <div className="maw-empty">
              <strong>{currentChannel?.title}</strong>
              <span>{currentChannel?.description || primaryAgent?.description || "输入目标开始协作，支持复用本机 Codex / Claude / ACP / 自定义 CLI。"}</span>
            </div>
          ) : bundle.snapshot.runs.map((run: Run) => {
            const runMessages = bundle.snapshot.messages.filter((m) => m.runId === run.id);
            const runAgent = run.agentId ? agentsById.get(run.agentId) : undefined;
            const logs = logsByRun[run.id];
            return (
              <div key={run.id} className="maw-turn">
                {runMessages.map((msg) => (
                  <article key={msg.id} className="maw-msg" data-role={msg.role}>
                    <div className="maw-msg-head">
                      <span>{msg.role === "user" ? "你" : (runAgent?.name ?? "Agent")}</span>
                      <span>
                        {msg.role === "assistant" && run.runtimeKind ? `${run.runtimeKind} · ` : ""}
                        {new Date(msg.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
                      </span>
                    </div>
                    <div className="maw-msg-body">
                      {msg.role === "assistant"
                        ? <AgentMarkdown text={msg.text} incomplete={run.status === "running"}
                            onOpenLink={(href) => { void invoke("agent_open_link", { url: href }).catch(() => {}); }} />
                        : <span>{msg.text}</span>}
                    </div>
                  </article>
                ))}
                {run.status === "failed" && run.error && (
                  <div className="maw-error">{run.error}</div>
                )}
                {run.artifacts.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {run.artifacts.map((art) => (
                      <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                    ))}
                  </div>
                )}
                {run.runtimeKind && run.runtimeKind !== "builtin_api" && (
                  <div>
                    <Button variant="text" size="small" onClick={() => { void loadRunLogs(run.id); }}>
                      {logs ? `刷新 CLI 日志 (${logs.length} 行)` : "查看 CLI 日志"}
                    </Button>
                    {logs && logs.length > 0 && (
                      <pre className="maw-log-box">{logs.map((l) => `[${l.stream}] ${l.line}`).join("\n")}</pre>
                    )}
                  </div>
                )}
                {run.restartAfter && (
                  <div className="maw-restart-divider">
                    重新开始于 {new Date(run.restartAfter).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
                  </div>
                )}
              </div>
            );
          })}
          <div ref={streamEndRef} />
        </div>

        <div className="maw-composer-wrap">
          {currentChannel?.kind === "team" && currentChannel.members && (
            <div className="maw-mentions">
              {currentChannel.members.map((member) => {
                const a = agentsById.get(member.agentId);
                if (!a) return null;
                return (
                  <Button key={a.id} variant="capsule" size="small"
                    onClick={() => setDraft((prev) => `${prev}${prev ? " " : ""}@${a.slug} `)}>
                    @{a.slug} · {member.role}
                  </Button>
                );
              })}
            </div>
          )}
          <div className="maw-composer-row">
            <textarea
              className="maw-textarea"
              rows={2}
              value={draft}
              placeholder={currentChannel?.kind === "team"
                ? "给协作群下达目标，或用 @slug 点名专职智能体（Enter 发送，Shift+Enter 换行）"
                : `发给 ${primaryAgent?.name ?? "智能体"}（Enter 发送，Shift+Enter 换行）`}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            {runningRun ? (
              <Button variant="capsule" onClick={() => { void handleStop(runningRun.id); }}>停止</Button>
            ) : (
              <Button variant="capsule" disabled={!draft.trim() || sending} onClick={() => { void handleSend(); }}>
                {sending ? "发送中…" : "发送"}
              </Button>
            )}
          </div>
        </div>
      </main>

      {/* Right Column: Workbench (Tasks / Team / Approvals / Artifacts) */}
      {rightOpen && (
        <aside className="maw-right" aria-label="协作工作台">
          <div className="maw-right-head">
            <SegmentedCapsule aria-label="工作台标签">
              <Button variant="capsule" size="small" aria-pressed={rightTab === "tasks"} onClick={() => setRightTab("tasks")}>任务板</Button>
              <Button variant="capsule" size="small" aria-pressed={rightTab === "team"} onClick={() => setRightTab("team")}>团队</Button>
              <Button variant="capsule" size="small" aria-pressed={rightTab === "approvals"} onClick={() => setRightTab("approvals")}>
                审批{pendingCount ? `(${pendingCount})` : ""}
              </Button>
              <Button variant="capsule" size="small" aria-pressed={rightTab === "artifacts"} onClick={() => setRightTab("artifacts")}>产物</Button>
            </SegmentedCapsule>
          </div>

          <div className="maw-right-body">
            {rightTab === "tasks" && (
              <>
                <div className="maw-card-row">
                  <span className="maw-card-title">频道任务 ({bundle?.snapshot.tasks?.length ?? 0})</span>
                  <Button variant="text" size="small" onClick={() => setModal("task")}>+ 派单</Button>
                </div>
                {(bundle?.snapshot.tasks ?? []).map((task) => {
                  const assignee = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
                  const reviewer = task.reviewerAgentId ? agentsById.get(task.reviewerAgentId) : undefined;
                  const reviews = reviewsByTask[task.id];
                  return (
                    <div key={task.id} className="maw-card">
                      <div className="maw-card-row">
                        <span className="maw-card-title">{task.title}</span>
                        <span className="maw-badge" data-tone={task.status === "running" ? "accent" : task.status === "failed" ? "alert" : undefined}>
                          {task.status}
                        </span>
                      </div>
                      <div className="maw-card-sub">
                        负责：{assignee?.name ?? "通用助手"}
                        {reviewer ? ` · 审校：${reviewer.name} (${task.reviewRound ?? 0}/${task.maxReviewRounds ?? 3})` : ""}
                      </div>
                      {task.dependsOn && task.dependsOn.length > 0 && (
                        <div className="maw-card-sub">前置依赖：{task.dependsOn.length} 项任务</div>
                      )}
                      {task.error && <div className="maw-error">{task.error}</div>}
                      <div className="maw-card-row">
                        <Button variant="text" size="small" onClick={() => { void loadTaskReviews(task.id); }}>审校记录</Button>
                        {task.runId && (
                          <Button variant="text" size="small" onClick={() => { void loadRunLogs(task.runId!); }}>终端日志</Button>
                        )}
                      </div>
                      {reviews && reviews.length > 0 && (
                        <div className="maw-card-sub">
                          {reviews.map((r) => (
                            <div key={r.id}>第 {r.round} 轮 · {r.verdict}：{r.summary || "待裁决"}</div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </>
            )}

            {rightTab === "team" && (
              <>
                <div className="maw-card-title">频道成员与执行器</div>
                {(currentChannel?.members ?? (primaryAgent ? [{
                  channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
                  agentId: primaryAgent.id,
                  role: "leader" as ChannelRole,
                  autoParticipate: true,
                  addedAt: 0,
                }] : [])).map((m) => {
                  const a = agentsById.get(m.agentId);
                  if (!a) return null;
                  const p = providersById.get(a.runtimeProviderId);
                  return (
                    <div key={a.id} className="maw-card">
                      <div className="maw-card-row">
                        <span className="maw-card-title">{a.name} (@{a.slug})</span>
                        <span className="maw-badge" data-tone="accent">{m.role}</span>
                      </div>
                      <div className="maw-card-sub">{a.description}</div>
                      <div className="maw-card-sub">执行器：{p?.name ?? a.runtimeProviderId} · 隔离：{a.workspacePolicy}</div>
                    </div>
                  );
                })}

                <div className="maw-card-title" style={{ marginTop: 8 }}>协作信箱 ({bundle?.mailbox.length ?? 0})</div>
                {(bundle?.mailbox ?? []).map((mail: MailboxMessage) => (
                  <div key={mail.id} className="maw-card">
                    <div className="maw-card-row">
                      <span className="maw-card-title">{mail.subject}</span>
                      <span className="maw-badge">{mail.kind}</span>
                    </div>
                    <div className="maw-card-sub">
                      {mail.fromAgentId ? (agentsById.get(mail.fromAgentId)?.name ?? mail.fromAgentId) : "系统"}
                      {" → "}
                      {mail.toAgentId ? (agentsById.get(mail.toAgentId)?.name ?? mail.toAgentId) : "全员"}
                    </div>
                    <div className="maw-card-sub">{mail.body.slice(0, 220)}</div>
                  </div>
                ))}
              </>
            )}

            {rightTab === "approvals" && (
              <>
                <div className="maw-card-title">待确认敏感操作 ({pendingCount})</div>
                {pendingCount === 0 ? (
                  <div className="maw-card-sub">当前没有等待人工审批的操作。</div>
                ) : (bundle?.approvals ?? []).map((req: ApprovalRequest) => (
                  <div key={req.id} className="maw-card">
                    <div className="maw-card-row">
                      <span className="maw-card-title">{req.title}</span>
                      <span className="maw-badge" data-tone="alert">{req.actionKind}</span>
                    </div>
                    <div className="maw-card-sub">
                      发起智能体：{agentsById.get(req.agentId)?.name ?? req.agentId}
                    </div>
                    <pre className="maw-log-box">{JSON.stringify(req.detail, null, 2)}</pre>
                    <div className="maw-card-row">
                      <Button variant="capsule" size="small" onClick={() => { void resolveApproval(req.id, "approved"); }}>批准执行</Button>
                      <Button variant="text" size="small" onClick={() => { void resolveApproval(req.id, "rejected"); }}>拒绝</Button>
                    </div>
                  </div>
                ))}
              </>
            )}

            {rightTab === "artifacts" && (
              <>
                <div className="maw-card-title">共享产物 ({channelArtifacts.length})</div>
                {channelArtifacts.length === 0 ? (
                  <div className="maw-card-sub">本频道还没有产出文件。</div>
                ) : channelArtifacts.map((art) => (
                  <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                ))}
              </>
            )}
          </div>
        </aside>
      )}

      {previewArtifact && (
        <div className="maw-modal-backdrop" onClick={() => setPreviewArtifact(null)}>
          <div className="maw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="maw-card-row">
              <span className="maw-card-title">{previewArtifact.name}</span>
              <Button variant="text" size="small" onClick={() => setPreviewArtifact(null)}>关闭</Button>
            </div>
            <AgentArtifactPreview artifact={previewArtifact}
              onOpenLink={(href) => { void invoke("agent_open_link", { url: href }).catch(() => {}); }} />
          </div>
        </div>
      )}

      {modal === "agent" && (
        <div className="maw-modal-backdrop" onClick={() => setModal(null)}>
          <form className="maw-modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { void submitAgentForm(e); }}>
            <h2 style={{ margin: 0, fontSize: 15 }}>新建专职智能体</h2>
            <div className="maw-form-stack">
              <label className="maw-field">名称
                <input required value={agentName} onChange={(e) => setAgentName(e.target.value)} placeholder="如：短视频制片" />
              </label>
              <label className="maw-field">短名（用于 @ 提及，小写字母/数字/连字符）
                <input required value={agentSlug} onChange={(e) => setAgentSlug(e.target.value)} placeholder="如：video-pro" />
              </label>
              <label className="maw-field">职责简介
                <input value={agentDesc} onChange={(e) => setAgentDesc(e.target.value)} placeholder="写脚本、生成分镜并调用本地 ffmpeg 渲染" />
              </label>
              <label className="maw-field">执行器（复用本地 CLI 免额外 API Key）
                <select value={agentProviderId} onChange={(e) => setAgentProviderId(e.target.value)}>
                  {(bundle?.providers ?? []).map((p) => (
                    <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>
                  ))}
                </select>
              </label>
              <label className="maw-field">默认工作目录（可选）
                <input value={agentCwd} onChange={(e) => setAgentCwd(e.target.value)} placeholder="/Users/..." />
              </label>
              <label className="maw-field">并行工作区隔离策略
                <select value={agentPolicy} onChange={(e) => setAgentPolicy(e.target.value as WorkspacePolicy)}>
                  <option value="isolated_dir">独立任务目录 (isolated_dir)</option>
                  <option value="git_worktree">Git 独立工作树 (git_worktree)</option>
                  <option value="shared">共享项目目录 (shared)</option>
                </select>
              </label>
              <label className="maw-field">角色指令（System Prompt）
                <textarea rows={3} value={agentPrompt} onChange={(e) => setAgentPrompt(e.target.value)} placeholder="定义交付规范、输出格式与检查清单…" />
              </label>
            </div>
            <div className="maw-card-row">
              <Button variant="text" type="button" onClick={() => setModal(null)}>取消</Button>
              <Button variant="capsule" type="submit">创建智能体</Button>
            </div>
          </form>
        </div>
      )}

      {modal === "team" && (
        <div className="maw-modal-backdrop" onClick={() => setModal(null)}>
          <form className="maw-modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { void submitTeamForm(e); }}>
            <h2 style={{ margin: 0, fontSize: 15 }}>新建多智能体协作群聊</h2>
            <div className="maw-form-stack">
              <label className="maw-field">群聊名称
                <input required value={teamTitle} onChange={(e) => setTeamTitle(e.target.value)} placeholder="如：产品发布冲刺组" />
              </label>
              <label className="maw-field">项目工作目录（可选）
                <input value={teamCwd} onChange={(e) => setTeamCwd(e.target.value)} placeholder="/Users/..." />
              </label>
              <label className="maw-field">总控 Leader（负责拆单协调）
                <select value={teamLeaderId} onChange={(e) => setTeamLeaderId(e.target.value)}>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </select>
              </label>
              <label className="maw-field">质量审校 Reviewer（可选）
                <select value={teamReviewerId} onChange={(e) => setTeamReviewerId(e.target.value)}>
                  <option value="">不设独立审校</option>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </select>
              </label>
              <div className="maw-field">
                <span>执行成员 (Workers)</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(bundle?.agents ?? []).filter((a) => a.id !== teamLeaderId).map((a) => {
                    const checked = teamWorkerIds.includes(a.id);
                    return (
                      <Button key={a.id} type="button" variant="capsule" size="small" aria-pressed={checked}
                        onClick={() => setTeamWorkerIds((prev) => checked ? prev.filter((id) => id !== a.id) : [...prev, a.id])}>
                        {checked ? "✓ " : ""}{a.name}
                      </Button>
                    );
                  })}
                </div>
              </div>
              <label className="maw-field">最大审校打回轮次（超限自动升级人工）
                <input type="number" min={1} max={10} value={teamMaxReviews}
                  onChange={(e) => setTeamMaxReviews(Number(e.target.value) || 3)} />
              </label>
            </div>
            <div className="maw-card-row">
              <Button variant="text" type="button" onClick={() => setModal(null)}>取消</Button>
              <Button variant="capsule" type="submit">创建群聊</Button>
            </div>
          </form>
        </div>
      )}

      {modal === "task" && (
        <div className="maw-modal-backdrop" onClick={() => setModal(null)}>
          <form className="maw-modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { void submitTaskForm(e); }}>
            <h2 style={{ margin: 0, fontSize: 15 }}>新建后台协作任务</h2>
            <div className="maw-form-stack">
              <label className="maw-field">任务标题
                <input required value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} placeholder="如：生成 Q4 汇报 PPT" />
              </label>
              <label className="maw-field">任务说明
                <textarea required rows={3} value={taskText} onChange={(e) => setTaskText(e.target.value)} placeholder="明确交付目标、输入数据与格式要求…" />
              </label>
              <label className="maw-field">指派智能体
                <select value={taskAssigneeId} onChange={(e) => setTaskAssigneeId(e.target.value)}>
                  <option value="">默认（当前频道主责）</option>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </select>
              </label>
              <label className="maw-field">前置依赖任务（可选，完成后自动触发）
                <select value={taskDepId} onChange={(e) => setTaskDepId(e.target.value)}>
                  <option value="">无依赖（立即排队）</option>
                  {(bundle?.snapshot.tasks ?? []).map((t) => <option key={t.id} value={t.id}>{t.title} ({t.status})</option>)}
                </select>
              </label>
            </div>
            <div className="maw-card-row">
              <Button variant="text" type="button" onClick={() => setModal(null)}>取消</Button>
              <Button variant="capsule" type="submit">加入队列</Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
