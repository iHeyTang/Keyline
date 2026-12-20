import {getDynamicPlatformMetadata, isImChatPlatform, type ConnectorPlatform} from "../types.ts";
import {providers} from "../provider-runtime.ts";

function aliases(){
  return providers.filter(p=>p.meta.role==="im_chat")
    .flatMap(p=>[p.meta.name,p.meta.shortName,...p.meta.pushAliases??[],...p.channelAliases??[]]);
}

export function cleanChannelTitle(raw:string, platformName:string) {
  const prefix = raw.match(/^\[([^\]]{1,100})\]\s*/);
  if (!prefix) return raw;
  const label = prefix[1]!.replace(/\s+/g,"").toLowerCase();
  const known = prefix[1] === platformName || aliases().some(alias => alias.replace(/\s+/g,"").toLowerCase() === label);
  return known ? raw.slice(prefix[0].length).trim() : raw;
}
export function canDelegateMessage(platform:ConnectorPlatform) {
  return isImChatPlatform(platform) || providers.some(p=>p.meta.platform===platform && p.meta.canSendProactive);
}
export function mentionsMessaging(text:string, platforms:ConnectorPlatform[]) {
  if (/(?:发群|发布群|群里\s*@|在群里|发消息给|群通知|拉群)/i.test(text)) return true;
  const lower = text.toLowerCase();
  return aliases().concat(platforms.flatMap(id=>{
    const entry=getDynamicPlatformMetadata(id);
    return entry?[entry.name,entry.shortName]:[];
  })).some(name=>name && lower.includes(name.toLowerCase()));
}
