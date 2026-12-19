// Self-contained Feishu workspace. The host injects only the scoped panel API.
export const feishuPanel = String.raw`<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { color-scheme:light; --ink:#1f2329; --secondary:#646a73; --line:#e5e6eb; --wash:#f5f6f7;
  --blue:#1456f0; --select:#edf3ff; --positive:#167140; --amber:#ac5e04; }
:root[data-theme=dark] { color-scheme:dark; --ink:#e9ebef; --secondary:#a1a7b2; --line:#393c42;
  --wash:#292c31; --blue:#85b3ff; --select:#203551; --positive:#77d8a5; --amber:#f7bd6d; }
* { box-sizing:border-box; min-width:0 }
body { margin:0; padding:0 14px 16px; background:transparent; color:var(--ink);
  font:13px/1.52 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; overflow-wrap:anywhere }
h2,h3,p,dl,dd { margin:0 }
h2 { font-weight:630; font-size:16px; line-height:1.45; letter-spacing:.1px }
h3 { font-size:14px }
small, dt, summary { color:var(--secondary); font-size:12px }
summary { cursor:pointer; padding:5px 0 }
button, input, select, textarea { font:inherit; color:inherit; background:transparent; border:0; border-radius:6px; padding:6px 8px }
input,textarea,select { width:100%; border:1px solid var(--line); outline-offset:1px }
textarea { resize:vertical; min-height:74px; display:block }
input::placeholder,textarea::placeholder { color:var(--secondary); opacity:.88 }
button { cursor:pointer; display:inline-flex; align-items:center; gap:5px; justify-content:center; text-align:start }
button:hover,summary:hover { background:var(--wash); color:var(--blue) }
button:disabled { cursor:default; opacity:.52 }
button:focus-visible, input:focus-visible, summary:focus-visible, textarea:focus-visible, select:focus-visible,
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
nav { display:flex; border-bottom:1px solid var(--line); gap:13px; margin-bottom:12px }
nav button { padding:10px 3px; color:var(--secondary); border-radius:0; border-bottom:2px solid transparent }
nav button[aria-pressed=true] { color:var(--blue); border-bottom-color:var(--blue); font-weight:600 }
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
.stream { display:flex; gap:9px; align-items:flex-start; padding:3px 0 9px }
.stream .copy, article { white-space:pre-wrap; line-height:1.72 }
.stream .copy { margin-top:4px }
.heading { display:flex; gap:6px; align-items:center; margin-top:2px }
.heading small { font-variant-numeric:tabular-nums }
.separator { border-top:1px solid var(--line); margin-top:2px; padding-top:11px }
.grid { max-width:100%; overflow:auto; max-height:43vh; border:1px solid var(--line); border-radius:8px }
table { width:100%; border-collapse:separate; border-spacing:0; font-size:12px; text-align:start }
th,td { padding:9px; min-width:68px; max-width:185px; text-align:start;
  border-bottom:1px solid var(--line); border-right:1px solid var(--line) }
th:last-child,td:last-child { border-right:0 }
tbody tr:last-child td { border-bottom:0 }
th { background:var(--wash); color:var(--secondary); font-weight:500; position:sticky; top:0; z-index:1 }
td:first-child { font-weight:540; min-width:98px }
tbody tr { cursor:pointer }
tbody tr:hover { background:var(--wash) }
tbody tr[aria-selected=true] { background:var(--select) }
tbody tr[aria-selected=true] td:first-child { box-shadow:inset 3px 0 var(--blue); color:var(--blue) }
.pill { font-size:12px; border-radius:5px; color:var(--blue); background:color-mix(in srgb,currentColor 10%,transparent);
  display:inline-block; padding:1px 6px; white-space:nowrap }
.done { color:var(--positive) }
.wait { color:var(--amber) }
dl { display:grid; grid-template-columns:minmax(70px,28%) 1fr; gap:9px 8px; align-items:baseline }
dd { white-space:pre-wrap }
.arrow { color:var(--secondary); display:flex; align-items:center }
.scroll { overflow:auto; max-height:46vh }
.actions { display:flex; align-items:center; gap:6px; flex-wrap:wrap }
@media(max-width:334px) {
  body { padding:0 10px 12px }
  nav { gap:4px; justify-content:space-between }
  nav button { padding:9px 2px; font-size:12px; gap:4px }
  th,td { padding:8px 6px }
}
@media(max-width:253px) { nav svg { display:none } }
</style></head><body>
<nav aria-label="飞书"></nav>
<div id="state" role="status" aria-live="polite"></div>
<main id="main" class="stack"></main>
<script>
"use strict";
const api = window.keyline;
const person = api.account === "user";
const nav = document.querySelector("nav"), main = document.getElementById("main"), state = document.getElementById("state");
const sections = [
  ["im","话题","chat"], ["docs","文档","file"], ["table","多维表格","table"]
];
const historyBySection = {im:[], docs:[], table:[]};
const queries = {im:"", docs:"", table:""};
const pending = new Map();
let tab = "im", busy = false;
const paths = {
  chat:"M20 14a4 4 0 0 1-4 4h-5l-5 3v-3a4 4 0 0 1-3-4V8a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4zM7 9h9M7 13h6",
  file:"M6 3h8l5 5v13H5V3zM14 3v6h5M9 13h6M9 17h4",
  table:"M3 4h18v16H3zM3 9h18M3 14h18M10 9v11",
  search:"M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  arrow:"M4 12h16m-6-6 6 6-6 6", next:"M9 6l6 6-6 6", back:"M14 5l-7 7 7 7",
  open:"M14 4h6v6M20 4 10 14M9 5H4v15h15v-5",
  refresh:"M20 6v5h-5M4 18v-5h5M20 11a8 8 0 0 0-15-3M4 13a8 8 0 0 0 15 3",
  folder:"M3 5h7l2 2h9v12H3zM3 10h18",
  wiki:"M12 6v14M3 4q5 0 9 2 4-2 9-2v14q-5 0-9 2-4-2-9-2z",
  edit:"M4 16 16 4q1-1 2 0l2 2q1 1 0 2L8 20l-5 1zM14 6l4 4",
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
  main.inert = nav.inert = true;
  say("处理中…");
  try {
    await fn();
  } catch (err) {
    say(err.message || String(err), true);
  } finally {
    main.inert = nav.inert = busy = false;
    if (state.textContent === "处理中…") say();
  }
}

function stack() { return historyBySection[tab]; }
function current() { return stack().at(-1); }
function select(next) {
  tab = next;
  say();
  render();
}
function back() { stack().pop(); select(tab); }
function run(name, args={}, label="", mode="push") {
  return perform(async () => {
    if ([...pending.values()].some(op => op.name === name && op.page === current())) {
      return say("已有待核对的操作，请前往活动查看。");
    }
    const receipt = await api.run(api.account+"."+name,args);
    if (receipt.error) throw new Error(receipt.error);
    if (receipt.status === "pending") {
      pending.set(receipt.id,{name,page:current()});
      say("请核对操作内容并确认。");
      return;
    }
    if (receipt.status !== "success" || !receipt.result) throw new Error("请在活动中核对操作状态。");
    const pages = stack();
    if (mode === "reset") pages.length = 0;
    if (mode === "replace") pages.pop();
    pages.push({receipt, name, args, label});
    if (pages.length > 12) pages.shift();
    render();
  });
}

window.addEventListener("keyline-receipt", ({detail}) => {
  const op = pending.get(detail.id);
  if (!op || ["pending","running"].includes(detail.status)) return;
  pending.delete(detail.id);
  if (op.page !== current()) return;
  if (detail.status !== "success") {
    say(detail.error || (detail.status === "rejected" ? "已取消操作" : "请在活动中核对结果，避免重复提交。"), true);
    return;
  }
  render();
  say(op.name === "reply" ? "已回复原话题。刷新查看最新消息。" : "更新已核实。刷新查看最新记录。");
});

function citation(receipt,label,part) {
  if (!api.canReference) return;
  return button(label, () => perform(() => api.reference(receipt.id, part)), "primary","quote");
}

function heading(page, title, count) {
  const {receipt,name,args,label} = page;
  return el("div","heading",
    tool("返回","back",back), el("h2","grow",title), count && el("small","",count),
    tool("刷新","refresh",() => run(name,args,label,"replace")),
    receipt.result.url && tool("打开原文","open",() => perform(() => api.open(receipt.id))));
}

function entry(title, subtitle, glyph, click, avatar, time) {
  const row = button("",click,"fill");
  const badge = avatar
    ? el("span","badge people",Array.from(title)[0] || "群")
    : el("span","badge",icon(glyph));
  row.append(badge,el("span","grow",
    el("span","line",el("strong","grow",title),time && el("small","",when(time))),
    subtitle && el("small","preview",subtitle)),el("span","arrow",icon("next")));
  return row;
}

function when(ts) {
  const date = new Date(ts);
  return Number.isNaN(+date) ? "" : date.toLocaleString("zh-CN",{
    month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false
  });
}

function search(label, submit, glyph="search") {
  const field = input(label,queries[tab]);
  field.type = "search";
  const go = () => submit(field.value.trim());
  field.oninput = () => { queries[tab] = field.value; };
  field.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); go(); }
  };
  return el("div","search",icon(glyph),field,tool("打开","arrow",go));
}

function openTable(urlOrToken,mode="reset") {
  if (!urlOrToken) return say("请粘贴飞书多维表格链接或标识。", true);
  let link;
  try { link = new URL(urlOrToken); } catch { /* The connector also accepts tokens. */ }
  const tableId = link?.searchParams.get("table"), viewId = link?.searchParams.get("view");
  if (tableId) return run("rows",{urlOrToken,tableId,...(viewId ? {viewId} : {})},"",mode);
  return run("schema",{urlOrToken},"",mode);
}

function render() {
  nav.replaceChildren(...sections.map(([id,title,glyph]) => {
    const btn = button(title,() => select(id),"",glyph);
    btn.setAttribute("aria-pressed",String(tab === id));
    return btn;
  }));
  main.replaceChildren();
  window.scrollTo(0,0);
  const page = current();
  if (!page) {
    if (tab === "im") return topics();
    if (tab === "docs") return documents();
    return tables();
  }
  const {name, receipt, args, label} = page;
  const data = receipt.result.data;
  if (name === "rows") grid(page);
  else if (name === "schema") schema(page);
  else if (["wiki","drive","search"].includes(name)) files(page);
  else if (["topics","messages"].includes(name)) inbox(page);
  else if (["lookup","thread"].includes(name)) thread(page);
  else {
    main.append(heading(page,receipt.result.title || label || "飞书文档"),
      el("div","actions",citation(receipt,"引用正文")),
      el("article","",data.text || "暂无正文"));
    if (data.truncated) main.append(el("small","","这里仅显示部分内容，请打开原文查看全文。"));
  }
  if (data.nextPageToken) main.append(button("下一页",() =>
    run(name,{...args,pageToken:data.nextPageToken},label),"soft","arrow"));
}

function topics() {
  const filter = input("限定会话 ID（可选）");
  const field = search(person ? "搜索消息或粘贴消息链接" : "群名、发言人或消息链接", query => {
    if (/^(https?:\/\/|om_)/i.test(query)) return run("lookup",{messageId:query});
    if (person && !query) return say("请输入消息关键词。",true);
    const chatId = filter.value.trim();
    return run(person ? "messages" : "topics",{query,...(person && chatId ? {chatId} : {})});
  });
  main.append(field);
  if (person) {
    main.append(el("small","","在已授权的群聊和私聊中搜索。"),el("details","",el("summary","","限定搜索范围"),filter));
  } else {
    main.append(entry("最近话题","浏览本机已接收的消息，选中话题后回复","chat",() => run("topics")),
      el("small","","粘贴飞书消息链接可直接查看原话题和文本附件。"));
  }
}

function inbox(page) {
  const items = page.receipt.result.data.items;
  main.append(heading(page, page.args.query || (person ? "消息搜索" : "最近话题")));
  if (!items.length) main.append(el("small","","没有找到相关消息。"));
  for (const item of items) {
    main.append(entry(item.title,[item.chat,item.description].filter(Boolean).join(" · "),
      "chat",() => run(item.input.eventId ? "thread" : "lookup",item.input),true,item.time));
  }
}

function thread(page) {
  const {receipt, args} = page;
  const {data,title} = receipt.result;
  main.append(heading(page,title || "话题"));
  const list = el("div","scroll");
  for (const msg of data.messages || [{text:data.text}]) {
    const who = msg.sender || "群消息";
    list.append(el("div","stream",el("span","badge people",Array.from(who)[0]),
      el("div","grow",
        el("div","line",el("strong","grow",who),msg.time && el("small","",when(msg.time))),
        el("p","copy",msg.text || "［消息］"))));
  }
  const actions = el("div","actions",citation(receipt,"引用话题"));
  for (const item of data.items || []) {
    const key = item.input;
    if (key.attachmentId) actions.append(button(item.title,() => run("attachment",key),"soft","file"));
    else if (key.messageId) actions.append(button(item.title,() => run("lookup",key),"soft"));
    else if (key.eventId && !args.eventId) actions.append(button(item.title,() => run("thread",key),"soft"));
  }
  main.append(list,actions);
  if (args.eventId && api.actions.includes("bot.reply")) {
    const field = input("回复原话题","","textarea");
    field.maxLength = 3600;
    const send = button("核对回复",() => {
      const text = field.value.trim();
      if (!text) return say("请先填写回复正文。",true);
      run("reply",{eventId:args.eventId,text});
    },"primary","chat");
    main.append(el("div","separator stack",field,
      el("div","line",el("small","grow","确认后发回原话题"),send)));
  }
}

function documents() {
  main.append(search(person ? "搜索文档或粘贴文档链接" : "粘贴文档链接或标识", q => {
    if (!q) return say("请填写文档链接或关键词。", true);
    if (person && !/^https?:\/\//i.test(q)) return run("search",{query:q});
    run("read",{urlOrToken:q});
  }), el("div","stack",
    entry("知识库","浏览空间与下级页面","wiki",() => run("wiki",{},"知识库")),
    entry("云盘","打开文件夹和共享文档","folder",() => run("drive",{},"云盘"))));
  const id = input("文档、知识空间或文件夹标识");
  const locate = (name,key) => button(name,() => {
    const value = id.value.trim();
    if (!value) return say("请填写标识。",true);
    run(({urlOrToken:"read",spaceId:"wiki",folderToken:"drive"})[key],{[key]:value},name);
  },"soft");
  main.append(el("details","",el("summary","","按标识定位"),el("div","stack",id,
    el("div","actions",locate("文档","urlOrToken"),locate("空间","spaceId"),locate("文件夹","folderToken")))));
}

function files(page) {
  const files = page.receipt.result.data.items;
  const items = tab === "table" ? files.filter(file =>
    file.input.folderToken || file.type === "bitable" || /\/base\//.test(file.input.urlOrToken || "")) : files;
  main.append(heading(page,page.label || "文档搜索"));
  if (!items.length) main.append(el("small","",tab === "table" ? "当前目录中没有多维表格。" : "这里还没有可访问的文档。"));
  for (const file of items) {
    const {urlOrToken,folderToken,spaceId,parentNodeToken} = file.input;
    const title = file.title || file.name || "未命名";
    const bitable = file.type === "bitable" || file.objType === "bitable" || /\/base\//.test(urlOrToken || "");
    const open = () => {
      if (folderToken) return run("drive",{folderToken},title);
      if (urlOrToken && bitable) {
        if (tab !== "table") select("table");
        queries.table = urlOrToken;
        return openTable(urlOrToken,"push");
      }
      if (urlOrToken) return run("read",{urlOrToken},title);
      run("wiki",{spaceId},title);
    };
    const line = el("div","line",entry(title,file.description,bitable ? "table" :
      folderToken ? "folder" : urlOrToken ? "file" : "wiki",open));
    line.firstChild.classList.add("grow");
    if (parentNodeToken && file.hasChild !== false) line.append(button("子页面",() =>
      run("wiki",{spaceId,parentNodeToken},title),"soft"));
    main.append(line);
  }
}

function tables() {
  main.append(
    search("粘贴多维表格链接",openTable,"table"),
    el("small","","粘贴表格首页链接可选表，视图链接直接打开对应记录。"),
    entry("从云盘选表","浏览文件夹与多维表格","folder",() => run("drive",{},"云盘")));
  const link = input("多维表格链接或标识"), table = input("数据表 ID"), view = input("视图 ID（可选）");
  const locate = name => button(name === "rows" ? "查看记录" : "选择表格与视图",() => {
    const urlOrToken = link.value.trim(), tableId = table.value.trim(), viewId = view.value.trim();
    if (!urlOrToken || (name === "rows" && !tableId)) return say("请填写表格链接和数据表标识。", true);
    run(name,{urlOrToken,...(tableId ? {tableId} : {}),...(name === "rows" && viewId ? {viewId} : {})});
  },"soft");
  main.append(el("details","",el("summary","","按标识定位"),el("div","stack",link,table,view,
    el("div","actions",locate("rows"),locate("schema")))));
}

function schema(page) {
  const {title,data,remoteId} = page.receipt.result;
  const tables = data.items.filter(item => !item.input.viewId);
  const views = data.items.filter(item => item.input.viewId);
  main.append(heading(page,title || "多维表格"));
  const active = tables.find(item => item.id === remoteId);
  if (active) {
    main.append(el("small","","当前数据表"),entry(active.title || "数据表","查看记录","table",
      () => run("rows",active.input,active.title)));
    for (const item of views) main.append(entry(item.title || "视图","视图","table",
      () => run("rows",item.input,item.title)));
    if (data.fields?.length) main.append(el("details","",el("summary","","字段 · "+data.fields.length),
      el("article","",data.text)));
  }
  const rest = tables.filter(item => item !== active);
  if (rest.length) main.append(el("small","separator",active ? "切换数据表" : "选择数据表"));
  for (const item of rest) main.append(entry(item.title || "数据表","","table",() => run("schema",item.input,item.title)));
  if (!tables.length) main.append(el("small","","没有可用的数据表。"));
}

function text(value, depth=0) {
  if (depth > 4) return "…";
  if (value == null) return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (Array.isArray(value)) return value.map(v => text(v,depth+1)).join("、");
  if (typeof value === "object") return Object.entries(value).map(([k,v]) => k+"："+text(v,depth+1)).join("，");
  return String(value);
}

function cell(key,value) {
  const label = text(value);
  if (/状态|进度|优先级|^(status|priority)$/i.test(key) && label !== "—" && label.length <= 8) {
    const tone = /^(已完成|完成|已关闭|已验收|done|closed)$/i.test(label) ? " done" :
      /^(待|阻塞|延期|未开始|pending|blocked)/i.test(label) ? " wait" : "";
    return el("span","pill"+tone,label);
  }
  const content = el("span","preview",label);
  content.title = label;
  return content;
}

function editRow(panel, item, close) {
  const select = el("select");
  select.setAttribute("aria-label","选择要修改的字段");
  const names = Object.keys(item.values);
  for (const name of names) select.add(new Option(name,name));
  select.add(new Option("指定其他字段",""));
  const body = el("div","stack");
  select.onchange = () => {
    const key = select.value;
    const original = key ? item.values[key] : "";
    const name = input("字段名称",key);
    const numeric = typeof original === "number", bool = typeof original === "boolean";
    const structured = original != null && typeof original === "object";
    const editor = bool ? el("select") : input("新值",structured ? JSON.stringify(original) : original ?? "",numeric ? "input" : "textarea");
    if (bool) {
      editor.add(new Option("是","true"));
      editor.add(new Option("否","false"));
      editor.value = String(original);
      editor.setAttribute("aria-label","新值");
    } else if (numeric) {
      editor.type = "number";
      editor.step = "any";
    }
    const submit = button("核对修改",() => {
      const field = key || name.value.trim();
      if (!field || ["__proto__","prototype","constructor"].includes(field) || (!key && names.includes(field)))
        return say("请指定新的字段名称或直接选择已有字段。",true);
      if (!editor.value.trim()) return say("请填写新值。",true);
      let value = editor.value;
      if (numeric || bool || structured) {
        try { value = JSON.parse(value); }
        catch { return say("字段格式不正确，请核对。",true); }
      }
      if (JSON.stringify(value) === JSON.stringify(original)) return say("内容没有变化。",true);
      run("update",{ ...item.input, fields:{[field]:value} });
    },"primary");
    body.replaceChildren();
    if (!key) body.append(name);
    body.append(el("small","", structured ? "复杂字段，请按飞书格式填写 JSON" : "新值"),editor,
      el("div","actions",submit,button("取消",close)));
  };
  panel.replaceChildren(el("h3","","编辑选中行"),select,body);
  select.onchange();
  select.focus();
}

function grid(page) {
  const {receipt,args,label} = page;
  const {title,data} = receipt.result;
  const items = data.items;
  const columns = [...new Set(items.flatMap(item => Object.keys(item.values)))];
  const fields = stack().findLast(p => p.name === "schema" && p.receipt.result.remoteId === args.tableId)?.receipt.result.data.fields;
  const primary = fields?.find(f => f.isPrimary)?.fieldName;
  if (primary && columns.includes(primary)) columns.unshift(...columns.splice(columns.indexOf(primary),1));
  const headingTitle = title || "多维表格";
  main.append(heading(page,headingTitle,(data.nextPageToken ? "本页 " : "")+items.length+" 行"));
  if (label && label !== headingTitle) main.append(el("small","","视图 · "+label));
  const filter = input("筛选当前页");
  filter.type = "search";
  filter.className = "grow";
  if (!new URLSearchParams(args.urlOrToken.split("?")[1]).has("record")) {
    main.append(el("div","actions",
      button("字段与视图",() => run("schema",{urlOrToken:args.urlOrToken,tableId:args.tableId}),"soft","table"),
      items.length > 1 ? filter : el("small","grow",items.length ? "" : "未找到记录")));
  }
  if (!items.length) return;
  const body = el("tbody");
  const wrapper = el("div","grid",el("table","",el("thead","",
    el("tr","",...(columns.length ? columns : ["记录"]).map(name => el("th","",name)))),body));
  const panel = el("div","stack");
  main.append(wrapper,panel);
  function pick(row,item) {
    for (const other of body.rows) other.setAttribute("aria-selected", String(row === other));
    const details = el("dl");
    for (const [name,value] of Object.entries(item.values)) {
      details.append(el("dt","",name),el("dd","",text(value)));
    }
    panel.replaceChildren(el("div","line",
      el("h3","grow","第 "+row.rowIndex+" 行"),
      item.canReference && citation(receipt,"引用此行",item.id),
      api.actions.includes(api.account+".update") && button("编辑",() =>
        editRow(panel,item,() => pick(row,item)),"soft","edit")),details);
  }
  for (const item of items) {
    const row = el("tr","",...(columns.length ? columns.map(name => el("td","",
      cell(name,Object.hasOwn(item.values,name) ? item.values[name] : undefined))) : [el("td","","空记录")]));
    row.tabIndex = 0;
    row.setAttribute("aria-selected","false");
    row.onclick = () => pick(row,item);
    row.onkeydown = e => {
      if ([" ","Enter"].includes(e.key)) { e.preventDefault(); pick(row,item); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const key = e.key === "ArrowDown" ? "nextElementSibling" : "previousElementSibling";
        let target = row[key];
        while (target?.hidden) target = target[key];
        target?.focus();
      }
    };
    body.append(row);
  }
  const hint = () => panel.replaceChildren(el("small","","选中表格行即可查看详情、引用或编辑。"));
  filter.oninput = () => {
    const query = filter.value.trim().toLowerCase();
    let matches = 0;
    for (const row of body.rows) {
      row.hidden = !row.textContent.toLowerCase().includes(query);
      if (!row.hidden) matches++;
      if (row.hidden && row.getAttribute("aria-selected") === "true") {
        row.setAttribute("aria-selected","false");
        hint();
      }
    }
    if (!matches) panel.replaceChildren(el("small","","当前页没有匹配的记录。"));
    else if (!body.querySelector('[aria-selected="true"]')) hint();
  };
  if (items.length === 1) pick(body.rows[0],items[0]);
  else hint();
}
render();
</script></body></html>`;
