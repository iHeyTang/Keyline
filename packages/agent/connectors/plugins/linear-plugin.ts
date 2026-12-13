import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

const LINEAR_API_DEFAULT = "https://api.linear.app/graphql";

function resolveLinearConfig(ctx: ConnectorPluginContext): { apiKey: string; apiUrl: string } {
  const sec = ctx.secrets as Record<string, string | undefined>;
  const cfg = ctx.endpoint.config as Record<string, unknown>;
  const apiKey = String(sec.linearApiKey || sec.apiToken || "").trim();
  if (!apiKey) {
    throw new Error("请配置 Linear Personal API Key（lin_api_...）。");
  }
  const apiUrl = String(cfg.linearApiUrl || LINEAR_API_DEFAULT).trim();
  return { apiKey, apiUrl };
}

async function linearGraphql<T = Record<string, unknown>>(
  apiUrl: string,
  apiKey: string,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const resp = await fetch(apiUrl, {
    method: "POST",
    headers: {
      Authorization: apiKey,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) throw new Error(`Linear API 请求失败（HTTP ${resp.status}）。`);
  const parsed = (await resp.json()) as { data?: T; errors?: { message: string }[] };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(`Linear GraphQL 错误：${parsed.errors.map((e) => e.message).join("；")}`);
  }
  return parsed.data as T;
}

export interface LinearIssueSummary {
  id: string;
  identifier: string;
  title: string;
  state: string;
  priority: number;
  url: string;
  updatedAt: string;
  assignee?: string;
}

export async function listLinearIssues(
  ctx: ConnectorPluginContext,
  options: { teamKey?: string; limit?: number } = {},
): Promise<LinearIssueSummary[]> {
  const { apiKey, apiUrl } = resolveLinearConfig(ctx);
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  const data = await linearGraphql<{
    issues?: {
      nodes: {
        id: string;
        identifier: string;
        title: string;
        priority: number;
        url: string;
        updatedAt: string;
        state?: { name: string };
        assignee?: { name: string };
        team?: { key: string };
      }[];
    };
  }>(
    apiUrl,
    apiKey,
    `query ($first: Int!) {
      issues(first: $first, orderBy: updatedAt) {
        nodes { id identifier title priority url updatedAt state { name } assignee { name } team { key } }
      }
    }`,
    { first: limit },
  );
  const nodes = data.issues?.nodes ?? [];
  const teamFilter = (options.teamKey ?? "").trim().toUpperCase();
  return nodes
    .filter((n) => !teamFilter || (n.team?.key || "").toUpperCase() === teamFilter)
    .map((n) => ({
      id: n.id,
      identifier: n.identifier,
      title: n.title,
      state: n.state?.name || "Unknown",
      priority: n.priority ?? 0,
      url: n.url,
      updatedAt: n.updatedAt,
      ...(n.assignee?.name ? { assignee: n.assignee.name } : {}),
    }));
}

export async function createLinearIssue(
  ctx: ConnectorPluginContext,
  input: { teamId: string; title: string; description?: string; priority?: number },
): Promise<{ id: string; identifier: string; url: string }> {
  const { apiKey, apiUrl } = resolveLinearConfig(ctx);
  const data = await linearGraphql<{
    issueCreate: { success: boolean; issue?: { id: string; identifier: string; url: string } };
  }>(
    apiUrl,
    apiKey,
    `mutation ($input: IssueCreateInput!) {
      issueCreate(input: $input) { success issue { id identifier url } }
    }`,
    {
      input: {
        teamId: input.teamId.trim(),
        title: input.title.trim(),
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(typeof input.priority === "number" ? { priority: input.priority } : {}),
      },
    },
  );
  if (!data.issueCreate?.success || !data.issueCreate.issue) {
    throw new Error("创建 Linear Issue 失败。");
  }
  return data.issueCreate.issue;
}

export async function commentLinearIssue(
  ctx: ConnectorPluginContext,
  input: { issueId: string; body: string },
): Promise<{ id: string }> {
  const { apiKey, apiUrl } = resolveLinearConfig(ctx);
  const data = await linearGraphql<{
    commentCreate: { success: boolean; comment?: { id: string } };
  }>(
    apiUrl,
    apiKey,
    `mutation ($input: CommentCreateInput!) {
      commentCreate(input: $input) { success comment { id } }
    }`,
    { input: { issueId: input.issueId.trim(), body: input.body.trim() } },
  );
  if (!data.commentCreate?.success || !data.commentCreate.comment) {
    throw new Error("向 Linear Issue 发表评论失败。");
  }
  return data.commentCreate.comment;
}

export const linearPlugin: ConnectorPlugin = {
  platform: "linear",
  label: "Linear",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["user_oauth"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: true,
      supportsInteractiveCard: false,
      maxTextChars: 16_000,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    try {
      const { apiKey, apiUrl } = resolveLinearConfig(ctx);
      const data = await linearGraphql<{ viewer?: { id: string; name: string; email?: string } }>(
        apiUrl,
        apiKey,
        "query { viewer { id name email } }",
      );
      return {
        ok: true,
        message: `Linear 连接校验通过（${data.viewer?.name || data.viewer?.email || "Connected"}）。`,
        ...(data.viewer?.id ? { externalActorId: data.viewer.id } : {}),
        ...(data.viewer?.name ? { externalActorName: data.viewer.name } : {}),
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "Linear 校验失败。" };
    }
  },

  async poll(ctx: ConnectorPluginContext, _signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const cursor = ctx.getCursor("linear_updated_at") ?? "";
    const issues = await listLinearIssues(ctx, { limit: 15 });
    let maxUpdated = cursor;
    const events: NormalizedInboundEvent[] = [];
    for (const iss of issues) {
      if (cursor && iss.updatedAt <= cursor) continue;
      if (iss.updatedAt > maxUpdated) maxUpdated = iss.updatedAt;
      events.push({
        endpointId: ctx.endpoint.id,
        platform: "linear",
        externalEventId: `linear:${iss.id}:${iss.updatedAt}`,
        externalMessageId: iss.id,
        externalChatId: iss.id,
        externalTitle: `${iss.identifier}: ${iss.title}`,
        sourceKind: "feed",
        senderOpenId: iss.assignee || "linear",
        senderName: iss.assignee || "Linear",
        text: `[${iss.identifier}] ${iss.title}\n状态：${iss.state}\n链接：${iss.url}`,
        sourceUrl: iss.url,
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.parse(iss.updatedAt) || Date.now(),
      });
    }
    if (maxUpdated && maxUpdated !== cursor) {
      ctx.setCursor("linear_updated_at", maxUpdated);
    }
    return events;
  },

  async send(ctx: ConnectorPluginContext, target: OutboundTarget, message: OutboundMessage) {
    const res = await commentLinearIssue(ctx, {
      issueId: target.externalChatId,
      body: message.text,
    });
    return { externalMessageId: res.id, chunksSent: 1 };
  },
};
