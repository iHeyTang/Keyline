import type { GitHubCommentSummary, GitHubIssueSummary } from "./connectors/github-workspace.ts";
import type { GitHubWatchEventType, GitHubWatcher } from "./protocol.ts";

export interface DetectedGitHubWatcherEvent {
  watcher: GitHubWatcher;
  eventType: GitHubWatchEventType;
  signature: string;
  repo: string;
  issueNumber: number;
  title: string;
  authorLogin: string;
  body: string;
  htmlUrl: string;
  labels: string[];
  isPullRequest: boolean;
  commentId?: number;
  createdAt: string;
}

const TICK_INTERVAL_MS = 15_000;
const MIN_POLL_INTERVAL_SEC = 30;

function matchesLabels(itemLabels: readonly string[], filterLabels: readonly string[]): boolean {
  if (!filterLabels || filterLabels.length === 0) return true;
  const have = new Set(itemLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  return filterLabels.some((f) => have.has(f.trim().toLowerCase()));
}

export interface GitHubWatcherServiceDeps {
  listEnabled: () => GitHubWatcher[];
  getEndpointLogin: (endpointId: string) => string | undefined;
  isEndpointEnabled: (endpointId: string) => boolean;
  hasPostedExternalItem: (endpointId: string, itemId: string) => boolean;
  isProcessed: (watcherId: string, signature: string) => boolean;
  isSeeded: (watcherId: string) => boolean;
  markProcessed: (watcherId: string, signature: string, eventTitle: string, countIncrement: boolean) => void;
  recordPollState: (watcherId: string, status: { polledAt: number; error?: string | null }) => void;
  listRepoIssues: (params: {
    endpointId: string;
    repo: string;
    etag?: string;
    signal?: AbortSignal;
  }) => Promise<{ notModified: boolean; etag?: string; items: GitHubIssueSummary[] }>;
  listRepoComments: (params: {
    endpointId: string;
    repo: string;
    etag?: string;
    signal?: AbortSignal;
  }) => Promise<{ notModified: boolean; etag?: string; items: GitHubCommentSummary[] }>;
  getIssue?: (params: {
    endpointId: string;
    repo: string;
    issueNumber: number;
  }) => Promise<{ issue: GitHubIssueSummary; comments: GitHubCommentSummary[] }>;
  onEvent: (event: DetectedGitHubWatcherEvent) => void;
}

export class GitHubWatcherService {
  private readonly deps: GitHubWatcherServiceDeps;
  private readonly etags = new Map<string, string>();
  private readonly nextDueAt = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(deps: GitHubWatcherServiceDeps) {
    this.deps = deps;
  }

  start() {
    if (this.closed) return;
    this.sync();
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (!this.closed) void this.tickDue();
      }, TICK_INTERVAL_MS);
      this.timer.unref?.();
    }
    // Kick off initial seeding/poll asynchronously shortly after startup
    const bootTimer = setTimeout(() => {
      if (!this.closed) void this.tickDue();
    }, 2_500);
    bootTimer.unref?.();
  }

  sync() {
    if (this.closed) return;
    const enabled = this.deps.listEnabled();
    const activeIds = new Set(enabled.map((w) => w.id));
    for (const id of [...this.nextDueAt.keys()]) {
      if (!activeIds.has(id)) this.nextDueAt.delete(id);
    }
    const now = Date.now();
    for (const watcher of enabled) {
      if (!this.nextDueAt.has(watcher.id)) {
        // Seed unseeded watchers immediately on next tick; otherwise respect poll interval
        const intervalMs = Math.max(MIN_POLL_INTERVAL_SEC, watcher.pollIntervalSec || 120) * 1000;
        const due = !this.deps.isSeeded(watcher.id)
          ? now
          : (watcher.lastPolledAt ? watcher.lastPolledAt + intervalMs : now);
        this.nextDueAt.set(watcher.id, due);
      }
    }
  }

  async pollWatcherNow(watcherId: string): Promise<{ triggered: number; seeded: boolean; error?: string }> {
    if (this.closed) return { triggered: 0, seeded: false };
    const watcher = this.deps.listEnabled().find((w) => w.id === watcherId);
    if (!watcher) return { triggered: 0, seeded: false, error: "该监听规则未启用或不存在。" };
    return this.pollSingle(watcher, true);
  }

  private async tickDue() {
    if (this.closed) return;
    this.sync();
    const now = Date.now();
    const enabled = this.deps.listEnabled();
    for (const watcher of enabled) {
      if (this.closed) break;
      const due = this.nextDueAt.get(watcher.id) ?? 0;
      if (now < due) continue;
      await this.pollSingle(watcher, false);
    }
  }

  async pollSingle(
    watcher: GitHubWatcher,
    forceFresh = false,
  ): Promise<{ triggered: number; seeded: boolean; error?: string }> {
    if (this.closed || this.inFlight.has(watcher.id)) {
      return { triggered: 0, seeded: false };
    }
    if (!this.deps.isEndpointEnabled(watcher.endpointId)) {
      return { triggered: 0, seeded: false, error: "所选 GitHub 连接当前已停用。" };
    }

    const intervalMs = Math.max(MIN_POLL_INTERVAL_SEC, watcher.pollIntervalSec || 120) * 1000;
    this.inFlight.add(watcher.id);
    this.nextDueAt.set(watcher.id, Date.now() + intervalMs);

    try {
      const seedOnly = !this.deps.isSeeded(watcher.id);
      const wantIssues = watcher.events.includes("issues_opened") || watcher.events.includes("pr_opened");
      const wantComments = watcher.events.includes("issue_comments") || watcher.events.includes("pr_comments");
      const issuesEtagKey = `${watcher.id}:issues`;
      const commentsEtagKey = `${watcher.id}:comments`;

      const endpointLogin = (this.deps.getEndpointLogin(watcher.endpointId) ?? "").trim().toLowerCase();
      const issuesByNumber = new Map<number, GitHubIssueSummary>();
      let triggered = 0;

      if (wantIssues || wantComments) {
        const issueRes = await this.deps.listRepoIssues({
          endpointId: watcher.endpointId,
          repo: watcher.repo,
          etag: forceFresh || seedOnly ? undefined : this.etags.get(issuesEtagKey),
        });
        if (issueRes.etag) this.etags.set(issuesEtagKey, issueRes.etag);
        if (!issueRes.notModified) {
          for (const item of issueRes.items) {
            issuesByNumber.set(item.number, item);
          }
          // Process oldest-first so chronological order is preserved
          const orderedIssues = [...issueRes.items].reverse();
          for (const issue of orderedIssues) {
            const eventType: GitHubWatchEventType = issue.isPullRequest ? "pr_opened" : "issues_opened";
            if (!watcher.events.includes(eventType)) continue;
            if (!matchesLabels(issue.labels, watcher.labelFilter)) continue;

            const sig = `${issue.isPullRequest ? "pr" : "issue"}:${issue.id}`;
            if (this.deps.isProcessed(watcher.id, sig)) continue;
            if (this.deps.hasPostedExternalItem(watcher.endpointId, `issue:${issue.id}`)) {
              this.deps.markProcessed(watcher.id, sig, `#${issue.number} ${issue.title}`, false);
              continue;
            }
            if (seedOnly) {
              this.deps.markProcessed(watcher.id, sig, `#${issue.number} ${issue.title}`, false);
              continue;
            }
            if (watcher.ignoreSelf && endpointLogin && issue.authorLogin.toLowerCase() === endpointLogin) {
              this.deps.markProcessed(watcher.id, sig, `#${issue.number} ${issue.title}`, false);
              continue;
            }
            this.deps.markProcessed(watcher.id, sig, `#${issue.number} ${issue.title}`, true);
            triggered += 1;
            this.deps.onEvent({
              watcher,
              eventType,
              signature: sig,
              repo: watcher.repo,
              issueNumber: issue.number,
              title: issue.title,
              authorLogin: issue.authorLogin,
              body: issue.body,
              htmlUrl: issue.htmlUrl,
              labels: issue.labels,
              isPullRequest: issue.isPullRequest,
              createdAt: issue.createdAt,
            });
          }
        }
      }

      if (wantComments) {
        const commentRes = await this.deps.listRepoComments({
          endpointId: watcher.endpointId,
          repo: watcher.repo,
          etag: forceFresh || seedOnly ? undefined : this.etags.get(commentsEtagKey),
        });
        if (commentRes.etag) this.etags.set(commentsEtagKey, commentRes.etag);
        if (!commentRes.notModified) {
          const orderedComments = [...commentRes.items].reverse();
          for (const comment of orderedComments) {
            const sig = `comment:${comment.id}`;
            if (this.deps.isProcessed(watcher.id, sig)) continue;
            // Hard self-echo guard: NEVER re-trigger on comments posted by Keyline itself
            if (this.deps.hasPostedExternalItem(watcher.endpointId, sig)) {
              this.deps.markProcessed(watcher.id, sig, `#${comment.issueNumber} 评论`, false);
              continue;
            }
            if (seedOnly) {
              this.deps.markProcessed(watcher.id, sig, `#${comment.issueNumber} 评论`, false);
              continue;
            }
            if (watcher.ignoreSelf && endpointLogin && comment.authorLogin.toLowerCase() === endpointLogin) {
              this.deps.markProcessed(watcher.id, sig, `#${comment.issueNumber} 评论`, false);
              continue;
            }

            let parent = issuesByNumber.get(comment.issueNumber);
            if (!parent && this.deps.getIssue && comment.issueNumber > 0) {
              try {
                const fetched = await this.deps.getIssue({
                  endpointId: watcher.endpointId,
                  repo: watcher.repo,
                  issueNumber: comment.issueNumber,
                });
                parent = fetched.issue;
                issuesByNumber.set(parent.number, parent);
              } catch {
                // Continue best-effort if parent lookup fails
              }
            }
            const isPr = parent ? parent.isPullRequest : comment.htmlUrl.includes("/pull/");
            const eventType: GitHubWatchEventType = isPr ? "pr_comments" : "issue_comments";
            if (!watcher.events.includes(eventType)) continue;
            const labels = parent?.labels ?? [];
            if (watcher.labelFilter.length > 0 && !matchesLabels(labels, watcher.labelFilter)) continue;

            const title = parent?.title || `${isPr ? "PR" : "Issue"} #${comment.issueNumber}`;
            this.deps.markProcessed(watcher.id, sig, `#${comment.issueNumber} ${title}`, true);
            triggered += 1;
            this.deps.onEvent({
              watcher,
              eventType,
              signature: sig,
              repo: watcher.repo,
              issueNumber: comment.issueNumber,
              title,
              authorLogin: comment.authorLogin,
              body: comment.body,
              htmlUrl: comment.htmlUrl,
              labels,
              isPullRequest: isPr,
              commentId: comment.id,
              createdAt: comment.createdAt,
            });
          }
        }
      }

      this.deps.recordPollState(watcher.id, { polledAt: Date.now(), error: null });
      return { triggered, seeded: seedOnly };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.recordPollState(watcher.id, { polledAt: Date.now(), error: msg });
      return { triggered: 0, seeded: false, error: msg };
    } finally {
      this.inFlight.delete(watcher.id);
    }
  }

  close() {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
