// Compatibility metadata for trusted bundled connectors only. Keep these
// hints independent of browser discovery and of whether a provider is active.
export const bundledLegacyToolsets = {
  feishu: {
    id: "feishu",
    summary: "Feishu/Lark docs, wiki, drive, user OAuth & lark-cli/MCP sync",
    skillHint: "feishu-liaison",
    matches: (prompt: string) =>
      /(?:feishu\.cn|larksuite\.com|larkoffice\.com|飞书文档|飞书知识库|飞书多维表格|飞书表格|飞书云盘|飞书\s*(?:wiki|doc|sheet|bitable|oauth|mcp)|lark-cli|feishu_)/i.test(prompt),
  },
} as const;

export const bundledLegacyAliases = {
  feishu_oauth_begin: "feishu_oauth",
  feishu_oauth_poll: "feishu_oauth",
};

export function normalizeLegacyConnectorTool(name: string, args: Record<string, unknown>) {
  if (name !== "feishu_oauth") return;
  const hasSession = typeof args.sessionId === "string" && args.sessionId.trim().length > 0;
  const action = String(args.action ?? (hasSession ? "poll" : "begin")).trim().toLowerCase();
  if (action === "poll") {
    return { handlerToolName: "feishu_oauth_poll", handlerArgs: { sessionId: args.sessionId } };
  }
  if (action === "begin") {
    return { handlerToolName: "feishu_oauth_begin", handlerArgs: args };
  }
  throw new Error(`feishu_oauth 的 action 必须为 "begin" 或 "poll"（收到：${action || "(空)"}）。`);
}
