import type { AutomationTaskSource } from "../../packages/agent/protocol.ts";

// Presentation only. Leave custom templates, ordinary user text and ambiguous
// inputs alone. Neither task attribution nor the execution prompt comes from this.
export function triggerBrief(source: AutomationTaskSource | undefined, text: string): string | undefined {
  if (source?.kind === "watcher") {
    const m = /^【文件夹自动监听 · [^\n]+】\n监测到新文件落地：([^\n]+)\n文件路径：[^\n]+\n\n([\s\S]+)$/.exec(text);
    if (!m) return;
    const instructions = m[2].split(/^【本地小工具预处理结果（/m,1)[0].trim();
    return [m[1], instructions].filter(Boolean).join("\n");
  }
  if (source?.kind !== "signal_flow") return;
  const marker = "【触发来源 · ";
  const start = text.indexOf(marker);
  if (start < 0 || start !== text.lastIndexOf(marker) || (start && !text.slice(0,start).endsWith("\n\n"))) return;
  const match = /^【触发来源 · [^\n]+】\n标题：([^\n]+)\n(?:原链接：[^\n]+\n)?来源标识：`[^`\n]+`\n\n触发数据：\n```json\n([\s\S]{1,6100}?)\n```(?:\n|$)/.exec(text.slice(start));
  if (!match) return;
  const parts = [match[1]];
  try {
    const data = JSON.parse(match[2]);
    if (match[0].includes("来源标识：`batch:" + source.ruleId + ":") &&
        Array.isArray(data?.items) && data.items.length > 0 && data.items.length===data.batchCount &&
        match[1].endsWith(" · 合并处理 "+data.batchCount+" 条记录")) {
      // Only display record titles. Keep URLs, payloads and internal keys in the full input.
      const titles:string[]=[];
      for (const item of data.items.slice(0,4)) {
        const title=typeof item?.title==="string" ? item.title.trim() : "";
        if (!title || /[\r\n]|https?:\/\/|password|token|secret|auth|cookie|credential|api.?key|密码|密钥|口令|验证码/i.test(title)) continue;
        titles.push(title.length>52 ? title.slice(0,51)+"…" : title);
      }
      if (titles.length) parts.push(titles.join(" · ")+(titles.length<data.items.length?" …":""));
    } else {
      const fields = data?.fields && typeof data.fields === "object" ? data.fields : data;
      if (fields && typeof fields === "object" && !Array.isArray(fields)) {
        const summary = [];
        for (const [key,value] of Object.entries(fields)) {
          if (!key.trim() || key.length>28 || /[\r\n]|^(id|title|url|entityKey|originRef|timestamp|sourceId|eventType)$|password|token|secret|auth|cookie|credential|api.?key|密码|密钥|口令|验证码/i.test(key)) continue;
          if (!(typeof value === "number" || typeof value === "string" && value.trim() && value.length<=60 && !/[\r\n]/.test(value))) continue;
          summary.push(key+" "+value);
          if (summary.length===3) break;
        }
        if (summary.length) parts.push(summary.join(" · "));
      }
    }
  } catch { /* Truncated payloads remain available in the full brief. */ }
  const instructions = text.slice(0,start).trim();
  if (instructions) parts.push(instructions);
  return parts.join("\n");
}
