import type { FolderWatcher } from "./protocol.ts";
import { localToolCode, localToolSpec } from "./proactive-tool-templates.ts";

export type FileToolKind = "dedupe-lines" | "pretty-json" | "csv-total";

// A file being a spreadsheet is not a request to deduplicate it. Only offer
// work explicitly included in the persistent instructions. Do not infer a
// business key, currency conversion, grouping or a destination for the result.
export function fileToolKind(rule: FolderWatcher): FileToolKind | undefined {
  if (rule.extensions.length !== 1) return;
  const ext = rule.extensions[0].toLowerCase().replace(/^\./,"");
  const text = rule.promptTemplate.normalize("NFKC").trim();
  if (!text || /不(?:要|用|必|能|需要)|无需|禁止|别再|跳过|本次|这次|假如|如果|例如|手动|临时|发给|回写|写回|覆盖|上传|删除文件|\b(?:not|never|don't|manually|example|if|overwrite|upload|send)\b/i.test(text)) return;
  if ((ext === "txt" || ext === "log") &&
      /逐行去重|按行去重|去除重复行|删除重复行|去掉重复行|\b(?:deduplicate lines|dedupe lines|remove duplicate lines)\b/i.test(text) &&
      !/空格|忽略大小写|最后一|\b(?:ignore|case.insensitive|last occurrence)\b/i.test(text)) return "dedupe-lines";
  if (ext === "json" && /(?:格式化|美化)\s*JSON|JSON\s*(?:格式化|美化)|\b(?:format|pretty[- ]?print) (?:the )?JSON\b/i.test(text)
      && !/压缩|排序|四格|4\s*个?空格|\b(?:minify|sort)\b/i.test(text)) return "pretty-json";
  if (ext === "csv" &&
      /整行去重|逐行去重|按行去重|去除重复行|\b(?:deduplicate|dedupe) (?:exact |identical )?rows\b/i.test(text) &&
      /汇总金额|金额汇总|合计金额|金额合计|计算总金额|\b(?:total|sum) (?:the )?amounts?\b/i.test(text) &&
      !/币种|汇率|分组|分开|分类汇总|按月|按日|\b(?:group|convert|currency|by month)\b/i.test(text)) return "csv-total";
}

// This function is serialized as a standalone permission-free .ktool command.
// Compare complete decoded rows, including whitespace. No inferred headers,
// floating-point arithmetic, silent skipping of invalid rows or formula evaluation.
function totalCsv(input:Record<string,unknown>,en:boolean) {
  const text=input.text;
  const invalid=()=>new Error(en ? "Use a valid CSV with one Amount column and amounts to two decimal places."
    : "请使用列数一致的 CSV，并保留唯一的「金额」或 Amount 列。金额须为最多两位小数的数字。");
  if (typeof text!=="string" || !text.trim() || text.length>32_000) throw invalid();
  const csv=text.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n");
  const rows:string[][]=[];
  let row:string[]=[], cell="", quoted=false, closed=false;
  for(let i=0;i<=csv.length;i++) {
    const c=csv[i]??"\n";
    if (quoted) {
      if(c!=='"') cell+=c;
      else if(csv[i+1]==='"') {cell+='"';i++;}
      else {quoted=false;closed=true;}
    } else if(c==="," || c==="\n") {
      const blank=!row.length && !closed && !cell;
      row.push(cell);
      cell="";closed=false;
      if(c==="\n") {
        if(!blank) rows.push(row);
        row=[];
      }
    } else if (closed || (c==='"' && cell)) throw invalid();
    else if(c==='"') quoted=true;
    else cell+=c;
  }
  const header=rows.shift();
  if(quoted || !header || !rows.length) throw invalid();
  const matches=header.flatMap((h,i)=>/^(?:金额|amount)$/i.test(h.trim())?[i]:[]);
  if(matches.length!==1) throw invalid();
  const seen=new Set<string>();
  let cents=0n;
  for (const fields of rows) {
    if(fields.length!==header.length) throw invalid();
    const key=JSON.stringify(fields);
    if(seen.has(key)) continue;
    seen.add(key);
    const amount=/^(-?)(\d{1,18})(?:\.(\d{1,2}))?$/.exec(fields[matches[0]].trim());
    if(!amount) throw invalid();
    cents+=(amount[1] ? -1n : 1n)*BigInt(amount[2]+(amount[3]??"").padEnd(2,"0"));
  }
  const digits=(cents<0n ? -cents : cents).toString().padStart(3,"0");
  const total=(cents<0n ? "-" : "")+digits.slice(0,-2)+"."+digits.slice(-2);
  return en ? rows.length+" rows, "+seen.size+" unique. Total amount: "+total
    : "共 "+rows.length+" 行，整行去重后 "+seen.size+" 行，金额合计 "+total;
}

export function fileToolTemplate(kind:FileToolKind,en:boolean) {
  if(kind!=="csv-total") return {...localToolSpec(kind,en),code:localToolCode(kind,en)};
  return {
    title:en?"Deduplicate CSV and total amounts":"CSV 整行去重与金额汇总",
    description:en?"Count identical rows once and total a single Amount column in one currency."
      :"完全相同的行只计一次，汇总唯一的「金额」或 Amount 列。请使用同一币种，金额最多保留两位小数。",
    inputSchema:{type:"object",required:["text"],properties:{
      text:{type:"string",title:en?"CSV text":"CSV 文本",maxLength:32_000},
    }},
    code:"export default function run(input) { return { output: ("+totalCsv.toString()+")(input, "+JSON.stringify(en)+") }; }",
  };
}
