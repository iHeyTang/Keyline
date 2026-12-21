import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { unzipSync } from "fflate";
import { runMicroToolSandbox,validateMicroToolManifest } from "./micro-tool-runner.ts";
import { opaque } from "./proactive-policy.ts";
import type { FolderWatcher, ToolRegistryRecord } from "./protocol.ts";
import { officialKitArchive } from "./recommendation-catalog.ts";

export type WatcherKit="purchase-comparison"|"store-insights";
export function isWatcherKit(slug:string):slug is WatcherKit {
  return slug==="purchase-comparison" || slug==="store-insights";
}

function tableOnly(rule:FolderWatcher) {
  return !!rule.extensions.length && rule.extensions.every(ext=>/^\.?(csv|tsv)$/i.test(ext));
}

export function kitKind(rule:FolderWatcher):WatcherKit|undefined {
  if (!tableOnly(rule)) return;
  const text=rule.promptTemplate.normalize("NFKC").trim();
  if (/不(?:要|用|必|能|需要|再|做|比较|对比|检查|分析|核对|统计|计算)|无需|禁止|别(?:再|做|比较|对比|检查|分析|核对|统计|计算)|跳过|如果|假如|例如|本次|这次|临时|手动|假设|翻译|回写|写回|覆盖|汇率|美元|去重|发送|发给|上传|\b(?:if|not|never|without|don't|manual|example|skip|convert|currency|send|upload)\b/i.test(text)) return;
  const purchase=/采购比价|(?:比较|对比)(?:各家?|不同|多家)?(?:供应商)?报价|到货成本|\b(?:compare (?:supplier )?quotes|landed cost)\b/i.test(text);
  const inventory=/(?:检查|核对|统计|分析)(?:门店)?库存|安全库存|补货(?:缺口|清单|建议)|\b(?:check inventory|low stock|restock|safety stock)\b/i.test(text);
  if (purchase!==inventory) return purchase?"purchase-comparison":"store-insights";
}

export function kitSpec(kind:WatcherKit,en:boolean) {
  if (kind==="purchase-comparison") return {
    title:en?"Compare quotes":"采购比价",
    description:en?"Compare landed costs using supplier, item, quantity, tax-inclusive price and shipping. Local CSV/TSV only."
      :"按供应商、商品、数量、含税单价和运费比较到货成本。仅使用本机 CSV 或 TSV，不连接持续来源。",
  };
  return {
    title:en?"Store insights":"门店经营分析",
    description:en?"Check stock gaps using store, SKU, stock and safety stock. Local CSV/TSV only."
      :"对照门店、SKU、当前库存和安全库存计算补货缺口。仅使用本机 CSV 或 TSV，不连接持续来源。",
  };
}

// The build ships a verified optional .kpack. Without this reference, the
// original package cannot be distinguished from an unrelated namesake.
const modules=["tool.mjs","panel.mjs","history.mjs","tabular.mjs","imports.mjs",
  "source-reader.mjs","source-panel.mjs","source-monitor.mjs"];
const allowed=new Set(["storage","keyline:workspace:read","keyline:projects:read","keyline:sources:read","keyline:bitable:read"]);
const catalog=new Map<WatcherKit,ReturnType<typeof reference>>();
function reference(slug:WatcherKit) {
  const {archiveBase64}=officialKitArchive("keyline-"+slug);
  const pack=unzipSync(Buffer.from(archiveBase64,"base64"));
  const bytes=pack["tools/"+slug+".ktool"];
  const files=unzipSync(bytes);
  const manifest=validateMicroToolManifest(JSON.parse(Buffer.from(files["manifest.json"]).toString()));
  if (manifest.slug!==slug || manifest.entry!=="tool.mjs" || manifest.ui!=="a2ui" || manifest.headless===false ||
      !manifest.materialInput?.acceptsText || manifest.exec || manifest.permissions.some(p=>!allowed.has(p)))
    throw Error("此套装不支持本机只读预处理。");
  return {manifest,files,signature:opaque(bytes)};
}

export function trustedKit(record:ToolRegistryRecord,kind:WatcherKit,rule:FolderWatcher) {
  const dir=record.packageDir;
  if (!dir || !record.enabled || !tableOnly(rule) || record.slug!==kind || record.sourceKind!=="community_package" ||
      record.pluginSlug || record.projectId && record.projectId!==rule.projectId || !record.materialInput?.acceptsText ||
      rule.extensions.some(ext=>!record.materialInput!.extensions.includes(ext.replace(/^\./,"").toLowerCase()))) return;
  try {
    const ref=catalog.get(kind)??reference(kind);
    catalog.set(kind,ref);
    const {manifest,files,signature}=ref;
    if (!lstatSync(dir).isDirectory() || record.id!==manifest.id || record.version!==manifest.version ||
        !isDeepStrictEqual(record.materialInput,manifest.materialInput) || !isDeepStrictEqual(record.permissions,manifest.permissions) ||
        !isDeepStrictEqual(record.inputSchema,manifest.inputSchema)) return;
    for (const name of ["manifest.json",...modules]) {
      const path=join(dir,name), actual=lstatSync(path);
      if (!actual.isFile() || actual.size!==files[name].length || !readFileSync(path).equals(files[name])) return;
    }
    return {ref,stamp:opaque(record.id,record.createdAt,record.version,record.title,signature)};
  } catch { /* A missing, disabled or modified kit is never an automatic candidate. */ }
}

// Both actual preprocessing and trials use the same code, fresh storage and
// text-only input. No workspace bridge, saved source, account, or filesystem
// read grant goes into the sandbox. Copy only bundled code after verifying the
// installation so an edit during process startup cannot substitute a module.
export async function runWatcherKit(record:ToolRegistryRecord,text:string,rule:FolderWatcher) {
  const verified=isWatcherKit(record.slug) && trustedKit(record,record.slug,rule);
  if (!verified || rule.toolId && rule.toolId!==record.id) throw Error("套装或监听范围已变化，请重新试用工具。");
  const {manifest,files}=verified.ref;
  const root=mkdtempSync(join(tmpdir(),"kl-file-trial-"));
  try {
    const packageDir=join(root,"tool");
    mkdirSync(packageDir);
    for(const name of modules) writeFileSync(join(packageDir,name),files[name]);
    const result=await runMicroToolSandbox({...record,packageDir},{text},{
      actor:"agent",rootDataDir:join(root,"data"),manifestOverride:{...manifest,permissions:[]},timeoutMs:8000,
    });
    const out=result.output as {heading?:string;rows?:unknown[];stats?:string[][];detail?:string;unresolved?:number};
    if (!out || typeof out.heading!=="string" || !out.heading.trim() || !out.rows?.length || !Array.isArray(out.stats)
        || out.rows.length===out.unresolved || result.artifacts.length || result.clipboardText)
      throw Error("没有可核对的有效数据，请检查文件表头、必填列和数值。");
    return {output:out};
  } finally { rmSync(root,{recursive:true,force:true}); }
}
