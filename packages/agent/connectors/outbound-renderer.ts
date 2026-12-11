import type { ConnectorPlatform, OutboundMessage } from "./types.ts";

export function chunkText(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (!clean) return [""];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf("\n\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) splitAt = remaining.lastIndexOf("\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) splitAt = remaining.lastIndexOf(" ", maxChars);
    if (splitAt < Math.floor(maxChars * 0.3)) splitAt = maxChars;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function renderFeishuPayloads(message: OutboundMessage): Array<{ msg_type: "text" | "interactive"; content: string }> {
  if (message.cardPayload && typeof message.cardPayload === "object") {
    return [{ msg_type: "interactive", content: JSON.stringify(message.cardPayload) }];
  }

  const mentionPrefix = (message.mentions ?? [])
    .filter((m) => m.openId && m.name)
    .map((m) => `<at user_id="${m.openId}">${m.name}</at>`)
    .join(" ");

  const fullText = mentionPrefix ? `${mentionPrefix} ${message.text}`.trim() : message.text.trim();
  const chunks = chunkText(fullText, 3_600);

  if (message.format === "card" && chunks.length === 1 && !(message.mentions?.length)) {
    const card = {
      schema: "2.0",
      config: { wide_screen_mode: true },
      ...(message.title?.trim()
        ? { header: { title: { tag: "plain_text", content: message.title.trim().slice(0, 120) } } }
        : {}),
      body: {
        elements: [
          {
            tag: "markdown",
            content: chunks[0],
          },
        ],
      },
    };
    return [{ msg_type: "interactive", content: JSON.stringify(card) }];
  }

  return chunks.map((chunk) => ({
    msg_type: "text",
    content: JSON.stringify({ text: chunk }),
  }));
}

export function renderDingTalkPayloads(message: OutboundMessage): Array<{
  msgtype: "markdown" | "text";
  title: string;
  body: string;
  atUserIds: string[];
}> {
  const atUserIds = (message.mentions ?? []).map((m) => m.openId).filter(Boolean);
  const mentionPrefix = (message.mentions ?? [])
    .filter((m) => m.name)
    .map((m) => `@${m.name}`)
    .join(" ");
  const fullText = mentionPrefix ? `${mentionPrefix} ${message.text}`.trim() : message.text.trim();
  const title = (message.title?.trim() || fullText.split("\n")[0]?.slice(0, 40) || "Keyline 通知").replace(/[#*`]/g, "");
  const chunks = chunkText(fullText, 1_850);
  const useMarkdown = message.format !== "text";
  return chunks.map((chunk, index) => ({
    msgtype: useMarkdown ? "markdown" : "text",
    title: chunks.length > 1 ? `${title} (${index + 1}/${chunks.length})` : title,
    body: chunk,
    atUserIds: index === 0 ? atUserIds : [],
  }));
}

export function renderRedditPayloads(message: OutboundMessage): string[] {
  const prefix = message.title?.trim() ? `**${message.title.trim()}**\n\n` : "";
  return chunkText(`${prefix}${message.text.trim()}`, 9_200);
}

export function renderWeChatPayloads(message: OutboundMessage): string[] {
  const prefix = message.title?.trim() ? `${message.title.trim()}\n\n` : "";
  const raw = `${prefix}${message.text.trim()}`.trim();
  // Personal WeChat renders plain text rather than Markdown — gently strip noisy heading/fence syntax
  // while keeping bullets, links, and readability intact.
  const cleaned = raw
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)");
  return chunkText(cleaned || raw, 2_000);
}

export function renderWeComPayloads(message: OutboundMessage): string[] {
  const mentionPrefix = (message.mentions ?? [])
    .filter((m) => m.name)
    .map((m) => `@${m.name}`)
    .join(" ");
  const titlePrefix = message.title?.trim() ? `**${message.title.trim()}**\n\n` : "";
  const body = mentionPrefix ? `${mentionPrefix} ${message.text}`.trim() : message.text.trim();
  return chunkText(`${titlePrefix}${body}`.trim(), 3_800);
}

export function platformDisplayName(platform: ConnectorPlatform): string {
  switch (platform) {
    case "feishu": return "飞书";
    case "dingtalk": return "钉钉";
    case "wechat": return "微信";
    case "wecom": return "企业微信";
    case "reddit": return "Reddit";
    case "webhook": return "Webhook";
  }
}
