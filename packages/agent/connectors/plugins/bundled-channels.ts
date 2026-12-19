import { getDynamicPlatformMetadata, isImChatPlatform, type ConnectorPlatform } from "../types.ts";

const aliases = ["飞书","钉钉","微信","微信插件","企业微信","企微","Lark","Feishu","DingTalk","WeChat","WeChat Plugin","WeCom"];

export function cleanChannelTitle(raw:string, platformName:string) {
  const prefix = raw.match(/^\[([^\]]{1,100})\]\s*/);
  if (!prefix) return raw;
  const label = prefix[1]!.replace(/\s+/g,"").toLowerCase();
  const known = prefix[1] === platformName || aliases.some(alias => alias.replace(/\s+/g,"").toLowerCase() === label);
  return known ? raw.slice(prefix[0].length).trim() : raw;
}

export function canDelegateMessage(platform:ConnectorPlatform) {
  return isImChatPlatform(platform) || platform === "webhook";
}

export function mentionsMessaging(text:string, platforms:ConnectorPlatform[]) {
  if (/(?:多维表格|bitable|发群|发布群|群里\s*@|群内\s*@|在群里|发消息给|群通知|拉群)/i.test(text)) return true;
  const lower = text.toLowerCase();
  const names = platforms.flatMap(id => {
    const entry = getDynamicPlatformMetadata(id);
    return entry ? [entry.name,entry.shortName] : [];
  });
  return aliases.concat(names).some(name => name && lower.includes(name.toLowerCase()));
}
