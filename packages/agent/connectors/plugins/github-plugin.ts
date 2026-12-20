import { commentGitHubIssue, verifyGitHubToken } from "../github-workspace.ts";
import type { ConnectorPlugin } from "../types.ts";

export const githubPlugin: ConnectorPlugin = {
  platform: "github",
  label: "GitHub",
  accountOnly: true,
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["user_oauth"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: true,
      supportsInteractiveCard: false,
      maxTextChars: 65_000,
    },
  },

  async verify(ctx) {
    const res = await verifyGitHubToken({
      endpoint: ctx.endpoint,
      fetchImpl:ctx.fetchImpl, saveSecrets:ctx.saveSecrets, patchEndpointConfig:ctx.patchEndpointConfig,
      secrets: ctx.secrets,
    });
    return {
      ok: res.ok,
      message: res.message,
      ...(res.id ? { externalActorId: res.id } : {}),
      ...(res.login ? { externalActorName: res.login } : {}),
    };
  },

  async send(ctx, target, message) {
    // Support externalChatId formatted as "owner/repo#123"
    const match = target.externalChatId.trim().match(/^([^/#]+\/[^/#]+)#(\d+)$/);
    if (!match) {
      throw new Error(`GitHub 目标格式无效（应为 owner/repo#编号）：${target.externalChatId}`);
    }
    const posted = await commentGitHubIssue(
      { endpoint: ctx.endpoint, secrets: ctx.secrets, fetchImpl:ctx.fetchImpl },
      { repo: match[1]!, issueNumber: Number(match[2]), body: message.text },
    );
    return {
      externalMessageId: String(posted.id || `gh-${Date.now()}`),
      chunksSent: 1,
    };
  },
};
