import { createHash } from "node:crypto";
import type { DetectedGitHubWatcherEvent } from "../../github-watcher.ts";
import type { PlatformEndpoint } from "../types.ts";

// The durable task request id carries the original target. Old tasks without
// this scope remain readable, but require interactive confirmation for writes.
export function githubReplyTarget(ep: PlatformEndpoint, repo: string, issue: number) {
  return createHash("sha256").update(JSON.stringify([
    ep.id, ep.externalAppId, ep.externalActorId, ep.config.githubApiBaseUrl ?? ep.config.domain,
    repo.toLowerCase(), issue,
  ])).digest("hex").slice(0,32);
}

export function githubWatchTask(event: DetectedGitHubWatcherEvent, ep: PlatformEndpoint, now: number) {
    const { watcher } = event;
    const kindLabel = event.eventType === "issues_opened"
      ? "新 Issue"
      : event.eventType === "issue_comments"
        ? "Issue 新评论"
        : event.eventType === "pr_opened"
          ? "新 Pull Request"
          : "PR 新评论";
    const replyDirective = watcher.replyMode === "auto_reply"
      ? `请分析该事件并直接调用 \`github_issue_comment(endpointId="${watcher.endpointId}", repo="${event.repo}", issueNumber=${event.issueNumber}, body=...)\` 向 GitHub 发表清晰、专业、有帮助的回复。`
      : watcher.replyMode === "require_approval"
        ? `请分析该事件并草拟回复；准备好后调用 \`github_issue_comment(endpointId="${watcher.endpointId}", repo="${event.repo}", issueNumber=${event.issueNumber}, body=...)\`（系统会先推送给用户审批确认，用户批准后自动发到 GitHub）。`
        : "本次仅需分析整理结论与行动建议并汇报在 Keyline 工作台，不要向 GitHub 发表公开评论。";

    const lines = [
      `【GitHub 仓库监听 · ${kindLabel}】`,
      `仓库：${event.repo}`,
      `${event.isPullRequest ? "PR" : "Issue"}：#${event.issueNumber} ${event.title}`,
      `触发人：@${event.authorLogin || "unknown"}`,
      ...(event.labels.length > 0 ? [`标签：${event.labels.join(", ")}`] : []),
      ...(event.htmlUrl ? [`链接：${event.htmlUrl}`] : []),
      `GitHub 连接 ID：${watcher.endpointId}`,
      "",
      "内容摘要：",
      (event.body || "（无正文内容）").slice(0, 3_000),
      "",
      "处理要求：",
      replyDirective,
      ...(watcher.promptTemplate.trim() ? ["", "附加说明：", watcher.promptTemplate.trim()] : []),
    ];

    const scope = githubReplyTarget(ep,event.repo,event.issueNumber);
    return {
      requestId: `ghwatch:${watcher.id}:${event.signature}:${now}:target:${scope}`,
      title: `[${event.repo} #${event.issueNumber}] ${event.title}`.slice(0, 120),
      text: lines.join("\n"),
    };
}
