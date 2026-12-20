import { useState, useEffect, type FormEvent } from "react";
import { Button, CapsuleSelect, Modal, Switch } from "../../../packages/ui/index.js";
import type { AgentProfile, GitHubWatcher, GitHubWatchEventType, GitHubWatchReplyMode, PlatformEndpoint, TaskProject } from "../../../packages/agent/protocol.ts";
import { workspaceRpc, errorText, type WorkspaceBundle } from "../../panels/workspace-window-helpers";
import { useI18n } from "../../shared/i18n";
import { initialWatcherTarget, watcherAccounts } from "./watcher";

type Props = {
  bundle?: WorkspaceBundle | null;
  modal: string | null;
  setModal: (value: "github_watcher" | null) => void;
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
  const activeOrgId = bundle?.activeOrgId;
  const activeProjects = projects.filter(p => !p.archived);
  // GitHub Repository Watcher modal state
  const [editingGhWatcherId, setEditingGhWatcherId] = useState<string | null>(null);
  const [ghWatchTitle, setGhWatchTitle] = useState("");
  const [ghWatchEndpointId, setGhWatchEndpointId] = useState("");
  const [ghWatchRepo, setGhWatchRepo] = useState("");
  const [ghWatchEvents, setGhWatchEvents] = useState<GitHubWatchEventType[]>(["issues_opened", "issue_comments"]);
  const [ghWatchLabels, setGhWatchLabels] = useState("");
  const [ghWatchReplyMode, setGhWatchReplyMode] = useState<GitHubWatchReplyMode>("require_approval");
  const [ghWatchPollSec, setGhWatchPollSec] = useState(120);
  const [ghWatchPrompt, setGhWatchPrompt] = useState("");
  const [ghWatchAgentId, setGhWatchAgentId] = useState("");
  const [ghWatchProjectId, setGhWatchProjectId] = useState("");
  const [ghWatchNotifyRef, setGhWatchNotifyRef] = useState("");
  const [ghWatchIgnoreSelf, setGhWatchIgnoreSelf] = useState(false);
  const [ghWatchAdvancedOpen, setGhWatchAdvancedOpen] = useState(false);
  const [submittingGhWatcher, setSubmittingGhWatcher] = useState(false);
  const [ghReposOptions, setGhReposOptions] = useState<Array<{ fullName: string; private: boolean; description?: string }>>([]);
  const [loadingGhRepos, setLoadingGhRepos] = useState(false);
  useEffect(() => {
    if (modal !== "github_watcher" || !ghWatchEndpointId) {
      setGhReposOptions([]);
      return;
    }
    let cancelled = false;
    setLoadingGhRepos(true);
    void workspaceRpc<{ repos?: Array<{ fullName: string; private: boolean; description?: string }> }>("github_repos_list", {
      endpointId: ghWatchEndpointId,
      perPage: 100,
    })
      .then((res) => {
        if (!cancelled) setGhReposOptions(Array.isArray(res?.repos) ? res.repos : []);
      })
      .catch(() => {
        if (!cancelled) setGhReposOptions([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingGhRepos(false);
      });
    return () => { cancelled = true; };
  }, [modal, ghWatchEndpointId]);

  const openNewGitHubWatcherModal = (projectId?: string) => {
    const targetProject = projectId ? projects.find((p) => p.id === projectId) : undefined;
    const target = initialWatcherTarget(bundle?.endpoints ?? [], targetProject?.contextUrls ?? []);
    setEditingGhWatcherId(null);
    setGhWatchTitle("");
    setGhWatchEndpointId(target.endpointId);
    setGhWatchRepo(target.repo);
    setGhWatchEvents(["issues_opened", "issue_comments"]);
    setGhWatchLabels("");
    setGhWatchReplyMode("require_approval");
    setGhWatchPollSec(120);
    setGhWatchPrompt("");
    setGhWatchAgentId(targetProject?.defaultAgentId ?? activeAgents[0]?.id ?? "");
    setGhWatchProjectId(projectId ?? "");
    setGhWatchNotifyRef("");
    setGhWatchIgnoreSelf(false);
    setGhWatchAdvancedOpen(false);
    setModal("github_watcher");
  };

  const openEditGitHubWatcherModal = (gw: GitHubWatcher) => {
    setEditingGhWatcherId(gw.id);
    setGhWatchTitle(gw.title);
    setGhWatchEndpointId(gw.endpointId);
    setGhWatchRepo(gw.repo);
    setGhWatchEvents(gw.events.length ? [...gw.events] : ["issues_opened", "issue_comments"]);
    setGhWatchLabels(gw.labelFilter.join(", "));
    setGhWatchReplyMode(gw.replyMode);
    setGhWatchPollSec(gw.pollIntervalSec || 120);
    setGhWatchPrompt(gw.promptTemplate || "");
    setGhWatchAgentId(gw.targetAgentId ?? "");
    setGhWatchProjectId(gw.projectId ?? "");
    setGhWatchNotifyRef(gw.notifyConnectorBindingId ?? "");
    setGhWatchIgnoreSelf(Boolean(gw.ignoreSelf));
    setGhWatchAdvancedOpen(Boolean(gw.labelFilter.length || gw.promptTemplate || gw.notifyConnectorBindingId || gw.ignoreSelf || gw.pollIntervalSec !== 120));
    setModal("github_watcher");
  };

  const handlePollGitHubWatcherNow = async (watcherId: string) => {
    try {
      await workspaceRpc("github_watcher_poll_now", { watcherId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitGitHubWatcherForm = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!watcherAccounts(bundle?.endpoints ?? []).some(ep => ep.id === ghWatchEndpointId) || !ghWatchRepo.trim() || submittingGhWatcher) return;
    setSubmittingGhWatcher(true);
    try {
      const repoClean = ghWatchRepo.trim();
      const titleClean = ghWatchTitle.trim() || tr("监听 {repo}", "Watch {repo}", { repo: repoClean });
      const labelFilter = ghWatchLabels.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      const payload = {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        projectId: ghWatchProjectId || null,
        title: titleClean,
        endpointId: ghWatchEndpointId,
        repo: repoClean,
        events: ghWatchEvents.length ? ghWatchEvents : ["issues_opened", "issue_comments"],
        labelFilter,
        ignoreSelf: ghWatchIgnoreSelf,
        pollIntervalSec: Math.max(30, Math.min(3600, Number(ghWatchPollSec) || 120)),
        replyMode: ghWatchReplyMode,
        promptTemplate: ghWatchPrompt.trim(),
        targetAgentId: ghWatchAgentId || undefined,
        channelId: channelId,
        notifyConnectorBindingId: ghWatchNotifyRef || undefined,
      };
      if (editingGhWatcherId) {
        await workspaceRpc("github_watcher_update", { watcherId: editingGhWatcherId, ...payload });
      } else {
        await workspaceRpc("github_watcher_create", payload);
      }
      setEditingGhWatcherId(null);
      setModal(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingGhWatcher(false);
    }
  };

  const watcherActions = {
    onCreateGitHubWatcher: openNewGitHubWatcherModal,
    onEditGitHubWatcher: openEditGitHubWatcherModal,
    onToggleGitHubWatcher: (watcherId: string, enabled: boolean) => {
      void workspaceRpc("github_watcher_set_enabled", { watcherId, enabled })
        .then(() => loadBundle()).catch(f => setError(errorText(f)));
    },
    onDeleteGitHubWatcher: (watcherId: string) => {
      void workspaceRpc("github_watcher_delete", { watcherId })
        .then(() => loadBundle()).catch(f => setError(errorText(f)));
    },
    onPollGitHubWatcherNow: handlePollGitHubWatcherNow,
  };
  const watcherDialog = (
    <>
      {/* GitHub Repository Watcher Modal */}
      {modal === "github_watcher" && (() => {
        const ghEndpoints = watcherAccounts(bundle?.endpoints ?? []);

        const selectedGhEp = ghEndpoints.find((ep) => ep.id === ghWatchEndpointId);
        const selectedGhAgent = (bundle?.agents ?? []).find((a) => a.id === ghWatchAgentId);
        const selectedGhProject = ghWatchProjectId ? projects.find((p) => p.id === ghWatchProjectId) : undefined;
        const selectedGhNotify = ghWatchNotifyRef ? pushEndpoints.find((ep) => ep.id === ghWatchNotifyRef) : undefined;
        const canSubmitGh = Boolean(selectedGhEp && ghWatchRepo.trim() && !submittingGhWatcher);
        const toggleGhEvent = (ev: GitHubWatchEventType) => {
          setGhWatchEvents((prev) => {
            const exists = prev.includes(ev);
            const next = exists ? prev.filter((item) => item !== ev) : [...prev, ev];
            return next.length ? next : [ev];
          });
        };
        return (
          <Modal
            open
            className="pp-org-modal pp-auto-form-modal"
            title={editingGhWatcherId ? tr("编辑 GitHub 仓库监听", "Edit GitHub Repo Watcher") : tr("新建 GitHub 仓库监听", "New GitHub Repo Watcher")}
            onCancel={() => {
              setEditingGhWatcherId(null);
              setModal(null);
            }}
            actions={(
              <div className="pp-org-modal-footer">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={submittingGhWatcher}
                  onClick={() => {
                    setEditingGhWatcherId(null);
                    setModal(null);
                  }}
                >
                  {tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="pp-onboard-primary-btn pp-org-save-btn"
                  disabled={!canSubmitGh}
                  onClick={() => { void submitGitHubWatcherForm(); }}
                >
                  {submittingGhWatcher ? tr("保存中…", "Saving…") : editingGhWatcherId ? tr("保存修改", "Save Changes") : tr("开启监听", "Start Watching")}
                </button>
              </div>
            )}
          >
            <form className="pp-org-form" onSubmit={(e) => { void submitGitHubWatcherForm(e); }}>
              {ghEndpoints.length === 0 ? (
                <div className="pp-set-card" style={{ padding: 16 }}>
                  <div className="pp-set-copy" style={{ gap: 6 }}>
                    <span className="pp-set-label">{tr("尚未接入 GitHub 账号", "No GitHub Account Connected")}</span>
                    <span className="pp-set-desc">
                      {tr("请先在「设置 → 外部连接」接入至少 1 个 GitHub 账号（支持多账号与 gh CLI 一键导入），再来配置仓库监听。", "Connect at least one GitHub account in Settings → Connections first (supports multiple accounts and one-click gh CLI import), then configure a repository watcher.")}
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
                        {tr("前往「外部连接」接入 GitHub →", "Go to Connections to connect GitHub →")}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="gh-watch-endpoint">{tr("GitHub 账号", "GitHub Account")}</label>
                      <CapsuleSelect
                        id="gh-watch-endpoint"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedGhEp ? `${selectedGhEp.label}${selectedGhEp.config.githubLogin ? ` (@${selectedGhEp.config.githubLogin})` : ""}` : tr("选择账号", "Select Account")}
                        value={ghWatchEndpointId}
                        onChange={(e) => {
                          setGhWatchEndpointId(e.target.value);
                          setGhWatchRepo("");
                          setGhReposOptions([]);
                        }}
                      >
                        <option disabled value="">{tr("选择账号", "Select Account")}</option>
                        {ghEndpoints.map((ep) => (
                          <option key={ep.id} value={ep.id}>
                            {ep.label}{ep.config.githubLogin ? ` (@${ep.config.githubLogin})` : ""}{!ep.enabled ? tr("（已停用）", " (Disabled)") : ""}
                          </option>
                        ))}
                      </CapsuleSelect>
                    </div>

                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="gh-watch-agent">{tr("负责伙伴", "Assigned Partner")}</label>
                      <CapsuleSelect
                        id="gh-watch-agent"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedGhAgent ? selectedGhAgent.name : tr("自动指派", "Auto-assign")}
                        value={ghWatchAgentId}
                        onChange={(e) => setGhWatchAgentId(e.target.value)}
                      >
                        <option value="">{tr("自动指派", "Auto-assign")}</option>
                        {(bundle?.agents ?? []).filter((a) => !a.archived).map((a) => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </CapsuleSelect>
                    </div>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="gh-watch-repo">
                      {tr("目标仓库（owner/repo）", "Target Repository (owner/repo)")}
                      {loadingGhRepos && <span className="pp-onboard-optional">{tr("加载仓库列表中…", "Loading repositories…")}</span>}
                    </label>
                    <input
                      id="gh-watch-repo"
                      type="text"
                      list="gh-watch-repo-datalist"
                      className="pp-onboard-input"
                      value={ghWatchRepo}
                      placeholder={tr("例如 octocat/hello-world 或直接选择下拉项", "e.g. octocat/hello-world or pick from dropdown")}
                      onChange={(e) => setGhWatchRepo(e.target.value)}
                    />
                    <datalist id="gh-watch-repo-datalist">
                      {ghReposOptions.map((r) => (
                        <option key={r.fullName} value={r.fullName}>
                          {r.private ? "🔒 " : ""}{r.description ? `${r.fullName} — ${r.description.slice(0, 60)}` : r.fullName}
                        </option>
                      ))}
                    </datalist>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{tr("触发事件", "Trigger Events")}</label>
                    <div className="pp-set-pills">
                      {([
                        ["issues_opened", tr("新 Issue", "New Issue")],
                        ["issue_comments", tr("Issue 新评论", "Issue Comments")],
                        ["pr_opened", tr("新 PR", "New PR")],
                        ["pr_comments", tr("PR 新评论", "PR Comments")],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className="pp-set-pill"
                          aria-pressed={ghWatchEvents.includes(key)}
                          onClick={() => toggleGhEvent(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{tr("回复方式", "Reply Mode")}</label>
                    <div className="pp-set-pills">
                      {([
                        ["require_approval", tr("审批后回复 GitHub（推荐）", "Approve before replying on GitHub (Recommended)")],
                        ["auto_reply", tr("自动直接回复 GitHub", "Auto-reply directly on GitHub")],
                        ["notify_only", tr("仅分析并汇报（不发评论）", "Analyze & report only (no GitHub comment)")],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className="pp-set-pill"
                          aria-pressed={ghWatchReplyMode === key}
                          onClick={() => setGhWatchReplyMode(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pp-auto-advanced">
                    <button
                      type="button"
                      className="pp-auto-advanced-toggle"
                      aria-expanded={ghWatchAdvancedOpen}
                      onClick={() => setGhWatchAdvancedOpen((v) => !v)}
                    >
                      <span>{tr("更多选项（标题 / 标签过滤 / 轮询间隔 / 附加要求）", "More Options (Title / Label Filter / Poll Interval / Extra Prompt)")}</span>
                      <span>{ghWatchAdvancedOpen ? tr("收起", "Collapse") : tr("展开", "Expand")}</span>
                    </button>
                    {ghWatchAdvancedOpen && (
                      <div className="pp-auto-advanced-body">
                        <div className="pp-auto-modal-grid">
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="gh-watch-title">{tr("规则名称（选填）", "Rule Name (Optional)")}</label>
                            <input
                              id="gh-watch-title"
                              type="text"
                              className="pp-onboard-input"
                              value={ghWatchTitle}
                              placeholder={ghWatchRepo ? tr("监听 {repo}", "Watch {repo}", { repo: ghWatchRepo }) : tr("自动按仓库名生成", "Auto-generated from repository name")}
                              onChange={(e) => setGhWatchTitle(e.target.value)}
                            />
                          </div>
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="gh-watch-poll">{tr("轮询间隔（秒）", "Poll Interval (seconds)")}</label>
                            <input
                              id="gh-watch-poll"
                              type="number"
                              min={30}
                              max={3600}
                              className="pp-onboard-input"
                              value={ghWatchPollSec}
                              onChange={(e) => setGhWatchPollSec(Number(e.target.value) || 120)}
                            />
                          </div>
                        </div>

                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="gh-watch-labels">
                            {tr("仅监听指定标签（逗号分隔，留空监听全部）", "Watch only specific labels (comma-separated, leave blank for all)")}
                          </label>
                          <input
                            id="gh-watch-labels"
                            type="text"
                            className="pp-onboard-input"
                            value={ghWatchLabels}
                            placeholder={tr("例如 bug, help wanted", "e.g. bug, help wanted")}
                            onChange={(e) => setGhWatchLabels(e.target.value)}
                          />
                        </div>

                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="gh-watch-prompt">{tr("给伙伴的附加处理指令（选填）", "Extra instructions for Partner (Optional)")}</label>
                          <textarea
                            id="gh-watch-prompt"
                            className="pp-onboard-input"
                            rows={2}
                            value={ghWatchPrompt}
                            placeholder={tr("例如：优先定位报错模块、给出复现步骤确认问题，回答保持礼貌简洁。", "e.g. Identify the failing module first, confirm reproduction steps, and keep replies polite and concise.")}
                            onChange={(e) => setGhWatchPrompt(e.target.value)}
                          />
                        </div>

                        <div className="pp-auto-modal-grid">
                          {(activeProjects.length > 0 || selectedGhProject) && (
                            <div className="pp-onboard-field">
                              <label className="pp-onboard-label" htmlFor="gh-watch-project">{tr("所属项目", "Project")}</label>
                              <CapsuleSelect
                                id="gh-watch-project"
                                className="pp-onboard-select"
                                variant="compact"
                                selectedLabel={selectedGhProject ? selectedGhProject.name : tr("不归属项目", "No project")}
                                value={selectedGhProject ? ghWatchProjectId : ""}
                                onChange={(e) => setGhWatchProjectId(e.target.value)}
                              >
                                <option value="">{tr("不归属项目", "No project")}</option>
                                {projects.filter((p) => !p.archived || p.id === selectedGhProject?.id).map((p) => (
                                  <option key={p.id} value={p.id}>{p.archived ? tr("{name}（已归档）", "{name} (Archived)", { name: p.name }) : p.name}</option>
                                ))}
                              </CapsuleSelect>
                            </div>
                          )}

                          {pushEndpoints.length > 0 && (
                            <div className="pp-onboard-field">
                              <label className="pp-onboard-label" htmlFor="gh-watch-notify">{tr("完成后推送", "Notify on completion")}</label>
                              <CapsuleSelect
                                id="gh-watch-notify"
                                className="pp-onboard-select"
                                variant="compact"
                                selectedLabel={selectedGhNotify ? selectedGhNotify.label : tr("仅保留在工作台", "Workspace only")}
                                value={ghWatchNotifyRef}
                                onChange={(e) => setGhWatchNotifyRef(e.target.value)}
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
                              {tr("注：Keyline 自身发出的评论始终自动去重防循环；开启此项将额外忽略你在 GitHub 网页端亲自发的 Issue/评论", "Note: Comments posted by Keyline are always deduplicated to prevent loops. Enabling this also ignores issues/comments you post yourself on GitHub.")}
                            </span>
                          </div>
                          <Switch
                            checked={ghWatchIgnoreSelf}
                            aria-label={tr("忽略本人账号发起的动态", "Ignore activity from your own account")}
                            onChange={(e) => setGhWatchIgnoreSelf(e.target.checked)}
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
