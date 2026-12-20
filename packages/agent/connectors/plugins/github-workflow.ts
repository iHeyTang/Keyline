import { randomUUID } from "node:crypto";
import { boundText, type StagedActionRecord, type ExternalSignal, type SignalFlowRule } from "../../protocol.ts";
import type { GitHubCommentSummary, GitHubIssueSummary } from "./github-workspace.ts";

export interface GitHubSignalDeps {
  listGitHubIssues?: (params: {
    endpointId: string;
    repo: string;
    etag?: string;
  }) => Promise<{ notModified: boolean; etag?: string; items: GitHubIssueSummary[] }>;
  listGitHubComments?: (params: {
    endpointId: string;
    repo: string;
    etag?: string;
  }) => Promise<{ notModified: boolean; etag?: string; items: GitHubCommentSummary[] }>;
  getGitHubEndpointLogin?: (endpointId: string) => string | undefined;
}

export function pollGitHubSource(flow: SignalFlowRule, deps: GitHubSignalDeps, helpers: {
  etags: Map<string,string>; forceFresh: boolean; computeSignalFingerprint(payload:unknown):string; now:number;
}) {
  const src = flow.source;
  if (src.kind !== "github_repo") return;
  const {etags,forceFresh,computeSignalFingerprint,now} = helpers;
  return (async () => {
      if (!deps.listGitHubIssues) {
        return { signals: [], error: "GitHub 数据源适配器未启用。" };
      }
      const events = src.events?.length ? src.events : ["issues_opened", "issue_comments"];
      const wantIssues = events.includes("issues_opened") || events.includes("pr_opened");
      const wantComments = events.includes("issue_comments") || events.includes("pr_comments");
      const selfLogin = (deps.getGitHubEndpointLogin?.(src.endpointId) ?? "").trim().toLowerCase();
      const signals: ExternalSignal[] = [];

      if (wantIssues) {
        const etagKey = JSON.stringify([flow.id, src.endpointId, src.repo, "issues"]);
        const res = await deps.listGitHubIssues({
          endpointId: src.endpointId,
          repo: src.repo,
          etag: forceFresh ? undefined : etags.get(etagKey),
        });
        if (res.etag) etags.set(etagKey, res.etag);
        if (!res.notModified) {
          for (const issue of [...res.items].reverse()) {
            const evType = issue.isPullRequest ? "pr_opened" : "issues_opened";
            if (!events.includes(evType)) continue;
            if (src.ignoreSelf !== false && selfLogin && issue.authorLogin.toLowerCase() === selfLogin) continue;
            if (src.labelFilter?.length) {
              const have = new Set(issue.labels.map((l) => l.toLowerCase()));
              if (!src.labelFilter.some((f) => have.has(f.toLowerCase()))) continue;
            }
            signals.push({
              id: `sig:${randomUUID()}`,
              sourceKind: "github_repo",
              sourceId: flow.id,
              entityKey: `github:${src.repo}:${issue.isPullRequest ? "pr" : "issue"}:${issue.id}`,
              fingerprint: computeSignalFingerprint({ title: issue.title, body: issue.body, labels: issue.labels, state: issue.state }),
              eventType: "triggered",
              title: `#${issue.number} ${issue.title}`,
              summary: boundText(issue.body || issue.title, 500),
              url: issue.htmlUrl,
              payload: {
                eventType: evType,
                repo: src.repo,
                issueNumber: issue.number,
                title: issue.title,
                body: issue.body,
                authorLogin: issue.authorLogin,
                labels: issue.labels,
                isPullRequest: issue.isPullRequest,
                state: issue.state,
              },
              originRef: {
                platform: "github",
                endpointId: src.endpointId,
                repo: src.repo,
                issueNumber: issue.number,
                url: issue.htmlUrl,
              },
              occurredAt: Date.parse(issue.createdAt) || now,
            });
          }
        }
      }

      if (wantComments && deps.listGitHubComments) {
        const etagKey = JSON.stringify([flow.id, src.endpointId, src.repo, "comments"]);
        const res = await deps.listGitHubComments({
          endpointId: src.endpointId,
          repo: src.repo,
          etag: forceFresh ? undefined : etags.get(etagKey),
        });
        if (res.etag) etags.set(etagKey, res.etag);
        if (!res.notModified) {
          for (const comment of [...res.items].reverse()) {
            if (src.ignoreSelf !== false && selfLogin && comment.authorLogin.toLowerCase() === selfLogin) continue;
            signals.push({
              id: `sig:${randomUUID()}`,
              sourceKind: "github_repo",
              sourceId: flow.id,
              entityKey: `github:${src.repo}:comment:${comment.id}`,
              fingerprint: computeSignalFingerprint({ body: comment.body }),
              eventType: "triggered",
              title: `#${comment.issueNumber} 新评论 (@${comment.authorLogin})`,
              summary: boundText(comment.body, 500),
              url: comment.htmlUrl,
              payload: {
                eventType: "issue_comments",
                repo: src.repo,
                issueNumber: comment.issueNumber,
                commentId: comment.id,
                authorLogin: comment.authorLogin,
                body: comment.body,
              },
              originRef: {
                platform: "github",
                endpointId: src.endpointId,
                repo: src.repo,
                issueNumber: comment.issueNumber,
                commentId: comment.id,
                url: comment.htmlUrl,
              },
              occurredAt: Date.parse(comment.createdAt) || now,
            });
          }
        }
      }

      return { signals };
    })();
}

export interface GitHubStagedDeps {
  commentGitHubIssue: (params: {
    endpointId?: string;
    repo: string;
    issueNumber: number;
    body: string;
  }) => Promise<{ ok: boolean; htmlUrl?: string; error?: string }>;
}

export function dispatchGitHubAction(
  action: StagedActionRecord, params: Record<string,unknown>, deps: GitHubStagedDeps, helpers:{asString(value:unknown):string},
) {
  if (action.actionType !== "github_issue_comment") return;
  const {asString} = helpers;
  return (async () => {
    const repo = asString(params.repo);
    const issueNumber = Number(params.issueNumber);
    const body = asString(params.body);
    if (!repo || !Number.isFinite(issueNumber) || !body) {
      throw new Error("GitHub 评论需要 repo、issueNumber 和 body。");
    }
    const res = await deps.commentGitHubIssue({
      ...(asString(params.endpointId) ? { endpointId: asString(params.endpointId) } : {}),
      repo,
      issueNumber: Math.floor(issueNumber),
      body,
    });
    if (!res.ok) throw new Error(res.error || "发表 GitHub 评论失败。");
    return { ok: true, ...(res.htmlUrl ? { htmlUrl: res.htmlUrl } : {}) };
  })();
}
