import type { RepositoryWatcher, RepositoryWatchEventType, RepositoryWatchReplyMode } from "./watcher.ts";
import { useState, useEffect, type FormEvent } from "react";
import { Button, CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import type { AgentProfile, PlatformEndpoint, TaskProject } from "../../packages/agent/protocol.ts";
import { workspaceRpc, errorText, type WorkspaceBundle } from "../panels/workspace-window-helpers";
import { useI18n } from "../shared/i18n";
import { initialWatcherTarget, watcherAccounts } from "./watcher";
import { repositoryProvider, message, useProviderUis } from "./provider-ui";

type Props = {
  bundle?: WorkspaceBundle | null;
  modal: string | null;
  setModal: (value: "repository_watcher" | null) => void;
  projects: TaskProject[];
  activeAgents: AgentProfile[];
  pushEndpoints: PlatformEndpoint[];
  channelId: string;
  setError: (message: string) => void;
  openConnections: () => void;
  loadBundle: () => Promise<unknown>;
};

export function useRepositoryWatcher({
  bundle, modal, setModal, projects, activeAgents, pushEndpoints, channelId, setError, openConnections, loadBundle,
}: Props) {
  const { tr } = useI18n();
  const entries = useProviderUis();
  const commands = repositoryProvider();
  const defaults = commands?.defaults as RepositoryWatchEventType[] | undefined ?? [];
  const actor = (endpoint:PlatformEndpoint) => commands?.actor ? String(endpoint.config[commands.actor] ?? "") : "";
  useEffect(()=>{
    if (!commands && modal==="repository_watcher") setModal(null);
  },[entries,modal,setModal]);
  const activeOrgId = bundle?.activeOrgId;
  const activeProjects = projects.filter(p => !p.archived);
  const [editingRepoWatcherId, setEditingRepoWatcherId] = useState<string | null>(null);
  const [repoWatchTitle, setRepoWatchTitle] = useState("");
  const [repoWatchEndpointId, setRepoWatchEndpointId] = useState("");
  const [repoWatchRepo, setRepoWatchRepo] = useState("");
  const [repoWatchEvents, setRepoWatchEvents] = useState<RepositoryWatchEventType[]>(defaults);
  const [repoWatchLabels, setRepoWatchLabels] = useState("");
  const [repoWatchReplyMode, setRepoWatchReplyMode] = useState<RepositoryWatchReplyMode>("require_approval");
  const [repoWatchPollSec, setRepoWatchPollSec] = useState(120);
  const [repoWatchPrompt, setRepoWatchPrompt] = useState("");
  const [repoWatchAgentId, setRepoWatchAgentId] = useState("");
  const [repoWatchProjectId, setRepoWatchProjectId] = useState("");
  const [repoWatchNotifyRef, setRepoWatchNotifyRef] = useState("");
  const [repoWatchIgnoreSelf, setRepoWatchIgnoreSelf] = useState(false);
  const [repoWatchAdvancedOpen, setRepoWatchAdvancedOpen] = useState(false);
  const [submittingRepoWatcher, setSubmittingRepoWatcher] = useState(false);
  const [repoOptions, setRepoOptions] = useState<Array<{ fullName: string; private: boolean; description?: string }>>([]);
  const [loadingRepoOptions, setLoadingRepoOptions] = useState(false);
  useEffect(() => {
    if (!commands || modal !== "repository_watcher" || !repoWatchEndpointId) {
      setRepoOptions([]);
      return;
    }
    let cancelled = false;
    setLoadingRepoOptions(true);
    void workspaceRpc<{ repos?: Array<{ fullName: string; private: boolean; description?: string }> }>(commands.list, {
      endpointId: repoWatchEndpointId,
      perPage: 100,
    })
      .then((res) => {
        if (!cancelled) setRepoOptions(Array.isArray(res?.repos) ? res.repos : []);
      })
      .catch(() => {
        if (!cancelled) setRepoOptions([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingRepoOptions(false);
      });
    return () => { cancelled = true; };
  }, [modal, repoWatchEndpointId,entries]);

  const openNewRepositoryWatcherModal = (projectId?: string) => {
    const targetProject = projectId ? projects.find((p) => p.id === projectId) : undefined;
    const target = initialWatcherTarget(bundle?.endpoints ?? [], targetProject?.contextUrls ?? []);
    setEditingRepoWatcherId(null);
    setRepoWatchTitle("");
    setRepoWatchEndpointId(target.endpointId);
    setRepoWatchRepo(target.repo);
    setRepoWatchEvents(defaults);
    setRepoWatchLabels("");
    setRepoWatchReplyMode("require_approval");
    setRepoWatchPollSec(120);
    setRepoWatchPrompt("");
    setRepoWatchAgentId(targetProject?.defaultAgentId ?? activeAgents[0]?.id ?? "");
    setRepoWatchProjectId(projectId ?? "");
    setRepoWatchNotifyRef("");
    setRepoWatchIgnoreSelf(false);
    setRepoWatchAdvancedOpen(false);
    setModal("repository_watcher");
  };

  const openEditRepositoryWatcherModal = (gw: RepositoryWatcher) => {
    setEditingRepoWatcherId(gw.id);
    setRepoWatchTitle(gw.title);
    setRepoWatchEndpointId(gw.endpointId);
    setRepoWatchRepo(gw.repo);
    setRepoWatchEvents(gw.events.length ? [...gw.events] : defaults);
    setRepoWatchLabels(gw.labelFilter.join(", "));
    setRepoWatchReplyMode(gw.replyMode);
    setRepoWatchPollSec(gw.pollIntervalSec || 120);
    setRepoWatchPrompt(gw.promptTemplate || "");
    setRepoWatchAgentId(gw.targetAgentId ?? "");
    setRepoWatchProjectId(gw.projectId ?? "");
    setRepoWatchNotifyRef(gw.notifyConnectorBindingId ?? "");
    setRepoWatchIgnoreSelf(Boolean(gw.ignoreSelf));
    setRepoWatchAdvancedOpen(Boolean(gw.labelFilter.length || gw.promptTemplate || gw.notifyConnectorBindingId || gw.ignoreSelf || gw.pollIntervalSec !== 120));
    setModal("repository_watcher");
  };

  const handlePollRepositoryWatcherNow = async (watcherId: string) => {
    if (!commands) return;
    try {
      await workspaceRpc(commands.poll, { watcherId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitRepositoryWatcherForm = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!commands || !watcherAccounts(bundle?.endpoints ?? []).some(ep => ep.id === repoWatchEndpointId) || !repoWatchRepo.trim() || submittingRepoWatcher) return;
    setSubmittingRepoWatcher(true);
    try {
      const repoClean = repoWatchRepo.trim();
      const titleClean = repoWatchTitle.trim() || tr("监听 {repo}", "Watch {repo}", { repo: repoClean });
      const labelFilter = repoWatchLabels.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      const payload = {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        projectId: repoWatchProjectId || null,
        title: titleClean,
        endpointId: repoWatchEndpointId,
        repo: repoClean,
        events: repoWatchEvents.length ? repoWatchEvents : defaults,
        labelFilter,
        ignoreSelf: repoWatchIgnoreSelf,
        pollIntervalSec: Math.max(30, Math.min(3600, Number(repoWatchPollSec) || 120)),
        replyMode: repoWatchReplyMode,
        promptTemplate: repoWatchPrompt.trim(),
        targetAgentId: repoWatchAgentId || undefined,
        channelId: channelId,
        notifyConnectorBindingId: repoWatchNotifyRef || undefined,
      };
      if (editingRepoWatcherId) {
        await workspaceRpc(commands.update, { watcherId: editingRepoWatcherId, ...payload });
      } else {
        await workspaceRpc(commands.create, payload);
      }
      setEditingRepoWatcherId(null);
      setModal(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingRepoWatcher(false);
    }
  };

  const watcherActions = !commands ? {} : {
    onCreateRepositoryWatcher: openNewRepositoryWatcherModal,
    onEditRepositoryWatcher: openEditRepositoryWatcherModal,
    onToggleRepositoryWatcher: (watcherId: string, enabled: boolean) => {
      void workspaceRpc(commands.toggle, { watcherId, enabled })
        .then(() => loadBundle()).catch(f => setError(errorText(f)));
    },
    onDeleteRepositoryWatcher: (watcherId: string) => {
      void workspaceRpc(commands.delete, { watcherId })
        .then(() => loadBundle()).catch(f => setError(errorText(f)));
    },
    onPollRepositoryWatcherNow: handlePollRepositoryWatcherNow,
  };
  const watcherDialog = (
    <>
      {commands && modal === "repository_watcher" && (() => {
        const repoEndpoints = watcherAccounts(bundle?.endpoints ?? []);

        const selectedRepoEp = repoEndpoints.find((ep) => ep.id === repoWatchEndpointId);
        const selectedRepoAgent = (bundle?.agents ?? []).find((a) => a.id === repoWatchAgentId);
        const selectedRepoProject = repoWatchProjectId ? projects.find((p) => p.id === repoWatchProjectId) : undefined;
        const selectedRepoNotify = repoWatchNotifyRef ? pushEndpoints.find((ep) => ep.id === repoWatchNotifyRef) : undefined;
        const canSubmitRepo = Boolean(selectedRepoEp && repoWatchRepo.trim() && !submittingRepoWatcher);
        const toggleRepoEvent = (ev: RepositoryWatchEventType) => {
          setRepoWatchEvents((prev) => {
            const exists = prev.includes(ev);
            const next = exists ? prev.filter((item) => item !== ev) : [...prev, ev];
            return next.length ? next : [ev];
          });
        };
        return (
          <Modal
            open
            className="pp-org-modal pp-auto-form-modal"
            title={editingRepoWatcherId ? tr("编辑{title}", "Edit {title}",{title:message(commands.title,tr)}) : tr("新建{title}", "New {title}",{title:message(commands.title,tr)})}
            onCancel={() => {
              setEditingRepoWatcherId(null);
              setModal(null);
            }}
            actions={(
              <div className="pp-org-modal-footer">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={submittingRepoWatcher}
                  onClick={() => {
                    setEditingRepoWatcherId(null);
                    setModal(null);
                  }}
                >
                  {tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="pp-onboard-primary-btn pp-org-save-btn"
                  disabled={!canSubmitRepo}
                  onClick={() => { void submitRepositoryWatcherForm(); }}
                >
                  {submittingRepoWatcher ? tr("保存中…", "Saving…") : editingRepoWatcherId ? tr("保存修改", "Save Changes") : tr("开启监听", "Start Watching")}
                </button>
              </div>
            )}
          >
            <form className="pp-org-form" onSubmit={(e) => { void submitRepositoryWatcherForm(e); }}>
              {repoEndpoints.length === 0 ? (
                <div className="pp-set-card" style={{ padding: 16 }}>
                  <div className="pp-set-copy" style={{ gap: 6 }}>
                    <span className="pp-set-label">{tr("尚未接入账号", "No Account Connected")}</span>
                    <span className="pp-set-desc">
                      {message(commands.help,tr)}
                    </span>
                    <div style={{ marginTop: 8 }}>
                      <Button
                        variant="filled"
                        size="small"
                        type="button"
                        onClick={() => {
                          setModal(null);
                          openConnections();
                        }}
                      >
                        {tr("前往外部连接 →", "Go to Connections →")}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="repo-watch-endpoint">{tr("仓库账号", "Repository Account")}</label>
                      <CapsuleSelect
                        id="repo-watch-endpoint"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedRepoEp ? `${selectedRepoEp.label}${actor(selectedRepoEp) ? ` (@${actor(selectedRepoEp)})` : ""}` : tr("选择账号", "Select Account")}
                        value={repoWatchEndpointId}
                        onChange={(e) => {
                          setRepoWatchEndpointId(e.target.value);
                          setRepoWatchRepo("");
                          setRepoOptions([]);
                        }}
                      >
                        <option disabled value="">{tr("选择账号", "Select Account")}</option>
                        {repoEndpoints.map((ep) => (
                          <option key={ep.id} value={ep.id}>
                            {ep.label}{actor(ep) ? ` (@${actor(ep)})` : ""}{!ep.enabled ? tr("（已停用）", " (Disabled)") : ""}
                          </option>
                        ))}
                      </CapsuleSelect>
                    </div>

                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="repo-watch-agent">{tr("负责伙伴", "Assigned Partner")}</label>
                      <CapsuleSelect
                        id="repo-watch-agent"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedRepoAgent ? selectedRepoAgent.name : tr("自动指派", "Auto-assign")}
                        value={repoWatchAgentId}
                        onChange={(e) => setRepoWatchAgentId(e.target.value)}
                      >
                        <option value="">{tr("自动指派", "Auto-assign")}</option>
                        {(bundle?.agents ?? []).filter((a) => !a.archived).map((a) => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </CapsuleSelect>
                    </div>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="repo-watch-repo">
                      {tr("目标仓库（owner/repo）", "Target Repository (owner/repo)")}
                      {loadingRepoOptions && <span className="pp-onboard-optional">{tr("加载仓库列表中…", "Loading repositories…")}</span>}
                    </label>
                    <input
                      id="repo-watch-repo"
                      type="text"
                      list="repo-watch-repo-datalist"
                      className="pp-onboard-input"
                      value={repoWatchRepo}
                      placeholder={tr("例如 octocat/hello-world 或直接选择下拉项", "e.g. octocat/hello-world or pick from dropdown")}
                      onChange={(e) => setRepoWatchRepo(e.target.value)}
                    />
                    <datalist id="repo-watch-repo-datalist">
                      {repoOptions.map((r) => (
                        <option key={r.fullName} value={r.fullName}>
                          {r.private ? "🔒 " : ""}{r.description ? `${r.fullName} — ${r.description.slice(0, 60)}` : r.fullName}
                        </option>
                      ))}
                    </datalist>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{tr("触发事件", "Trigger Events")}</label>
                    <div className="pp-set-pills">
                      {(Object.keys(commands.events) as RepositoryWatchEventType[]).map((key) => (
                        <button
                          key={key}
                          type="button"
                          className="pp-set-pill"
                          aria-pressed={repoWatchEvents.includes(key)}
                          onClick={() => toggleRepoEvent(key)}
                        >
                          {message(commands.events[key],tr)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{tr("回复方式", "Reply Mode")}</label>
                    <div className="pp-set-pills">
                      {(Object.keys(commands.replyModes) as RepositoryWatchReplyMode[]).map((key) => (
                        <button
                          key={key}
                          type="button"
                          className="pp-set-pill"
                          aria-pressed={repoWatchReplyMode === key}
                          onClick={() => setRepoWatchReplyMode(key)}
                        >
                          {message(commands.replyModes[key],tr)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pp-auto-advanced">
                    <button
                      type="button"
                      className="pp-auto-advanced-toggle"
                      aria-expanded={repoWatchAdvancedOpen}
                      onClick={() => setRepoWatchAdvancedOpen((v) => !v)}
                    >
                      <span>{tr("更多选项（标题 / 标签过滤 / 轮询间隔 / 附加要求）", "More Options (Title / Label Filter / Poll Interval / Extra Prompt)")}</span>
                      <span>{repoWatchAdvancedOpen ? tr("收起", "Collapse") : tr("展开", "Expand")}</span>
                    </button>
                    {repoWatchAdvancedOpen && (
                      <div className="pp-auto-advanced-body">
                        <div className="pp-auto-modal-grid">
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="repo-watch-title">{tr("规则名称（选填）", "Rule Name (Optional)")}</label>
                            <input
                              id="repo-watch-title"
                              type="text"
                              className="pp-onboard-input"
                              value={repoWatchTitle}
                              placeholder={repoWatchRepo ? tr("监听 {repo}", "Watch {repo}", { repo: repoWatchRepo }) : tr("自动按仓库名生成", "Auto-generated from repository name")}
                              onChange={(e) => setRepoWatchTitle(e.target.value)}
                            />
                          </div>
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="repo-watch-poll">{tr("轮询间隔（秒）", "Poll Interval (seconds)")}</label>
                            <input
                              id="repo-watch-poll"
                              type="number"
                              min={30}
                              max={3600}
                              className="pp-onboard-input"
                              value={repoWatchPollSec}
                              onChange={(e) => setRepoWatchPollSec(Number(e.target.value) || 120)}
                            />
                          </div>
                        </div>

                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="repo-watch-labels">
                            {tr("仅监听指定标签（逗号分隔，留空监听全部）", "Watch only specific labels (comma-separated, leave blank for all)")}
                          </label>
                          <input
                            id="repo-watch-labels"
                            type="text"
                            className="pp-onboard-input"
                            value={repoWatchLabels}
                            placeholder={tr("例如 bug, help wanted", "e.g. bug, help wanted")}
                            onChange={(e) => setRepoWatchLabels(e.target.value)}
                          />
                        </div>

                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="repo-watch-prompt">{tr("给伙伴的附加处理指令（选填）", "Extra instructions for Partner (Optional)")}</label>
                          <textarea
                            id="repo-watch-prompt"
                            className="pp-onboard-input"
                            rows={2}
                            value={repoWatchPrompt}
                            placeholder={tr("例如：优先定位报错模块、给出复现步骤确认问题，回答保持礼貌简洁。", "e.g. Identify the failing module first, confirm reproduction steps, and keep replies polite and concise.")}
                            onChange={(e) => setRepoWatchPrompt(e.target.value)}
                          />
                        </div>

                        <div className="pp-auto-modal-grid">
                          {(activeProjects.length > 0 || selectedRepoProject) && (
                            <div className="pp-onboard-field">
                              <label className="pp-onboard-label" htmlFor="repo-watch-project">{tr("所属项目", "Project")}</label>
                              <CapsuleSelect
                                id="repo-watch-project"
                                className="pp-onboard-select"
                                variant="compact"
                                selectedLabel={selectedRepoProject ? selectedRepoProject.name : tr("不归属项目", "No project")}
                                value={selectedRepoProject ? repoWatchProjectId : ""}
                                onChange={(e) => setRepoWatchProjectId(e.target.value)}
                              >
                                <option value="">{tr("不归属项目", "No project")}</option>
                                {projects.filter((p) => !p.archived || p.id === selectedRepoProject?.id).map((p) => (
                                  <option key={p.id} value={p.id}>{p.archived ? tr("{name}（已归档）", "{name} (Archived)", { name: p.name }) : p.name}</option>
                                ))}
                              </CapsuleSelect>
                            </div>
                          )}

                          {pushEndpoints.length > 0 && (
                            <div className="pp-onboard-field">
                              <label className="pp-onboard-label" htmlFor="repo-watch-notify">{tr("完成后推送", "Notify on completion")}</label>
                              <CapsuleSelect
                                id="repo-watch-notify"
                                className="pp-onboard-select"
                                variant="compact"
                                selectedLabel={selectedRepoNotify ? selectedRepoNotify.label : tr("仅保留在工作台", "Workspace only")}
                                value={repoWatchNotifyRef}
                                onChange={(e) => setRepoWatchNotifyRef(e.target.value)}
                              >
                                <option value="">{tr("仅保留在工作台", "Workspace only")}</option>
                                {pushEndpoints.map((ep) => (
                                  <option key={ep.id} value={ep.id}>{ep.label}</option>
                                ))}
                              </CapsuleSelect>
                            </div>
                          )}
                        </div>

                        <div className="pp-auto-flat-switch">
                          <div className="pp-auto-flat-switch-copy">
                            <span className="pp-auto-flat-switch-title">{tr("忽略本人账号发起的动态", "Ignore activity from your own account")}</span>
                            <span className="pp-auto-flat-switch-sub">
                              {tr("忽略当前账号直接在原站发布的内容。","Ignore items posted directly by this account.")}
                            </span>
                          </div>
                          <Switch
                            checked={repoWatchIgnoreSelf}
                            aria-label={tr("忽略本人账号发起的动态", "Ignore activity from your own account")}
                            onChange={(e) => setRepoWatchIgnoreSelf(e.target.checked)}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}
            </form>
          </Modal>
        );
      })()}
    </>
  );
  return { watcherActions, watcherDialog };
}
