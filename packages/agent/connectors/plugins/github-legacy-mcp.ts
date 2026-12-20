import { UNHANDLED_MCP_TOOL, type McpRunGrant, type McpToolContext, type McpToolsetId } from "../../mcp/types.ts";
import type { LegacyToolRegistration } from "./bundled-legacy.ts";
import type { PlatformEndpoint } from "../types.ts";
import { githubReplyTarget } from "./github-watch.ts";

function selectWriteAccount(ctx: McpToolContext, id: unknown) {
  const explicit = typeof id === "string" ? id.trim() : "";
  const choices = ctx.store.connectors.listEndpoints("github").filter(ep =>
    ep.enabled && (!explicit || ep.id === explicit));
  if (choices.length !== 1) throw new Error("请明确选择一个已启用的 GitHub 账号。");
  const chosen = choices[0]!;
  if (chosen.status && chosen.status !== "connected") throw new Error("GitHub 账号尚未完成验证，请验证后再写入。");
  return chosen;
}

function confirmWriteAccount(ctx: McpToolContext, chosen: PlatformEndpoint) {
  const current = ctx.store.connectors.getEndpoint(chosen.id);
  if (!current?.enabled || (current.status && current.status !== "connected") || current.platform !== chosen.platform ||
      githubReplyTarget(current,"",0) !== githubReplyTarget(chosen,"",0))
    throw new Error("审批期间 GitHub 账号已变更，请重新确认。");
}

export const githubLegacyTools = {
  slug:"keyline-connector-github",
  platform:"github",
  stagedActions: [] as readonly string[],
  acceptsTool:(name:string) => name.startsWith("github_"),
  register(ctx:McpToolContext,grant:McpRunGrant,unlocked:Set<McpToolsetId>,register:LegacyToolRegistration) {
    const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
    const hot = grant.hotContext ?? {};
  // --- Toolset: github ---
  if (ctx.callbacks.onGitHubStatus && isOwner) {
    const githubEndpoints = ctx.store.connectors.listEndpoints("github").filter((ep) => ep.enabled);
    if (githubEndpoints.length > 0) {
      const exposeGithubHot = Boolean(hot.github || unlocked.has("github"));
      const exposeGithubAll = unlocked.has("github");

      register(
        {
          name: "github_repo_list",
          description: "List accessible GitHub repositories for a connected account.",
          inputSchema: {
            type: "object",
            properties: {
              endpointId: { type: "string" },
              query: { type: "string" },
              perPage: { type: "integer" },
              page: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
        { expose: exposeGithubHot, toolset: "github" },
      );

      register(
        {
          name: "github_issue_list",
          description: "List Issues/PRs in a repo (`repo: 'owner/repo'`), or pass `query` to search GitHub Issues/PRs.",
          inputSchema: {
            type: "object",
            properties: {
              repo: { type: "string" },
              query: { type: "string", description: "Optional search query (runs GitHub issue search)." },
              state: { type: "string", enum: ["open", "closed", "all"] },
              labels: { type: "array", items: { type: "string" } },
              perPage: { type: "integer" },
              includePullRequests: { type: "boolean" },
              endpointId: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        { expose: exposeGithubHot, toolset: "github" },
      );

      register(
        {
          name: "github_issue_read",
          description: "Read details and comments of a GitHub Issue or PR.",
          inputSchema: {
            type: "object",
            properties: {
              repo: { type: "string" },
              issueNumber: { type: "integer" },
              includeComments: { type: "boolean" },
              maxComments: { type: "integer" },
              endpointId: { type: "string" },
            },
            required: ["repo", "issueNumber"],
            additionalProperties: false,
          },
        },
        { expose: exposeGithubHot, toolset: "github" },
      );

      register(
        {
          name: "github_pr_read",
          description: "Read Pull Request metadata, branch refs, and changed files/diff patches.",
          inputSchema: {
            type: "object",
            properties: {
              repo: { type: "string" },
              pullNumber: { type: "integer" },
              includeFiles: { type: "boolean" },
              maxFiles: { type: "integer" },
              endpointId: { type: "string" },
            },
            required: ["repo", "pullNumber"],
            additionalProperties: false,
          },
        },
        { expose: exposeGithubHot, toolset: "github" },
      );

      register(
        {
          name: "github_issue_comment",
          description: "Post a Markdown comment on a GitHub Issue or PR (requires approval unless auto_reply watcher).",
          inputSchema: {
            type: "object",
            properties: {
              repo: { type: "string" },
              issueNumber: { type: "integer" },
              body: { type: "string" },
              endpointId: { type: "string" },
            },
            required: ["repo", "issueNumber", "body"],
            additionalProperties: false,
          },
        },
        { expose: exposeGithubHot, toolset: "github" },
      );

      register(
        {
          name: "github_connections_status",
          description: "List software-level GitHub account connections (`endpointId`, login, API base URL, scopes).",
          inputSchema: {
            type: "object",
            properties: { endpointId: { type: "string" } },
            additionalProperties: false,
          },
        },
        { expose: exposeGithubAll, toolset: "github" },
      );

      register(
        {
          name: "github_issue_create",
          description: "Create a new GitHub Issue in a repository (requires owner approval).",
          inputSchema: {
            type: "object",
            properties: {
              repo: { type: "string" },
              title: { type: "string" },
              body: { type: "string" },
              labels: { type: "array", items: { type: "string" } },
              endpointId: { type: "string" },
            },
            required: ["repo", "title"],
            additionalProperties: false,
          },
        },
        { expose: exposeGithubAll, toolset: "github" },
      );

      register(
        {
          name: "github_watcher_list",
          description: "List GitHub repository event watchers configured in Automation Center.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        { expose: exposeGithubAll, toolset: "github" },
      );
    }
  }

  },
  async handle(ctx:McpToolContext,grant:McpRunGrant,name:string,args:Record<string,unknown>) {
    switch (name) {
      case "github_connections_status": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查看软件级 GitHub 连接状态。");
        }
        if (!ctx.callbacks.onGitHubStatus) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        return ctx.callbacks.onGitHubStatus({ ...(endpointId ? { endpointId } : {}) });
      }

      case "github_repo_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可列出 GitHub 仓库。");
        }
        if (!ctx.callbacks.onGitHubRepoList) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;
        const perPage = typeof args.perPage === "number" && Number.isFinite(args.perPage) ? Math.floor(args.perPage) : undefined;
        const page = typeof args.page === "number" && Number.isFinite(args.page) ? Math.floor(args.page) : undefined;
        return ctx.callbacks.onGitHubRepoList({
          ...(endpointId ? { endpointId } : {}),
          ...(query ? { query } : {}),
          ...(perPage !== undefined ? { perPage } : {}),
          ...(page !== undefined ? { page } : {}),
        });
      }

      case "github_issue_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取 GitHub Issue 列表。");
        }
        if (!ctx.callbacks.onGitHubIssueList) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const repo = String(args.repo ?? "").trim();
        if (!repo) throw new Error("请提供仓库名称（owner/repo）。");
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const state = args.state === "closed" || args.state === "all" ? args.state : "open";
        const labels = Array.isArray(args.labels) ? args.labels.map(String).map((s) => s.trim()).filter(Boolean) : undefined;
        const perPage = typeof args.perPage === "number" && Number.isFinite(args.perPage) ? Math.floor(args.perPage) : undefined;
        return ctx.callbacks.onGitHubIssueList({
          ...(endpointId ? { endpointId } : {}),
          repo,
          state,
          ...(labels?.length ? { labels } : {}),
          ...(perPage !== undefined ? { perPage } : {}),
          includePullRequests: args.includePullRequests !== false,
        });
      }

      case "github_issue_read": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取 GitHub Issue 详情。");
        }
        if (!ctx.callbacks.onGitHubIssueRead) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const issueNumber = Number(args.issueNumber);
        if (!repo || !Number.isFinite(issueNumber) || issueNumber <= 0) {
          throw new Error("请提供有效的 repo（owner/repo）和 issueNumber。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const maxComments = typeof args.maxComments === "number" && Number.isFinite(args.maxComments) ? Math.floor(args.maxComments) : undefined;
        return ctx.callbacks.onGitHubIssueRead({
          ...(endpointId ? { endpointId } : {}),
          repo,
          issueNumber: Math.floor(issueNumber),
          includeComments: args.includeComments !== false,
          ...(maxComments !== undefined ? { maxComments } : {}),
        });
      }

      case "github_pr_read": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取 GitHub Pull Request 详情。");
        }
        if (!ctx.callbacks.onGitHubPrRead) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const pullNumber = Number(args.pullNumber);
        if (!repo || !Number.isFinite(pullNumber) || pullNumber <= 0) {
          throw new Error("请提供有效的 repo（owner/repo）和 pullNumber。");
        }
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const maxFiles = typeof args.maxFiles === "number" && Number.isFinite(args.maxFiles) ? Math.floor(args.maxFiles) : undefined;
        return ctx.callbacks.onGitHubPrRead({
          ...(endpointId ? { endpointId } : {}),
          repo,
          pullNumber: Math.floor(pullNumber),
          includeFiles: args.includeFiles !== false,
          ...(maxFiles !== undefined ? { maxFiles } : {}),
        });
      }

      case "github_issue_search": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可搜索 GitHub Issue。");
        }
        if (!ctx.callbacks.onGitHubIssueSearch) {
          throw new Error("当前运行时未启用 GitHub 桥接能力。");
        }
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("请提供搜索关键词 query。");
        const repo = typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        const perPage = typeof args.perPage === "number" && Number.isFinite(args.perPage) ? Math.floor(args.perPage) : undefined;
        return ctx.callbacks.onGitHubIssueSearch({
          ...(endpointId ? { endpointId } : {}),
          query,
          ...(repo ? { repo } : {}),
          ...(perPage !== undefined ? { perPage } : {}),
        });
      }

      case "github_issue_comment": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可向 GitHub 发表评论。");
        }
        if (!ctx.callbacks.onGitHubIssueComment) {
          throw new Error("当前运行时未启用 GitHub 评论能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const issueNumber = Number(args.issueNumber);
        const body = String(args.body ?? "").trim();
        if (!repo || !Number.isSafeInteger(issueNumber) || issueNumber <= 0 || !body) {
          throw new Error("请提供有效的 repo、issueNumber 和评论内容 body。");
        }
        const chosen = selectWriteAccount(ctx, args.endpointId);
        const endpointId = chosen?.id;

        // Approval covers the exact principal and resource recorded on dispatch.
        let skipApproval = false;
        if (grant.taskId) {
          const reqId = ctx.store.background.taskRequestId(grant.taskId);
          const m = reqId?.match(/^ghwatch:(ghwatch:[^:]+):/);
          if (m) {
            try {
              const w = ctx.store.background.githubWatcher(m[1]!);
              const ep = endpointId ? ctx.store.connectors.getEndpoint(endpointId) : undefined;
              if (w.enabled && w.replyMode === "auto_reply" && w.endpointId === endpointId &&
                  ep?.enabled && ep.platform === "github" && w.repo.toLowerCase() === repo.toLowerCase() &&
                  reqId?.endsWith(":target:" + githubReplyTarget(ep,repo,issueNumber))) {
                skipApproval = true;
              }
            } catch { /* ignore */ }
          }
        }

        if (!skipApproval) {
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "external_send",
            title: `确认使用 ${chosen.label} 回复 GitHub ${repo} #${Math.floor(issueNumber)}`,
            detail: {
              toolName: "github_issue_comment",
              repo,
              issueNumber: Math.floor(issueNumber),
              ...(endpointId ? { endpointId } : {}),
              text: body,
            },
          });
          if (decision !== "approved") {
            throw new Error("用户已取消向 GitHub 发表评论。");
          }
        }

        confirmWriteAccount(ctx, chosen);
        return ctx.callbacks.onGitHubIssueComment({
          ...(endpointId ? { endpointId } : {}),
          repo,
          issueNumber: Math.floor(issueNumber),
          body,
        });
      }

      case "github_issue_create": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可创建 GitHub Issue。");
        }
        if (!ctx.callbacks.onGitHubIssueCreate) {
          throw new Error("当前运行时未启用 GitHub 创建 Issue 能力。");
        }
        const repo = String(args.repo ?? "").trim();
        const title = String(args.title ?? "").trim();
        if (!repo || !title) throw new Error("请提供 repo（owner/repo）和 Issue 标题 title。");
        const body = typeof args.body === "string" ? args.body.trim() : undefined;
        const labels = Array.isArray(args.labels) ? args.labels.map(String).map((s) => s.trim()).filter(Boolean) : undefined;
        const chosen = selectWriteAccount(ctx, args.endpointId);
        const endpointId = chosen?.id;

        const decision = await ctx.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "external_send",
          title: `确认使用 ${chosen.label} 在 GitHub ${repo} 创建 Issue：${title.slice(0, 60)}`,
          detail: {
            toolName: "github_issue_create",
            repo,
            title,
            ...(body ? { text: body } : {}),
            ...(labels?.length ? { labels } : {}),
            ...(endpointId ? { endpointId } : {}),
          },
        });
        if (decision !== "approved") {
          throw new Error("用户已取消创建 GitHub Issue。");
        }

        confirmWriteAccount(ctx, chosen);
        return ctx.callbacks.onGitHubIssueCreate({
          ...(endpointId ? { endpointId } : {}),
          repo,
          title,
          ...(body ? { body } : {}),
          ...(labels?.length ? { labels } : {}),
        });
      }

      case "github_watcher_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查看 GitHub 仓库监听规则。");
        }
        return ctx.store.background.listGitHubWatchers(grant.agent.orgId);
      }

      default:return UNHANDLED_MCP_TOOL;
    }
  },
};
