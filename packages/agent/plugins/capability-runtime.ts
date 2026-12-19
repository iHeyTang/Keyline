import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CapabilityAction, CapabilityGrant, CapabilityInput, CapabilityPlugin, CapabilityReceipt,
  CapabilityResult, CapabilitySnapshot,
} from "./capability-types.ts";
import { isRecord, requireCapability as check, validateInput } from "./capability-manifest.ts";

export interface CapabilityScope { taskId?: string; channelId?: string; agentId?: string; projectId?: string }
export interface CapabilityBinding {
  plugin: CapabilityPlugin;
  /** Includes install generation + principal, not transient connection health. */
  principal: (endpointId: string) => string;
  preview?: (action: CapabilityAction, endpointId: string, input: CapabilityInput) => Promise<unknown>;
  recovery?: (action: CapabilityAction, input: CapabilityInput, id: string) => CapabilityInput | undefined;
  run: (action: CapabilityAction, endpointId: string, input: CapabilityInput, requestId: string) => Promise<unknown>;
}
interface RuntimeOptions {
  dataDir: string;
  bindings: () => CapabilityBinding[];
  resolveProject: (taskId?: string) => string | undefined;
  checkWrite?: (receipt: CapabilityReceipt) => void;
  onChange?: () => void;
}
type SavedGrant = CapabilityGrant & { revision: string };
type SavedReceipt = CapabilityReceipt & { revision: string; request: string };
type Journal = { version: 1; grants: SavedGrant[]; receipts: SavedReceipt[] };
type Target = Pick<CapabilityGrant,"slug" | "endpointId" | "actionId">;
const key = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const scopeOf = (r: CapabilityScope) => r.taskId ? "task:" + r.taskId : "channel:" + (r.channelId ?? "");
const grantKey = (g: CapabilityGrant) => key(g.slug,g.agentId,g.endpointId,g.actionId,g.projectId,g.resourceId);
function receiptView(r: SavedReceipt): CapabilityReceipt {
  const { revision, request, ...view } = r;
  return structuredClone(view);
}

export function checkedResult(raw: unknown, plugin: CapabilityPlugin, action: CapabilityAction): CapabilityResult {
  check(isRecord(raw) && Object.hasOwn(raw,"data") && Buffer.byteLength(JSON.stringify(raw)) <= 1024 * 1024,
    "插件结果为空或过大，请改用分页或文件交付");
  check(!raw.status || ["running","success","failed"].includes(String(raw.status)), "无效的插件回执");
  const result: CapabilityResult = { data: raw.data };
  if (typeof raw.title === "string") result.title = raw.title.slice(0,500);
  if (typeof raw.remoteId === "string") result.remoteId = raw.remoteId;
  if (raw.status) result.status = raw.status as CapabilityResult["status"];
  if (isRecord(raw.nextInput)) result.nextInput = raw.nextInput;
  if (typeof raw.url === "string" && URL.canParse(raw.url)) {
    const url = new URL(raw.url);
    const origins = plugin.webApps.filter(a => a.account === action.account).flatMap(a => a.origins);
    const hosts = plugin.resources.find(r => r.id === action.resource)?.hosts ?? [];
    if (url.protocol === "https:" && !url.username && !url.password &&
       (origins.includes(url.origin) || (!url.port && hosts.some(h => url.hostname === h || url.hostname.endsWith("." + h))))) {
      result.url = url.href;
    }
  }
  return result;
}

/** The desktop owns this private journal. It is never placed under a plugin's data directory.
 * Every transition to running is persisted before dispatch, including paid requests. */
export class CapabilityRuntime {
  private readonly file: string;
  private journal: Journal;
  private readonly busy = new Set<string>();
  private readonly nextCheck = new Map<string,number>();
  private readonly timer: NodeJS.Timeout;
  private readonly options: RuntimeOptions;
  constructor(options: RuntimeOptions) {
    this.options = options;
    mkdirSync(options.dataDir, { recursive:true, mode:0o700 });
    this.file = join(options.dataDir, "capability-journal.json");
    this.journal = { version:1, grants:[], receipts:[] };
    if (existsSync(this.file)) {
      try {
        const data = JSON.parse(readFileSync(this.file, "utf8"));
        check(data?.version === 1 && Array.isArray(data.grants) && Array.isArray(data.receipts), "回执版本不支持");
        this.journal = data;
        for (const r of this.journal.receipts) {
          if (r.status === "running" && !r.result?.nextInput) {
            r.status = "unknown";
            r.error = "执行期间应用中断。请先在原平台核对，未自动重发。";
          }
        }
      } catch {
        // Refuse further side effects if we cannot establish whether they already happened.
        this.disabled = true;
        this.journal = { version:1, grants:[], receipts:[] };
      }
    }
    this.timer = setInterval(() => this.poll(), 30_000);
    this.timer.unref();
  }
  private disabled = false;
  close() { clearInterval(this.timer); }

  private save() {
    check(!this.disabled, "能力记录不可用，请检查本地备份");
    const tmp = this.file + "." + randomUUID();
    try {
      // Reads are previews, not a second local index. Do not store document bodies on disk.
      const receipts = this.journal.receipts.filter(r => r.risk !== "read" || r.source === "automation")
        .map(r => r.risk === "read" ? {...r, result:undefined} : r);
      writeFileSync(tmp,JSON.stringify({ ...this.journal,receipts }),{ mode:0o600, flush:true });
      renameSync(tmp,this.file);
    } catch (err) {
      this.disabled = true;
      throw err;
    }
    this.options.onChange?.();
  }

  private resolve(t: Target) {
    check(!this.disabled, "能力记录不可用，请检查本地备份");
    const binding = this.options.bindings().find(x => x.plugin.slug === t.slug);
    const action = binding?.plugin.actions.find(a => a.id === t.actionId);
    const account = binding?.plugin.identities.find(i => i.endpointId === t.endpointId && i.account === action?.account);
    check(binding && action && account?.connected, "应用或账号已停用，请先连接并确认身份");
    const revision = key(binding.plugin.version, binding.principal(t.endpointId), action);
    return { binding, action, revision };
  }

  private verify(r: SavedReceipt, checkGrant = r.source !== "panel") {
    const target = this.resolve(r);
    check(r.revision === target.revision, "插件、权限或账号已变更，请重新确认");
    check(r.projectId === this.options.resolveProject(r.taskId), "任务所属项目已变更");
    if (checkGrant) {
      const field = target.action.resourceKey;
      check(r.agentId && this.journal.grants.some(g => g.revision === r.revision &&
        g.slug === r.slug && g.endpointId === r.endpointId && g.agentId === r.agentId &&
        g.actionId === r.actionId && (!g.projectId || g.projectId === r.projectId) &&
        (!g.resourceId || (field && r.input[field] === g.resourceId))), "该伙伴尚未获准使用此账号、动作或资源");
    }
    return target;
  }

  private get(id: unknown) {
    const r = this.journal.receipts.find(x => x.id === id);
    check(r,"找不到对应的操作");
    return r;
  }

  private activeGrant(g: SavedGrant) {
    try { return this.resolve(g).revision === g.revision; } catch { return false; }
  }

  list(scope: CapabilityScope): CapabilitySnapshot {
    check(!this.disabled,"能力记录不可用，请检查本地备份");
    const receipts: CapabilityReceipt[] = [];
    for (const r of this.journal.receipts) {
      if (scopeOf(scope) !== scopeOf(r) || (scope.agentId && scope.agentId !== r.agentId)) continue;
      try { this.verify(r); } catch { continue; }
      receipts.push(receiptView(r));
    }
    return { plugins:this.options.bindings().map(b => b.plugin),
      grants:this.journal.grants.filter(g => (!scope.agentId || g.agentId === scope.agentId) && this.activeGrant(g)).map(({revision, ...g}) => g),
      receipts:receipts.sort((a,b) => b.updatedAt - a.updatedAt).slice(0,100) };
  }

  grant(g: CapabilityGrant, enabled: boolean) {
    check(typeof g.agentId === "string" && g.agentId.trim(), "请先选择伙伴");
    const { action, revision } = this.resolve(g);
    check(action.expose.includes("agent") || action.expose.includes("automation"),"动作未开放给伙伴");
    check(!g.resourceId || action.resourceKey, "该动作不支持按资源授权");
    this.journal.grants = this.journal.grants.filter(x => grantKey(x) !== grantKey(g));
    if (enabled) this.journal.grants.push({ ...g, revision });
    else {
      for (const r of this.journal.receipts) {
        if (r.agentId !== g.agentId || r.endpointId !== g.endpointId || r.actionId !== g.actionId || r.slug !== g.slug) continue;
        if (g.projectId && g.projectId !== r.projectId) continue;
        if (g.resourceId && (!action.resourceKey || r.input[action.resourceKey] !== g.resourceId)) continue;
        if (r.status === "pending" && r.source !== "panel") r.status = "rejected";
        if (r.risk === "read") delete r.result;
      }
    }
    this.save();
    return {ok:true};
  }

  invalidate(slug?: string, endpointId?: string) {
    const matches = (x: {slug:string;endpointId:string}) => (!slug || x.slug === slug) && (!endpointId || x.endpointId === endpointId);
    const changed = this.journal.grants.some(matches) || this.journal.receipts.some(matches);
    this.journal.grants = this.journal.grants.filter(g => !matches(g));
    for (const r of this.journal.receipts.filter(matches)) {
      if (r.status === "pending") r.status = "rejected";
      if (r.risk === "read") delete r.result;
      r.revision = "";
    }
    if (!this.disabled && changed) this.save();
  }

  async invoke(t: Target, input: CapabilityInput, requestId: string, scope: CapabilityScope, source: CapabilityReceipt["source"]) {
    const {binding,action,revision} = this.resolve(t);
    check(action.expose.includes(source), "该入口未获准执行此动作");
    check(typeof requestId === "string" && requestId.length > 0 && requestId.length <= 200,"缺少请求编号");
    validateInput(action,input);
    const request = key(t.slug,t.endpointId,source,scope.agentId,scopeOf(scope),requestId);
    const existing = this.journal.receipts.find(r => r.request === request);
    if (existing) {
      this.verify(existing);
      check(existing.actionId === t.actionId && key(existing.input) === key(input),"不能用同一请求编号变更动作或参数");
      return receiptView(existing);
    }
    const now = Date.now();
    const r: SavedReceipt = {
      slug:t.slug,endpointId:t.endpointId,actionId:t.actionId,taskId:scope.taskId,agentId:scope.agentId,channelId:scope.channelId,
      id:randomUUID(),request,revision,source,input:structuredClone(input),risk:action.risk,
      projectId:this.options.resolveProject(scope.taskId), createdAt:now,updatedAt:now,
      status:action.risk === "read" ? "running" : "pending",
      ...(action.risk !== "read" ? {expiresAt:now + 15*60_000} : {}),
    };
    this.verify(r);
    if (r.status === "pending" && binding.preview) {
      r.before = await binding.preview(action,r.endpointId,r.input);
      this.verify(r);
      const race = this.journal.receipts.find(item => item.request === request);
      if (race) {
        check(race.actionId === r.actionId && key(race.input) === key(input),"同一请求已提交不同参数");
        return receiptView(race);
      }
    }
    if (r.risk === "read" && this.journal.receipts.length >= 200) {
      const discard = this.journal.receipts.findIndex(x => x.risk === "read" && x.source !== "automation" && !this.busy.has(x.id));
      if (discard >= 0) this.journal.receipts.splice(discard,1);
    }
    this.journal.receipts.push(r);
    if (r.status === "pending") { this.save(); return receiptView(r); }
    return this.execute(r);
  }

  async decide(id: unknown, approve: boolean) {
    const r = this.get(id);
    if (r.status !== "pending") { this.verify(r); return receiptView(r); }
    if (!approve || Date.now() >= (r.expiresAt ?? 0)) {
      r.status = "rejected";
      r.updatedAt = Date.now();
      this.save();
      return receiptView(r);
    }
    const { binding,action } = this.verify(r);
    this.options.checkWrite?.(r);
    if (binding.preview) {
      const before = await binding.preview(action,r.endpointId,r.input);
      this.verify(r);
      if (r.status !== "pending") return receiptView(r);
      check(Date.now() < (r.expiresAt ?? 0) && key(before) === key(r.before), "目标数据已变更或审批已超时，请重新预览");
    }
    this.options.checkWrite?.(r);
    r.approvedAt = Date.now();
    return this.execute(r);
  }

  private async execute(r: SavedReceipt, refresh = false) {
    const { binding,action } = this.verify(r);
    if (this.busy.has(r.id)) return receiptView(r);
    const op = refresh ? binding.plugin.actions.find(a => a.id === action.followUp && a.risk === "read" && a.account === action.account) : action;
    const input = refresh ? r.result?.nextInput : r.input;
    check(op && input,"当前任务没有可用的只读查询方式");
    validateInput(op,input);
    if (refresh && r.source !== "panel") {
      const query = this.resolve({...r,actionId:op.id});
      this.verify({...r,actionId:op.id,input,revision:query.revision});
    }
    if (!refresh) {
      r.status = "running";
      const nextInput = binding.recovery?.(action,r.input,r.id);
      if (nextInput && action.followUp) r.result = {data:null, nextInput, remoteId:r.id};
      this.save();
    }
    this.busy.add(r.id);
    try {
      const raw = await binding.run(op,r.endpointId,structuredClone(input),r.id);
      this.verify(r);
      const result = checkedResult(raw,binding.plugin,op);
      if (result.status === "running" && action.risk === "read" && !action.followUp) {
        result.status = "success"; // The status query itself completed. Remote state is retained in data.
        delete result.nextInput;
      } else if (result.status === "running") {
        check(action.followUp && result.remoteId && result.nextInput, "远程任务缺少查单编号或查询参数");
      }
      r.result = result;
      r.status = result.status ?? "success";
      delete r.error;
    } catch (e) {
      if (!refresh) r.status = r.risk === "read" ? "failed" : "unknown";
      r.error = (e instanceof Error ? e.message : "执行异常").slice(0,500);
    } finally {
      r.updatedAt = Date.now();
      this.busy.delete(r.id);
      this.save();
    }
    this.verify(r);
    return receiptView(r);
  }

  async refresh(id: unknown) {
    const r = this.get(id);
    check((r.status === "running" || r.status === "unknown") && r.result?.nextInput, "只允许续查原任务");
    return this.execute(r,true);
  }

  private poll() {
    if (this.disabled) return;
    const now = Date.now();
    for (const r of this.journal.receipts) {
      if (r.status === "pending" && (r.expiresAt ?? 0) <= now) {
        r.status = "rejected"; r.updatedAt = now; this.save();
      }
      if (r.status === "running" && r.result?.nextInput && (this.nextCheck.get(r.id) ?? 0) <= now) {
        this.nextCheck.set(r.id,now + (r.error ? 300_000 : 30_000));
        void this.refresh(r.id).catch(() => { this.nextCheck.set(r.id,now + 300_000); });
      }
    }
  }

  async reference(id:unknown, scope:CapabilityScope) {
    const r = this.get(id);
    const { action } = this.scoped(id, scope, true);
    check(action.risk === "read","仅可引用读取结果");
    const { binding } = this.verify(r,true);
    // Verify current platform access. A cached block may have been deleted or unshared.
    const raw = await binding.run(action,r.endpointId,structuredClone(r.input),randomUUID());
    this.verify(r,true);
    const result = checkedResult(raw,binding.plugin,action);
    check(!result.status || result.status === "success","引用资源已失效，请重新选择");
    return result;
  }

  scoped(id: unknown, scope: CapabilityScope, reference = false) {
    const r = this.get(id);
    check(scopeOf(r) === scopeOf(scope) && r.agentId === scope.agentId,"请在原任务或对话中使用该结果");
    check(r.result && r.status === "success","当前尚无可引用结果");
    const { action, binding } = this.verify(r,reference || r.source !== "panel");
    return { receipt:receiptView(r), result:r.result, action, plugin:binding.plugin };
  }

  tools(scope: CapabilityScope) {
    if (!scope.agentId || !this.journal.grants.some(g => g.agentId === scope.agentId)) return [];
    const projectId = this.options.resolveProject(scope.taskId);
    const tools = new Map<string,{pluginSlug:string;pluginName:string;target:Target;tool:{
      name:string;description:string;inputSchema:Record<string,unknown>;riskLevel:"read"|"write"
    }}>();
    for (const g of this.journal.grants) {
      if (!scope.agentId || g.agentId !== scope.agentId || (g.projectId && g.projectId !== projectId) || !this.activeGrant(g)) continue;
      const { binding,action } = this.resolve(g);
      if (!action.expose.includes("agent")) continue;
      const name = "kl_" + action.id.replace(/[^a-z0-9_]/gi,"_").slice(0,36) + "_" + key(g.slug,g.actionId,g.endpointId).slice(0,16);
      const account = binding.plugin.identities.find(i => i.endpointId === g.endpointId);
      tools.set(name,{pluginSlug:g.slug,pluginName:binding.plugin.name,target:{slug:g.slug,endpointId:g.endpointId,actionId:g.actionId},
        tool:{ name,description:[account?.title,action.title,action.description,action.risk !== "read" ? "需用户在应用中批准，pending 不表示成功" : ""].filter(Boolean).join(" · "),
          inputSchema:action.inputSchema,riskLevel:action.risk === "read" ? "read" : "write" }});
    }
    return [...tools.values()];
  }
}
