// Feishu messaging workspace. The host injects only the scoped panel API.
export const feishuPanel = String.raw`<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { color-scheme:light; --ink:#1f2329; --secondary:#646a73; --line:#e5e6eb; --wash:#f5f6f7;
  --blue:#1456f0; --select:#edf3ff; }
:root[data-theme=dark] { color-scheme:dark; --ink:#e9ebef; --secondary:#a1a7b2; --line:#393c42;
  --wash:#292c31; --blue:#85b3ff; --select:#203551; }
* { box-sizing:border-box; min-width:0 }
body { margin:0; padding:0 14px 16px; background:transparent; color:var(--ink);
  font:13px/1.52 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; overflow-wrap:anywhere }
h2,p { margin:0 }
h2 { font-weight:630; font-size:16px; line-height:1.45; letter-spacing:.1px }
small, summary { color:var(--secondary); font-size:12px }
summary { cursor:pointer; padding:5px 0 }
button, input, textarea { font:inherit; color:inherit; background:transparent; border:0; border-radius:6px; padding:6px 8px }
input,textarea { width:100%; border:1px solid var(--line); outline-offset:1px }
textarea { resize:vertical; min-height:74px; display:block }
input::placeholder,textarea::placeholder { color:var(--secondary); opacity:.88 }
button { cursor:pointer; display:inline-flex; align-items:center; gap:5px; justify-content:center; text-align:start }
button:hover,summary:hover { background:var(--wash); color:var(--blue) }
button:disabled { cursor:default; opacity:.52 }
button:focus-visible, input:focus-visible, summary:focus-visible, textarea:focus-visible,
[tabindex]:focus-visible { outline:2px solid var(--blue); outline-offset:-2px }
svg { flex:none; width:16px; height:16px; stroke:currentColor; stroke-width:1.65; stroke-linecap:round; stroke-linejoin:round; fill:none }
.line { display:flex; align-items:center; gap:8px; flex-wrap:wrap }
.grow { flex:1 }
.fill { width:100%; justify-content:flex-start; padding:9px 4px; gap:9px }
.stack { display:flex; flex-direction:column; gap:10px }
.primary { background:#1456f0; color:#fff; padding:6px 12px }
.primary:hover { background:#1047c8; color:white }
.soft { color:var(--blue); background:var(--select) }
.tool { padding:6px; color:var(--secondary) }
.search { display:flex; gap:6px; padding:3px 4px 3px 10px; align-items:center; color:var(--secondary); background:var(--wash); border-radius:8px }
.search input { border:0; padding:4px 0; color:var(--ink); flex:1 }
.search:focus-within { box-shadow:inset 0 0 0 1px var(--blue) }
.search input:focus-visible { outline:none }
.search button { color:var(--blue); padding:5px 7px }
.search button:hover { background:var(--select) }
#state:not(:empty) { margin-bottom:10px; font-size:12px; color:var(--blue) }
#state[role=alert] { color:#d94b4b }
#main[inert] { opacity:.65 }
.badge { display:inline-flex; align-items:center; justify-content:center; width:30px; height:30px;
  flex:none; border-radius:7px; background:var(--select); color:var(--blue); font-weight:600 }
.people { border-radius:50%; background:var(--wash); color:var(--secondary) }
.fill .grow { display:flex; flex-direction:column; gap:3px }
.fill small { font-size:12px; font-weight:400 }
.preview { overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical }
.stream { display:flex; gap:9px; align-items:flex-start; border-bottom:1px solid var(--line); padding:9px 0 12px }
.stream .copy, article { white-space:pre-wrap; line-height:1.72 }
.stream .copy { margin-top:4px }
.heading { display:flex; gap:6px; align-items:center; margin-top:2px }
.separator { border-top:1px solid var(--line); margin-top:2px; padding-top:11px }
.filters { display:flex; align-items:center; flex-wrap:wrap; gap:4px }
.filters button { font-size:12px; color:var(--secondary); padding:5px 8px; flex:0 0 auto }
.filters [aria-pressed=true] { color:var(--blue); background:var(--select); font-weight:600 }
.inbox .fill { padding:11px 4px; text-align:left; align-items:flex-start; gap:10px }
.inbox .fill + .fill { border-top:1px solid var(--line); border-radius:0 }
.inbox .badge { position:relative }
.unread::after { content:""; position:absolute; top:-2px; right:-2px; width:8px; height:8px;
  border:1px solid var(--wash); background:var(--blue); border-radius:50% }
.mention { font-weight:550; font-size:11px; color:var(--blue) }
.file-link { display:flex; align-items:center; gap:8px; border:1px solid var(--line); width:100%; margin-top:7px; padding:8px }
.file-link .grow { display:flex; gap:2px; flex-direction:column }
.file-link .badge { width:26px; height:26px }
.file-link > svg:last-child { color:var(--secondary) }
.source { text-overflow:ellipsis; white-space:nowrap; overflow:hidden }
.stream .tool { padding:3px }
.stream .tool:hover { color:var(--blue) }
.stream .tool svg { width:14px; height:14px }
.stream .line { gap:5px }
.stream:first-child { padding-top:2px }
.stream:last-child { border-bottom:0; padding-bottom:0 }
.heading h2 { font-size:15px }
.heading .tool { padding:5px }
.list-title { display:flex; gap:6px; align-items:center }
time { color:var(--secondary); font-size:11px; font-variant-numeric:tabular-nums }
.reply { border:1px solid var(--line); border-radius:9px; padding:4px 8px 8px }
.reply:focus-within { border-color:var(--blue) }
.reply textarea { border:none; padding:5px 0 }
.reply textarea:focus-visible { outline:none }
.actions { display:flex; align-items:center; gap:6px; flex-wrap:wrap }
@media(max-width:334px) {
  body { padding:0 10px 12px }
  .filters { justify-content:space-between; gap:0 }
  .filters button { padding:5px }
  .line { gap:5px }
  .stream .badge.people { width:24px; height:24px }
}
</style></head><body>

<div id="state" role="status" aria-live="polite"></div>
<main id="main" class="stack"></main>
<script>
"use strict";
const api = window.keyline;
const person = api.account === "user";
const main = document.getElementById("main"), state = document.getElementById("state");
let busy = false, query = "", chatId = "", filter = "all", inbox;
const pages = [], pending = new Map(), drafts = new Map();
const paths = {
  chat:"M20 14a4 4 0 0 1-4 4h-5l-5 3v-3a4 4 0 0 1-3-4V8a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4zM7 9h9M7 13h6",
  file:"M6 3h8l5 5v13H5V3zM14 3v6h5M9 13h6M9 17h4",
  table:"M3 4h18v16H3zM3 9h18M3 14h18M10 9v11",
  search:"M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  arrow:"M4 12h16m-6-6 6 6-6 6", next:"M9 6l6 6-6 6", back:"M14 5l-7 7 7 7",
  open:"M14 4h6v6M20 4 10 14M9 5H4v15h15v-5",
  refresh:"M20 6v5h-5M4 18v-5h5M20 11a8 8 0 0 0-15-3M4 13a8 8 0 0 0 15 3",
  quote:"M4 11h6v6H4v-6q0-4 5-5M14 11h6v6h-6v-6q0-4 5-5"
};

function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const child of children) if (child != null && child !== false) node.append(child);
  return node;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS(svg.namespaceURI, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

function button(text, click, cls="", glyph) {
  const node = el("button", cls, glyph && icon(glyph), text);
  node.type = "button";
  node.onclick = click;
  return node;
}

function tool(title, glyph, click) {
  const node = button("", click, "tool", glyph);
  node.setAttribute("aria-label", title);
  node.title = title;
  return node;
}

function input(label, value="", tag="input") {
  const field = el(tag);
  field.autocomplete = "off";
  field.placeholder = label;
  field.setAttribute("aria-label", label);
  field.value = value;
  return field;
}

function say(text="", error=false) {
  state.setAttribute("role",error ? "alert" : "status");
  state.textContent = text;
  if (text) state.scrollIntoView({block:"nearest"});
}

async function perform(fn) {
  if (busy) return;
  busy = true;
  main.inert = true;
  say("处理中…");
  try {
    await fn();
  } catch (err) {
    say(err.message || String(err), true);
  } finally {
    main.inert = busy = false;
    if (state.textContent === "处理中…") say();
  }
}

async function read(action,args) {
  const receipt = await api.run(api.account+"."+action,args);
  if (receipt.error || receipt.status !== "success" || !receipt.result) {
    throw new Error(receipt.error || "未能读取消息，请在活动中核对状态。");
  }
  return receipt;
}

function showMessage(action,args,mode="push") {
  return perform(async()=>{
    const receipt = await read(action,args);
    if (action === "thread" && inbox) {
      const opened = new Set(receipt.result.data.messages.map(m=>m.id));
      for (const row of inbox.items) if (opened.has(row.id)) row.unread = false;
    }
    if (mode === "refresh") pages.pop();
    pages.push({receipt,action,args});
    if (pages.length > 16) pages.shift();
    render();
  });
}

function fetchInbox(search="",older=false) {
  if (/^(https?:\/\/|om_)/i.test(search)) return showMessage("lookup",{messageId:search});
  if (person && !search) return say("请输入关键词或粘贴飞书消息链接。",true);
  return perform(async()=>{
    const args = older ? {...inbox.args,pageToken:inbox.next} : {query:search,...(person && chatId ? {chatId} : {})};
    const receipt = await read(person ? "messages" : "topics",args);
    const {items,nextPageToken} = receipt.result.data;
    if (!older) inbox = {args,items:[]};
    const seen = new Set(inbox.items.map(item=>item.id));
    for (const item of items) if (!seen.has(item.id)) inbox.items.push(item);
    inbox.next = args.pageToken === nextPageToken ? undefined : nextPageToken;
    query = search;
    render(older ? window.scrollY : 0);
  });
}

function sendReply(eventId,field) {
  return perform(async()=>{
    const text = field.value.trim();
    if (!text) return say("请先填写回复正文。",true);
    if ([...pending.values()].includes(eventId)) return say("这条回复已提交，请在活动中核对。");
    const receipt = await api.run("bot.reply",{eventId,text});
    if (receipt.status === "pending") {
      pending.set(receipt.id,eventId);
      render(window.scrollY);
      return say("请核对原话题和回复内容。");
    }
    if (receipt.status !== "success") throw Error(receipt.error || "请在活动中核对发送结果，避免重复发送。");
    drafts.delete(eventId);
    field.value = "";
    say("已回复原话题。");
  });
}

window.addEventListener("keyline-receipt",({detail})=>{
  const id = pending.get(detail.id);
  if (!id || ["running","pending"].includes(detail.status)) return;
  pending.delete(detail.id);
  if (detail.status === "success") drafts.delete(id);
  if (pages.at(-1)?.args.eventId !== id) return;
  render();
  if (detail.status === "success") say("已回复原话题。");
  else if (detail.status === "rejected") say("已取消发送，回复已保留。");
  else say(detail.error || "请在活动中核对结果，避免重复发送。",true);
});

function cite(receipt,label,part) {
  if (!api.canReference) return;
  const act = ()=>perform(()=>api.reference(receipt.id,part));
  return part ? tool(label,"quote",act) : button(label,act,"soft","quote");
}

function when(ts) {
  const date = new Date(ts);
  if (Number.isNaN(+date)) return "";
  const sameDay = date.toDateString() === new Date().toDateString();
  const display = date.toLocaleString("zh-CN",{
    ...(sameDay ? {} : {month:"numeric",day:"numeric"}),hour:"2-digit",minute:"2-digit",hour12:false
  });
  const time = el("time","",display);
  time.title = date.toLocaleString("zh-CN");
  return time;
}

function searchBox() {
  const field = input(person ? "搜索消息或粘贴消息链接" : "群名、发言人、关键词或消息链接",query);
  field.type = "search";
  const go = () => fetchInbox(field.value.trim());
  field.oninput = () => { query = field.value; };
  field.onkeydown = ev => { if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); go(); } };
  return el("div","search",icon("search"),field,tool("搜索","arrow",go));
}

const isDirect = row => ["owner_dm","peer_dm"].includes(row.sourceKind);
const categories = [
  ["all","全部",()=>true],["unread","未读",row=>row.unread],
  ["group","群聊",row=>["group","forum_thread"].includes(row.sourceKind)],
  ["direct","私聊",isDirect],["mention","@我",row=>row.mentioned],
];
function categoryBar() {
  return el("div","filters",...categories.map(([id,label])=>{
    const btn = button(label,()=>{
      filter=id;
      if (!inbox) return fetchInbox(query.trim());
      render();
    });
    btn.setAttribute("aria-pressed",String(filter===id));
    if (id==="mention") btn.title="群聊中提及当前机器人的消息";
    if (id==="unread") btn.title="仅记录在本机面板中打开的消息，不影响飞书已读状态";
    return btn;
  }));
}

function renderInbox() {
  const header = el("div","heading",el("h2","grow",person ? "消息搜索" : "消息"));
  if (inbox) header.append(tool("刷新","refresh",()=>fetchInbox(inbox.args.query)));
  main.append(header,searchBox());
  if (person) {
    const range = input("会话 ID",chatId);
    range.oninput = ()=>{chatId = range.value.trim()};
    main.append(el("details","",el("summary","",chatId?"已限定会话":"限定搜索范围"),range));
    if (!inbox) return main.append(el("small","","可搜索已授权的群聊与私聊。回复原话题时请切换到关联机器人。"));
  } else main.append(categoryBar());
  if (!inbox) {
    const recent = button("",()=>fetchInbox(),"fill");
    recent.append(el("span","badge",icon("chat")),el("span","grow",
      el("strong","","最近消息"),el("small","","查看本机已接收的群聊和私聊")),icon("next"));
    main.append(recent,el("small","separator","也可以粘贴消息链接，查看原话题和文本附件。"));
    return;
  }

  const rows = inbox.items.filter(categories.find(c=>c[0]===filter)[2]);
  const caption = inbox.args.query ? "“"+inbox.args.query+"”" :
    filter === "mention" ? "群聊中提到当前机器人" :
    filter === "unread" ? "仅统计本机面板的未读消息" : "最近消息";
  main.append(el("small","list-title",el("span","grow",caption),rows.length+" 条"));
  const list = el("div","inbox");
  for (const item of rows) {
    const author = item.title || "消息";
    const name = item.chat || author;
    const preview = (item.chat && author !== name ? author+"：":"") + (item.description || "［消息］");
    const row = button("",()=>showMessage(item.input.eventId?"thread":"lookup",item.input),"fill");
    const badge = el("span","badge"+(isDirect(item)?" people":"")+(item.unread?" unread":""),
      isDirect(item) ? Array.from(author)[0] : icon("chat"));
    if (item.unread) badge.setAttribute("aria-label","未读");
    row.append(badge,el("span","grow",
      el("span","line",el("strong","grow source",name),item.time && when(item.time)),
      el("small","preview",item.mentioned && el("span","mention","@我  "),preview)));
    list.append(row);
  }
  if (!rows.length) list.append(el("small","",inbox.next?"当前批次没有匹配的消息。":"没有找到相关消息。"));
  if (inbox.next) list.append(button("加载更早消息",()=>fetchInbox(inbox.args.query,true),"fill","refresh"));
  main.append(list);
}

function renderBody(msg,links,receipt) {
  const body = el("div","copy");
  let text = msg.text || "［消息］";
  for (const id of msg.linkIds || []) {
    const link = links.find(item=>item.id===id);
    if (!link) continue;
    const url = new URL(link.url);
    text = text.replaceAll("("+link.url+")","").replaceAll(link.url,"");
    const open = button("",()=>perform(()=>api.open(receipt.id,id)),"file-link");
    open.title = link.url;
    open.append(el("span","badge",icon(link.title==="多维表格"?"table":"file")),
      el("span","grow",el("strong","",link.title),el("small","source",url.host)),icon("open"));
    body.append(open);
  }
  if (text.trim()) body.prepend(el("p","",text.trim()));
  return body;
}

function renderMessage(page) {
  const {receipt,action,args} = page, {title,data,url} = receipt.result;
  const heading = el("div","heading",tool("返回","back",()=>{pages.pop();render()}),
    el("h2","grow",title || "原话题"),tool("刷新","refresh",()=>showMessage(action,args,"refresh")));
  if (url) heading.append(tool("打开原文","open",()=>perform(()=>api.open(receipt.id))));
  main.append(heading);
  if (action==="attachment") {
    main.append(el("article","",data.text || "空文件"),el("div","actions",cite(receipt,"引用附件")));
    return;
  }
  const messages = data.messages || [{text:data.text}];
  const list = el("div","conversation");
  if (messages.length > 1 || data.partial) {
    const source = action === "thread" ? "本机话题" : "飞书原话题";
    list.append(el("small","list-title",source+" · "+(data.partial?"本页 ":"")+messages.length+" 条消息"));
  }
  for (const msg of messages) {
    const who = msg.sender || "飞书用户";
    const quotable = msg.id && data.blocks?.some(b=>b.id===msg.id);
    list.append(el("div","stream",el("span","badge people",Array.from(who)[0]),
      el("div","grow",el("div","line",el("strong","grow",who),
        messages.length>1 && msg.id===args.eventId && el("small","mention","已选消息"),msg.time && when(msg.time),
        quotable && cite(receipt,"引用这条消息",msg.id)),
      renderBody(msg,data.links,receipt))));
  }
  const actions = el("div","actions",cite(receipt,data.partial || data.nextPageToken || args.pageToken ? "引用本页" : "引用话题"));
  for (const item of data.items || []) {
    const key = item.input;
    if (key.attachmentId) actions.append(button(item.title,()=>showMessage("attachment",key),"soft","file"));
    else if (key.messageId) actions.append(button(item.title,()=>showMessage("lookup",key),"","refresh"));
    else if (key.eventId && !args.eventId) actions.append(button(item.title,()=>showMessage("thread",key),"","chat"));
  }
  main.append(list,actions);
  if (data.nextPageToken && data.nextPageToken !== args.pageToken) {
    main.append(button(action==="thread" ? "查看更早消息" : "下一页",()=>showMessage(action,{...args,pageToken:data.nextPageToken}),"soft","arrow"));
  }
  if (args.eventId && api.actions.includes("bot.reply")) {
    const field = input("回复原话题",drafts.get(args.eventId) || "","textarea");
    field.maxLength = 3600;
    field.oninput = ()=>drafts.set(args.eventId,field.value);
    const send = button("核对回复",()=>sendReply(args.eventId,field),"primary","arrow");
    field.readOnly = send.disabled = [...pending.values()].includes(args.eventId);
    const hint = send.disabled ? "等待确认" : data.partial && !messages.some(msg=>msg.id===args.eventId)
      ? "回复原选消息（不在本页）" : "确认后发回原话题";
    main.append(el("div","reply",field,el("div","line",el("small","grow",hint),send)));
  }
}

function render(scroll=0) {
  main.replaceChildren();
  say();
  const page = pages.at(-1);
  if (page) renderMessage(page);
  else renderInbox();
  window.scrollTo(0,scroll);
}

render();
</script></body></html>`;
