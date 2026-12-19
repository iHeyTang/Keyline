import { createHash } from "node:crypto";

export const feishuSites = ["feishu.cn", "larksuite.com", "larkoffice.com"];

const kinds = new Map([
  ["docx", "云文档"], ["docs", "云文档"], ["wiki", "知识库"], ["sheets", "电子表格"],
  ["base", "多维表格"], ["drive/folder", "云盘文件夹"], ["file", "云盘文件"],
  ["drive/file", "云盘文件"], ["slides", "幻灯片"], ["mindnotes", "思维笔记"],
]);

// Only an explicit HTTPS resource URL in the message body can contribute a browser target.
// Do not follow a redirect URL, inspect a private media URL, or accept an href back from the frame.
export function feishuDocumentLinks(text:string) {
  const links = new Map<string,{id:string;title:string;url:string}>();
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'“”‘’\[\]{}（）()，。；！、【】？：]+/giu)) {
    const raw = match[0].replace(/[.,;!?]+$/,"");
    if (raw.length > 4096 || /[\\\u0000-\u001f\u007f]/u.test(raw) || !URL.canParse(raw)) continue;
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        !feishuSites.some(domain => url.hostname === domain || url.hostname.endsWith("." + domain))) continue;
    const target = /^\/(drive\/folder|drive\/file|[a-z]+)\/[\w-]+\/?$/i.exec(url.pathname);
    if (!target) continue;
    const type = target[1].toLowerCase();
    const title = type === "wiki" && url.searchParams.get("table") ? "多维表格" : kinds.get(type);
    if (!title) continue;
    const id = createHash("sha256").update(url.href).digest("hex");
    links.set(id,{id,title,url:url.href});
    if (links.size === 12) break;
  }
  return [...links.values()];
}

interface Message {
  id: string;
  sender?: string;
  time: number;
  text: string;
  body: string;
}

export function threadContent(rows: Message[]) {
  const links = new Map<string,{id:string;title:string;url:string}>();
  const messages = rows.map(({id,sender,time,text,body}) => {
    const linkIds = [];
    for (const link of feishuDocumentLinks(body)) {
      if (!links.has(link.id) && links.size >= 24) break;
      links.set(link.id,link);
      linkIds.push(link.id);
    }
    return {id,sender,time,text,linkIds};
  });
  const blocks = messages.map(({id,sender,text}) => ({id,text:[sender,text].filter(Boolean).join("  ")}));
  const text = blocks.map(block=>block.text).join("\n");
  // Avoid multiplying very large messages beyond the host's read receipt limit.
  return { messages, text, links:[...links.values()], ...(Buffer.byteLength(text)<240*1024 ? {blocks} : {}) };
}
