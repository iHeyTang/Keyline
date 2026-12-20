import type { AgentStore } from "../../store.ts";
import type { ConnectorManager } from "../connector-manager.ts";
import { DEFAULT_SECRETARY_CHANNEL_ID, type GitHubWatcherInput, type GitHubWatchEventType, type GitHubWatchReplyMode } from "../../protocol.ts";
import { validation } from "../../engine-helpers.ts";
import { githubWatchTask } from "./github-watch.ts";
import { GitHubWatcherService, type DetectedGitHubWatcherEvent } from "./github-watcher.ts";
import { inspectGhCliStatus, parseGitHubRepoSlug, readGhCliToken } from "./github-workspace.ts";
import type { GitHubSignalDeps } from "./github-workflow.ts";

export class GitHubRuntime {
  readonly service: GitHubWatcherService;
  private readonly store: AgentStore;
  private readonly connectors: ConnectorManager;
  private readonly host: {
    changed(channelId?:string):void;
    wake():void;
    isClosed():boolean;
    removed(id:string):void;
  };

  constructor(store: AgentStore, connectors: ConnectorManager, host: GitHubRuntime["host"]) {
    this.store = store;
    this.connectors = connectors;
    this.host = host;
    this.service = new GitHubWatcherService({
      listEnabled: () => this.store.background.listGitHubWatchers().filter((w) => w.enabled),
      getEndpointLogin: (endpointId) => {
        const ep = this.store.connectors.getEndpoint(endpointId);
        return ep?.config.githubLogin || ep?.externalActorName;
      },
      isEndpointEnabled: (endpointId) => {
        const ep = this.store.connectors.getEndpoint(endpointId);
        return Boolean(ep && ep.platform === "github" && ep.enabled);
      },
      hasPostedExternalItem: (endpointId, itemId) => this.connectors.hasPostedExternalItem(endpointId, itemId),
      isProcessed: (watcherId, signature) => this.store.background.isGitHubWatcherEventProcessed(watcherId, signature),
      isSeeded: (watcherId) => this.store.background.isGitHubWatcherSeeded(watcherId),
      markProcessed: (watcherId, signature, title, countIncrement) => {
        this.store.background.markGitHubWatcherEventProcessed(watcherId, signature, title, countIncrement, Date.now());
      },
      recordPollState: (watcherId, status) => {
        this.store.background.recordGitHubWatcherPollState(watcherId, status);
      },
      listRepoIssues: (params) => this.connectors.listGitHubIssues({
        endpointId: params.endpointId,
        repo: params.repo,
        state: "open",
        perPage: 30,
        includePullRequests: true,
        etag: params.etag,
        signal: params.signal,
      }),
      listRepoComments: (params) => this.connectors.listGitHubRepoComments({
        endpointId: params.endpointId,
        repo: params.repo,
        perPage: 30,
        etag: params.etag,
        signal: params.signal,
      }),
      getIssue: (params) => this.connectors.getGitHubIssue({
        endpointId: params.endpointId,
        repo: params.repo,
        issueNumber: params.issueNumber,
        includeComments: false,
      }),
      onEvent: (event) => {
        void this.handleGitHubWatcherEvent(event);
      },
    });
  }

  signals(): GitHubSignalDeps {
    return {
      listGitHubIssues: (params) => this.connectors.listGitHubIssues({
        endpointId: params.endpointId,
        repo: params.repo,
        state: "open",
        perPage: 30,
        includePullRequests: true,
        etag: params.etag,
      }),
      listGitHubComments: (params) => this.connectors.listGitHubRepoComments({
        endpointId: params.endpointId,
        repo: params.repo,
        perPage: 30,
        etag: params.etag,
      }),
      getGitHubEndpointLogin: (endpointId) => {
        const ep = this.store.connectors.getEndpoint(endpointId);
        return ep?.config.githubLogin || ep?.externalActorName;
      },
    };
  }

  summaryTarget(requestId: string | undefined, title: string) {
    const match = requestId?.match(/^ghwatch:(ghwatch:[^:]+):/);
    if (!match) return;
    try {
      const watcher = this.store.background.githubWatcher(match[1]!);
      if (watcher?.enabled && watcher.notifyConnectorBindingId) {
        return {
          bindingId: watcher.notifyConnectorBindingId,
          explicitChatId: watcher.notifyExternalChatId,
          header: `【GitHub 监听处理完成】${title}`,
        };
      }
    } catch { /* The watcher may have been removed while its job was running. */ }
  }

  removeEndpoint(endpointId:string) {
    // Disable any GitHub watchers tied to this deleted endpoint so they never spin with stale IDs
    for (const w of this.store.background.listGitHubWatchers()) {
      if (w.endpointId === endpointId && w.enabled) {
        this.store.background.setGitHubWatcherEnabled(w.id, false, Date.now());
      }
    }
  }

  handle(method:string, args:Record<string,unknown>) {
    switch (method) {
      case "github_status": {
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        return this.connectors.getGitHubWorkspaceStatus({ ...(endpointId ? { endpointId } : {}) });
      }
      case "github_repos_list": {
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;
        const perPage = typeof args.perPage === "number" && Number.isFinite(args.perPage) ? Math.floor(args.perPage) : undefined;
        const page = typeof args.page === "number" && Number.isFinite(args.page) ? Math.floor(args.page) : undefined;
        return this.connectors.listGitHubRepos({
          ...(endpointId ? { endpointId } : {}),
          ...(query ? { query } : {}),
          ...(perPage !== undefined ? { perPage } : {}),
          ...(page !== undefined ? { page } : {}),
        });
      }
      case "github_gh_cli_inspect": {
        const hostname = typeof args.hostname === "string" && args.hostname.trim() ? args.hostname.trim() : "github.com";
        return inspectGhCliStatus(hostname);
      }
      case "github_gh_cli_import": {
        const hostname = typeof args.hostname === "string" && args.hostname.trim() ? args.hostname.trim() : "github.com";
        const requestedLabel = typeof args.label === "string" && args.label.trim()
          ? args.label.trim().slice(0, 80)
          : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        return (async () => {
          const { token, login } = await readGhCliToken(hostname);
          const isEnterprise = hostname.toLowerCase() !== "github.com";
          const apiBaseUrl = isEnterprise ? `https://${hostname}/api/v3` : "https://api.github.com";
          const webBaseUrl = isEnterprise ? `https://${hostname}` : "https://github.com";
          const label = requestedLabel ?? (login ? `GitHub · @${login}` : "GitHub（gh CLI）");
          const saved = await this.connectors.upsertEndpoint({
            ...(endpointId ? { endpointId } : {}),
            platform: "github",
            identityKind: "user_oauth",
            label,
            enabled: true,
            config: {
              githubApiBaseUrl: apiBaseUrl,
              githubWebBaseUrl: webBaseUrl,
              ...(login ? { githubLogin: login } : {}),
              githubAuthKind: "gh_cli",
            },
            secrets: { githubToken: token },
          });
          this.service.sync();
          this.host.changed();
          return saved;
        })();
      }
      case "github_watchers_list": {
        const orgId = typeof args.orgId === "string" && args.orgId.trim()
          ? args.orgId.trim()
          : (this.store.workspace.getActiveOrganizationId() ?? undefined);
        return this.store.background.listGitHubWatchers(orgId);
      }
      case "github_watcher_create": {
        const orgId = typeof args.orgId === "string" && args.orgId.trim()
          ? args.orgId.trim()
          : (this.store.workspace.getActiveOrganizationId() ?? undefined);
        const input = this.parseGitHubWatcherInput(args);
        const created = this.store.background.createGitHubWatcher({ ...input, ...(orgId ? { orgId } : {}) }, Date.now());
        this.service.sync();
        // Seed initial state asynchronously so old historical issues don't fire on first enable
        void this.service.pollSingle(created, false).then(() => {
          if (!this.host.isClosed()) this.host.changed();
        }).catch(() => {});
        this.host.changed();
        return created;
      }
      case "github_watcher_update": {
        const id = validation(args.watcherId, "GitHub 监听标识", 80);
        const input = this.parseGitHubWatcherInput(args);
        const updated = this.store.background.updateGitHubWatcher(id, input, Date.now());
        this.service.sync();
        this.host.changed();
        return updated;
      }
      case "github_watcher_set_enabled": {
        const id = validation(args.watcherId, "GitHub 监听标识", 80);
        if (typeof args.enabled !== "boolean") throw new Error("监听启停状态无效。");
        const updated = this.store.background.setGitHubWatcherEnabled(id, args.enabled, Date.now());
        this.service.sync();
        this.host.changed();
        return updated;
      }
      case "github_watcher_delete": {
        const id = validation(args.watcherId, "GitHub 监听标识", 80);
        this.store.background.deleteGitHubWatcher(id);
        this.host.removed(id);
        this.service.sync();
        this.host.changed();
        return { deleted: true };
      }
      case "github_watcher_poll_now": {
        const id = validation(args.watcherId, "GitHub 监听标识", 80);
        return this.service.pollWatcherNow(id).then((res) => {
          this.host.changed();
          if (res.triggered > 0) this.host.wake();
          return res;
        });
      }
      default: throw new Error("未知的仓库操作");
    }
  }

  private parseGitHubWatcherInput(args: Record<string, unknown>): GitHubWatcherInput {
    const endpointId = validation(args.endpointId, "GitHub 连接标识", 120);
    const ep = this.store.connectors.getEndpoint(endpointId);
    if (!ep?.enabled || ep.platform !== "github") {
      throw new Error("未找到对应的 GitHub 外部连接，请先在「设置 → 外部连接」接入 GitHub。");
    }
    const repo = parseGitHubRepoSlug(validation(args.repo, "GitHub 仓库", 200));
    const rawTitle = typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 120) : `监听 ${repo}`;
    const validEventSet = new Set<GitHubWatchEventType>(["issues_opened", "issue_comments", "pr_opened", "pr_comments"]);
    const events = Array.isArray(args.events)
      ? args.events.filter((e): e is GitHubWatchEventType => typeof e === "string" && validEventSet.has(e as GitHubWatchEventType))
      : undefined;
    const labelFilter = Array.isArray(args.labelFilter)
      ? args.labelFilter.map((s) => String(s).trim()).filter(Boolean)
      : (typeof args.labelFilter === "string"
        ? args.labelFilter.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)
        : undefined);
    const replyMode: GitHubWatchReplyMode =
      args.replyMode === "auto_reply" || args.replyMode === "notify_only" ? args.replyMode : "require_approval";
    const pollIntervalSec = typeof args.pollIntervalSec === "number" && Number.isFinite(args.pollIntervalSec)
      ? Math.max(30, Math.min(3600, Math.round(args.pollIntervalSec)))
      : undefined;
    return {
      title: rawTitle,
      endpointId,
      repo,
      ...(events?.length ? { events } : {}),
      ...(labelFilter !== undefined ? { labelFilter } : {}),
      ...(typeof args.ignoreSelf === "boolean" ? { ignoreSelf: args.ignoreSelf } : {}),
      ...(pollIntervalSec !== undefined ? { pollIntervalSec } : {}),
      replyMode,
      ...(typeof args.promptTemplate === "string" ? { promptTemplate: args.promptTemplate.trim().slice(0, 4_000) } : {}),
      ...(typeof args.targetAgentId === "string" && args.targetAgentId.trim() ? { targetAgentId: args.targetAgentId.trim() } : {}),
      ...(typeof args.projectId === "string" && args.projectId.trim()
        ? { projectId: args.projectId.trim() }
        : (args.projectId === null ? { projectId: null } : {})),
      ...(typeof args.channelId === "string" && args.channelId.trim() ? { channelId: args.channelId.trim() } : {}),
      ...(typeof args.notifyConnectorBindingId === "string" && args.notifyConnectorBindingId.trim()
        ? { notifyConnectorBindingId: args.notifyConnectorBindingId.trim() }
        : {}),
      ...(typeof args.notifyExternalChatId === "string" && args.notifyExternalChatId.trim()
        ? { notifyExternalChatId: args.notifyExternalChatId.trim() }
        : {}),
    };
  }

  private async handleGitHubWatcherEvent(event: DetectedGitHubWatcherEvent) {
    if (this.host.isClosed()) return;
    const { watcher } = event;
    const projectDefaultAgentId = watcher.projectId
      ? this.store.workspace.listProjects(true, watcher.orgId).find((p) => p.id === watcher.projectId)?.defaultAgentId
      : undefined;
    const targetAgentId = watcher.targetAgentId
      ?? projectDefaultAgentId
      ?? this.store.workspace.findSecretaryAgent(watcher.orgId)?.id;
    const channelId = watcher.channelId ?? DEFAULT_SECRETARY_CHANNEL_ID;

    const endpoint = this.store.connectors.getEndpoint(watcher.endpointId);
    if (!endpoint?.enabled || endpoint.platform !== "github") return;
    try {
      const now = Date.now();
      this.store.createBackgroundTask({
        orgId: watcher.orgId,
        ...(watcher.projectId ? { projectId: watcher.projectId } : {}),
        ...githubWatchTask(event, endpoint, now),
        channelId,
        assigneeAgentId: targetAgentId,
        ownerAgentId: targetAgentId,
      });
      this.host.changed(channelId);
      this.host.wake();
    } catch { /* non-fatal */ }
  }

}
