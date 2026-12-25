import { resultNavigation } from "./capability-web.ts";
import { migrateOfficialConnectorSlug } from "./official-slug-migration.ts";
import type { PluginPreferences } from "./capability-preferences.ts";
import { resourceId as canonicalId } from "./resource-id.ts";
import { CapabilityPreflightError } from "./capability-mcp-plan.ts";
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
  panelHtml?: string;
  plugin: CapabilityPlugin;
  skills?: readonly (Omit<import("./plugin-skills.ts").PluginSkillSource,"directory"> & {directory?:string})[];
  /** Includes install generation + principal, not transient connection health. */
  principal: (endpointId: string) => string;
  recoveryPrincipal?: (endpointId: string) => string;
  /** Trusted bundled providers can add an optional pageToken within an existing read grant. */
  paginatedReads?: readonly string[];
  legacyAction?: (name:string,args:CapabilityInput) => {actionIds:string[]; endpointId?:string;input:CapabilityInput} | undefined;
  /** Trusted adapters may verify a compound locator against the readback ID. */
  referenceId?: (action:CapabilityAction,input:CapabilityInput) => string | undefined;
  validateTarget?: (action: CapabilityAction, input:CapabilityInput) => void;
  preview?: (action: CapabilityAction, endpointId: string, input: CapabilityInput, scope:CapabilityScope) => Promise<unknown>;
  recovery?: (action: CapabilityAction, input: CapabilityInput, id: string) => CapabilityInput | undefined;
  run: (action: CapabilityAction, endpointId: string, input: CapabilityInput, requestId: string, beforeDispatch?: () => void, approvedPreview?:unknown, scope?:CapabilityScope) => Promise<unknown>;
}
function validateRequest(binding:CapabilityBinding,action:CapabilityAction,input:CapabilityInput) {
  if (binding.plugin.accounts?.some(a=>a.id===action.account && a.mcpDiscovery)) {
    // The up-to-date, potentially nested JSON schema is checked by the transport before dispatch.
    check(isRecord(input) && Buffer.byteLength(JSON.stringify(input)) <= 256 * 1024, "MCP 工具参数无效或过大");
  } else validateInput(action,input);
}

interface RuntimeOptions {
  dataDir: string;
  bindings: () => CapabilityBinding[];
  resolveProject: (taskId?: string) => string | undefined;
  canAccessMatter?: (scope: CapabilityScope) => boolean;
  checkWrite?: (receipt: CapabilityReceipt, browserSubject?:string) => void;
  onChange?: () => void;
}
type SavedGrant = CapabilityGrant & { revision: string };
type SavedReceipt = CapabilityReceipt & { revision: string; request: string; recoveryKey?:string; ownerLookup?:boolean };
type Handoff = { slug?:string; agentId?:string; scope:string; endpointId:string; resource:string };
type Journal = { version: 1; reauthorize?:PluginPreferences["access"]; review?:CapabilityGrant[]; disabledSkills?:{slug:string;id:string;agentId:string}[]; managedWrites?:string[]; handoffs?:Handoff[]; grants: SavedGrant[]; receipts: SavedReceipt[] };
type Target = Pick<CapabilityGrant,"slug" | "endpointId" | "actionId">;
const key = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const scopeOf = (r: CapabilityScope) => r.taskId ? "task:" + r.taskId : "channel:" + (r.channelId ?? "");
const grantKey = (g: CapabilityGrant) => key(g.slug,g.agentId,g.endpointId,g.actionId,g.projectId,g.resourceId);
function receiptView(r: SavedReceipt): CapabilityReceipt {
  const { revision, request, recoveryKey, ownerLookup, ...view } = r;
  return structuredClone(view);
}

function callerView(r: SavedReceipt): CapabilityReceipt {
  const result = receiptView(r);
  // The owner's review data may contain private original values or message text.
  if (r.source !== "panel" && r.risk !== "read") {
    delete result.before;
    if (result.result) result.result = {remoteId:result.result.remoteId,status:result.result.status,data:null};
  }
  return result;
}

export function checkedResult(raw: unknown, plugin: CapabilityPlugin, action: CapabilityAction): CapabilityResult {
  check(isRecord(raw) && Object.hasOwn(raw,"data") && Buffer.byteLength(JSON.stringify(raw)) <= 1024 * 1024,
    "插件结果为空或过大，请改用分页或文件交付");
  check(!raw.status || ["running","success","failed"].includes(String(raw.status)), "无效的插件回执");
  const result: CapabilityResult = { data: raw.data };
  if (action.risk === "read" && isRecord(raw.change) && typeof raw.change.summary === "string" &&
      typeof raw.change.fingerprint === "string" && /^[a-f0-9]{64}$/.test(raw.change.fingerprint)) {
    result.change = { fingerprint: raw.change.fingerprint, summary: raw.change.summary.trim().slice(0, 1800) };
  }
  if (typeof raw.title === "string") result.title = raw.title.slice(0,500);
  if (typeof raw.remoteId === "string") result.remoteId = raw.remoteId;
  if (raw.status) result.status = raw.status as CapabilityResult["status"];
  if (isRecord(raw.nextInput)) result.nextInput = raw.nextInput;
  Object.assign(result, resultNavigation(plugin,action,raw));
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
        let journalMigrated = false;
        const mapSlug = (slug: string) => {
          const next = migrateOfficialConnectorSlug(slug);
          if (next !== slug) journalMigrated = true;
          return next;
        };
        for (const g of this.journal.grants) g.slug = mapSlug(g.slug);
        for (const r of this.journal.receipts) r.slug = mapSlug(r.slug);
        for (const item of this.journal.disabledSkills ?? []) item.slug = mapSlug(item.slug);
        for (const item of this.journal.reauthorize ?? []) item.slug = mapSlug(item.slug);
        for (const item of this.journal.review ?? []) item.slug = mapSlug(item.slug);
        for (const item of this.journal.handoffs ?? []) {
          if (item.slug) item.slug = mapSlug(item.slug);
        }
        // Older journals only marked migrated writers. A previous read grant also
        // replaces the old broad connector policy, including after a later revoke.
        const managed = new Set(this.journal.managedWrites ?? []);
        for (const grant of this.journal.grants) managed.add(key(grant.slug,grant.agentId));
        this.journal.managedWrites = [...managed];
        for (const r of this.journal.receipts) {
          if (r.status === "running" && !r.result?.nextInput) {
            r.status = "unknown";
            r.error = "执行期间应用中断。请先在原平台核对，未自动重发。";
          }
        }
        if (journalMigrated) {
          try {
            const tmp = this.file + "." + randomUUID();
            writeFileSync(tmp, JSON.stringify(this.journal), { mode: 0o600, flush: true });
            renameSync(tmp, this.file);
          } catch { /* Non-fatal; in-memory state is already migrated. */ }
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
      const receipts = this.journal.receipts.filter(r => r.risk !== "read" || r.source === "automation" || !!r.reference)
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
    let grantAction = action;
    if (action.risk === "read" && binding.paginatedReads?.includes(action.id) &&
        action.resourceKey !== "pageToken" && !action.inputSchema.required?.includes("pageToken")) {
      const { pageToken: _cursor, ...properties } = action.inputSchema.properties;
      grantAction = {...action, inputSchema:{...action.inputSchema,properties}};
    }
    const revision = key(binding.plugin.version, binding.principal(t.endpointId), grantAction);
    return { binding, action, revision };
  }

  private verify(r: SavedReceipt, checkGrant = r.source !== "panel" && !r.ownerLookup) {
    if (r.reference?.linked) {
      check(this.options.canAccessMatter?.(r) ?? true, "关联事项已变更，请核对任务、伙伴和会话");
      checkGrant = true;
    }
    const target = this.resolve(r);
    target.binding.validateTarget?.(target.action, r.input);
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

  private checkDependencies(r:SavedReceipt, action:CapabilityAction) {
    if (r.source === "panel") return;
    if (action.risk !== "paid") {
      if (action.previewAction) {
        const dep = this.resolve({...r,actionId:action.previewAction});
        if (dep.action.expose.length) {
          try { this.verify({...r,actionId:action.previewAction,revision:dep.revision}); }
          catch { throw new Error("提交前需先为同一账号和资源授权预览操作：" + dep.action.title); }
        }
      }
      return;
    }
    for (const actionId of [action.previewAction,action.followUp]) {
      check(actionId,"缺少付费预览或续查");
      const dep = this.resolve({...r,actionId});
      if (!dep.action.expose.length && actionId === action.previewAction) continue;
      try { this.verify({...r,actionId,revision:dep.revision}); }
      catch { throw new Error("提交前需先为同一资源授权：" + dep.action.title); }
    }
  }

  // Authorization stamps intentionally rotate on reinstall. A separate, stable
  // identity pins ONLY a user-initiated readback of an already submitted order.
  private recoveryKey(t:Target) {
    const {binding,action} = this.resolve(t);
    if (!action.followUp) return;
    const follow = binding.plugin.actions.find(a => a.id === action.followUp);
    return key(t.slug,t.endpointId,binding.recoveryPrincipal?.(t.endpointId) ?? binding.principal(t.endpointId),
      action.account,action.resourceKey,action.id,follow);
  }

  private get(id: unknown) {
    const r = this.journal.receipts.find(x => x.id === id);
    check(r,"找不到对应的操作");
    return r;
  }

  publishAutomationSummary(id: string) {
    const receipt = this.get(id);
    this.verify(receipt);
    check(receipt.source === "automation" && receipt.status === "success" &&
      receipt.risk === "read" && receipt.result?.change, "只能发布已授权的读取摘要");
    receipt.showChange = true;
    this.save();
  }

  preferences(agentIds:string[]):PluginPreferences {
    const grants = this.journal.grants;
    const access = [...(this.journal.reauthorize ?? []), ...grants.map(g=>({
      slug:g.slug, agentId:g.agentId, actionId:g.actionId, accountKey:key(g.slug,g.endpointId),
    }))];
    const managed = this.options.bindings().filter(b=>b.legacyAction)
      .flatMap(({plugin:{slug}})=> agentIds.filter(id=>this.managesLegacy(slug,id)).map(agentId=>({slug,agentId})));
    return {managed,disabled:structuredClone(this.journal.disabledSkills ?? []),
      access:[...new Map(access.map(g=>[key(g.slug,g.agentId,g.actionId,g.accountKey),g])).values()]};
  }

  mergePreferences(incoming:PluginPreferences) {
    const managed = new Set(this.journal.managedWrites);
    for (const g of [...incoming.managed,...incoming.access]) managed.add(key(g.slug,g.agentId));
    this.journal.managedWrites = [...managed];
    const disabled = [...(this.journal.disabledSkills ?? []), ...incoming.disabled];
    this.journal.disabledSkills = [...new Map(disabled.map(g=>[key(g.slug,g.agentId,g.id),g])).values()];
    const access = [...(this.journal.reauthorize ?? []), ...incoming.access];
    const existing = new Set(this.journal.grants.map(g=>key(g.slug,g.agentId,g.actionId,key(g.slug,g.endpointId))));
    this.journal.reauthorize = [...new Map(access.map(g=>[key(g.slug,g.agentId,g.actionId,g.accountKey),g]))]
      .filter(([id])=>!existing.has(id)).map(([,g])=>g);
    this.save();
  }

  dismissPendingActions(slug:string,agentId:string) {
    this.journal.reauthorize = this.journal.reauthorize?.filter(g=>g.slug!==slug || g.agentId!==agentId);
    this.journal.review = this.journal.review?.filter(g=>g.slug!==slug || g.agentId!==agentId);
    this.save();
  }

  upgradeImpact(slug:string) {
    const grants = this.journal.grants.filter(g=>g.slug===slug);
    const pending = this.journal.receipts.filter(r=>r.slug===slug && r.status==="pending").length;
    if (grants.length || pending) return {grants:grants.length,partners:new Set(grants.map(g=>g.agentId)).size,pending};
  }

  pendingGrants(slug:string,agentId:string) {
    return structuredClone((this.journal.review ?? []).filter(g=>g.slug===slug && g.agentId===agentId));
  }

  pendingActions(slug:string,agentId:string) {
    const pending = [...this.journal.reauthorize ?? [], ...this.journal.review ?? []];
    return [...new Set(pending.filter(g=>g.slug===slug && g.agentId===agentId).map(g=>g.actionId))];
  }

  private activeGrant(g: SavedGrant) {
    try { return this.resolve(g).revision === g.revision; } catch { return false; }
  }

  activeGrants(agentId?:string):CapabilityGrant[] {
    check(!this.disabled,"能力记录不可用，请检查本地备份");
    return this.journal.grants.filter(g => (!agentId || g.agentId === agentId) && this.activeGrant(g))
      .map(({revision, ...g}) => g);
  }

  list(scope: CapabilityScope): CapabilitySnapshot {
    check(!this.disabled,"能力记录不可用，请检查本地备份");
    const receipts: CapabilityReceipt[] = [];
    const matter = scope.taskId && scope.agentId && scope.channelId && (this.options.canAccessMatter?.(scope) ?? true);
    const linked = new Set<string>();
    const candidates = new Map<string,string>();
    const resourceKey = (r:SavedReceipt,id:string) => JSON.stringify([r.slug,r.endpointId,r.actionId,id]);
    for (const r of this.journal.receipts) {
      if (scopeOf(scope) !== scopeOf(r) || (scope.agentId && scope.agentId !== r.agentId)) continue;
      if (r.suspended) {
        try {
          if (!r.recoveryKey || r.recoveryKey !== this.recoveryKey(r)) continue;
          receipts.push({...receiptView(r),input:{},before:undefined,result:{data:null,remoteId:r.result?.remoteId}});
        } catch { /* Wait for the original account to reconnect. */ }
        continue;
      }
      if (r.reference?.linked) {
        if (!matter || scope.channelId !== r.channelId) continue;
        linked.add(resourceKey(r,r.reference.resourceId));
      }
      try { this.verify(r); } catch { continue; }
      const view = receiptView(r);
      if (matter && scope.channelId === r.channelId && r.status === "success" && r.risk === "read" &&
          !r.reference?.linked && r.result) {
        try {
          const locator = this.locator(r,r.result,this.verify(r,true).action);
          if (locator) {
            candidates.set(r.id,resourceKey(r,locator.resourceId));
            view.canLink = true;
          }
        } catch { /* Panel reads still need an agent grant before they may be linked. */ }
      }
      receipts.push(view);
    }
    const active = (r:CapabilityReceipt) => Number(["pending","running","unknown"].includes(r.status));
    return { plugins:this.options.bindings().map(b => b.plugin),
      grants:this.activeGrants(scope.agentId),
      receipts:receipts.filter(r => !r.canLink || !linked.has(candidates.get(r.id)!))
        .sort((a,b) => active(b) - active(a) ||
        Number(!!b.reference?.linked) - Number(!!a.reference?.linked) || b.updatedAt - a.updatedAt)
        .slice(0,Math.max(100,receipts.filter(r => active(r) || r.reference?.linked).length)) };
  }

  hasMcpGrant(agentId:string,prefix:string) {
    return this.journal.grants.some(g=>g.agentId===agentId && g.endpointId.startsWith(prefix));
  }

  // Collect only the response to a write initiated by this partner and approved
  // by the owner. Never expose the review snapshot, request body or a panel action.
  remoteResult(id:string,scope:CapabilityScope,slug:string,endpointId:string) {
    const r = this.get(id);
    check(r.slug===slug && r.endpointId===endpointId && r.agentId===scope.agentId &&
      r.taskId===scope.taskId && r.channelId===scope.channelId &&
      (r.source==="agent" || r.source==="cli") && r.risk!=="read","请在原会话核对该操作");
    const {binding,action} = this.verify(r,true);
    check(binding.plugin.accounts.some(a=>a.id===action.account && a.mcpDiscovery),"仅限远程工具回执");
    return {id:r.id,status:r.status,...(r.status==="success" && r.approvedAt ? {result:structuredClone(r.result)} : {})};
  }

  skillEnabled(slug:string,id:string,agentId:string) {
    return !this.journal.disabledSkills?.some(x => x.slug === slug && x.id === id && x.agentId === agentId);
  }

  setSkillEnabled(slug:string,id:string,agentId:string,enabled:boolean) {
    this.journal.disabledSkills = (this.journal.disabledSkills ?? []).filter(x =>
      x.slug !== slug || x.id !== id || x.agentId !== agentId);
    if (!enabled) this.journal.disabledSkills.push({slug,id,agentId});
    this.save();
    return {ok:true};
  }

  // Keep the v1 journal key readable by older builds. A damaged journal must not
  // silently switch an existing owner session to the unscoped legacy catalog.
  managesLegacy(slug:string, agentId:string) {
    return this.disabled || !!this.journal.managedWrites?.includes(key(slug,agentId));
  }

  grant(g: CapabilityGrant, enabled: boolean) {
    check(typeof g.agentId === "string" && g.agentId.trim(), "请先选择伙伴");
    const { binding, action, revision } = this.resolve(g);
    if (g.resourceId) g = {...g, resourceId: canonicalId(g.resourceId, binding.plugin.resources?.find(r => r.id === action.resource))};
    check(action.expose.includes("agent") || action.expose.includes("automation"),"动作未开放给伙伴");
    check(!g.resourceId || action.resourceKey, "该动作不支持按资源授权");
    this.journal.grants = this.journal.grants.filter(x => grantKey(x) !== grantKey(g));
    this.journal.review = this.journal.review?.filter(x => grantKey(x) !== grantKey(g));
    if (enabled) {
      this.journal.grants.push({ ...g, revision });
      this.journal.reauthorize = this.journal.reauthorize?.filter(item => item.agentId !== g.agentId ||
        item.actionId !== g.actionId || item.slug !== g.slug || item.accountKey !== key(g.slug,g.endpointId));
      if (this.resolve(g).binding.legacyAction && !this.managesLegacy(g.slug,g.agentId)) {
        // A revoked or out-of-scope grant must never reactivate legacy aliases.
        (this.journal.managedWrites ??= []).push(key(g.slug,g.agentId));
      }
    }
    else {
      for (const r of this.journal.receipts) {
        if (r.agentId !== g.agentId || r.endpointId !== g.endpointId || r.slug !== g.slug || (r.source === "panel" && !r.reference?.linked)) continue;
        if (g.projectId && g.projectId !== r.projectId) continue;
        if (g.resourceId && (!action.resourceKey || r.input[action.resourceKey] !== g.resourceId)) continue;
        if (r.actionId !== g.actionId && !this.resolve(g).binding.plugin.actions.some(a => a.id === r.actionId && a.followUp === g.actionId)) continue;
        if (r.status === "pending") r.status = "rejected";
        if ((r.status === "running" || r.status === "unknown") && r.result?.nextInput && r.recoveryKey) {
          r.suspended = true;
          delete r.before;
        }
        if (r.risk === "read") { delete r.result; delete r.reference; }
      }
    }
    this.save();
    return {ok:true};
  }

  markHandoff(slug:string, endpointId:string, s:CapabilityScope, resource:unknown) {
    const handoffs = this.journal.handoffs ??= [];
    const scope = scopeOf(s);
    const fingerprint = key(resource);
    if (!handoffs.some(h => h.slug === slug && h.agentId === s.agentId &&
        h.endpointId === endpointId && h.scope === scope && h.resource === fingerprint)) {
      handoffs.push({slug,agentId:s.agentId,scope,endpointId,resource:fingerprint});
    }
    for (const r of this.journal.receipts) {
      if (r.slug === slug && r.agentId === s.agentId && r.endpointId === endpointId &&
          r.risk !== "read" && r.status === "pending" && scopeOf(r) === scope) {
        r.requiresBrowserIdentity = true;
      }
    }
    this.save();
  }

  clearPreviews(endpointId:string) {
    for (const r of this.journal.receipts) if (r.endpointId === endpointId && r.risk === "read") delete r.result;
    this.options.onChange?.();
  }

  invalidate(slug?: string, endpointId?: string, purge = false, upgrade = false) {
    const matches = (x: {slug:string;endpointId:string}) => (!slug || x.slug === slug) && (!endpointId || x.endpointId === endpointId);
    let changed = this.journal.grants.some(matches) || this.journal.receipts.some(matches);
    if (upgrade && !purge) {
      // Keep only the original scopes for explicit local review. No authorization
      // stamps are copied, and these selectors never enter a workspace backup.
      const previous = this.journal.grants.filter(matches).map(({revision,...grant})=>grant);
      const review = [...this.journal.review ?? [],...previous];
      this.journal.review = [...new Map(review.map(g=>[grantKey(g),g])).values()];
    }
    this.journal.grants = this.journal.grants.filter(g => !matches(g));
    for (const r of this.journal.receipts.filter(matches)) {
      if (r.status === "pending") r.status = "rejected";
      if (r.risk === "read") { delete r.result; delete r.reference; }
      if ((r.status === "running" || r.status === "unknown") && r.result?.nextInput && r.recoveryKey) {
        r.suspended = true;
        delete r.before;
      }
      r.revision = "";
    }
    if (purge) {
      if (this.journal.review?.some(matches)) {
        this.journal.review = this.journal.review.filter(g=>!matches(g));
        changed = true;
      }
      if (slug && !endpointId && this.journal.reauthorize?.some(x=>x.slug===slug)) {
        this.journal.reauthorize = this.journal.reauthorize.filter(x=>x.slug!==slug);
        changed = true;
      }
      if (slug && !endpointId && this.journal.disabledSkills?.some(x=>x.slug===slug)) {
        this.journal.disabledSkills = this.journal.disabledSkills.filter(x=>x.slug!==slug);
        changed = true;
      }
      const retired = new Set(this.journal.receipts.filter(matches).map(r => r.endpointId));
      this.journal.receipts = this.journal.receipts.filter(r => !matches(r));
      const handoffs = this.journal.handoffs ?? [];
      this.journal.handoffs = handoffs.filter(h => !retired.has(h.endpointId) && !matches({...h,slug:h.slug ?? ""}));
      changed ||= handoffs.length !== this.journal.handoffs.length;
    }
    if (!this.disabled && changed) this.save();
  }

  // Compare only the digest. Unchanged polls do not accumulate receipts or persist remote bodies.
  // A change is read again through invoke() under the live flow before any delivery.
  async probeChange(t: Target, input: CapabilityInput, scope: CapabilityScope, current: () => void) {
    const {binding,action,revision} = this.resolve(t);
    check(action.risk === "read" && action.expose.includes("automation"),"订阅仅支持已授权读取");
    validateRequest(binding,action,input);
    const now = Date.now();
    const probe: SavedReceipt = {...t,...scope,revision,input,source:"automation",risk:"read",status:"running",
      request:"",id:randomUUID(),createdAt:now,updatedAt:now};
    const guard = () => { current(); this.verify(probe,true); };
    guard();
    const raw = await binding.run(action,t.endpointId,structuredClone(input),probe.id,guard,undefined,scope);
    guard();
    const result = checkedResult(raw,binding.plugin,action);
    const locator = this.locator(probe,result,action);
    check(locator && result.change && (!result.status || result.status === "success"),"订阅读取未返回可核对的目标和变更摘要");
    return {resourceId:locator.resourceId, fingerprint:result.change.fingerprint};
  }

  async invoke(t: Target, input: CapabilityInput, requestId: string, scope: CapabilityScope, source: CapabilityReceipt["source"]) {
    const {binding,action,revision} = this.resolve(t);
    check(action.expose.includes(source === "cli" ? "agent" : source), "该入口未获准执行此动作");
    check(typeof requestId === "string" && requestId.length > 0 && requestId.length <= 200,"缺少请求编号");
    validateRequest(binding,action,input);
    const resource = binding.plugin.resources?.find(r => r.id === action.resource);
    if (resource?.idFormat && action.resourceKey && input[action.resourceKey] !== undefined) {
      input = {...input, [action.resourceKey]: canonicalId(input[action.resourceKey], resource)};
    }
    const request = key(t.slug,t.endpointId,source,scope.agentId,scopeOf(scope),requestId);
    const existing = this.journal.receipts.find(r => r.request === request);
    if (existing) {
      check(!existing.ownerLookup && !existing.suspended,"原请求已暂停，请由用户核对");
      this.verify(existing);
      check(existing.actionId === t.actionId && key(existing.input) === key(input),"不能用同一请求编号变更动作或参数");
      // Read bodies are in memory only. If delivery was interrupted after a
      // successful read, re-fetch it under the current grant after a restart.
      if (source === "automation" && action.risk === "read" && (existing.status === "failed" ||
          ("delivery" in t && t.delivery && existing.status === "success" && !existing.result))) {
        existing.status = "running";
        return this.execute(existing);
      }
      return callerView(existing);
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
    this.checkDependencies(r,action);
    r.recoveryKey = this.recoveryKey(r);
    if (action.risk !== "read" && action.resourceKey && binding.plugin.accounts?.some(a=>a.id===action.account && a.mcpPlan)
        && this.journal.handoffs?.some(h => (!h.slug || h.slug===r.slug) && (!h.agentId || h.agentId===r.agentId) &&
          h.scope === scopeOf(r) && h.endpointId === r.endpointId && h.resource === key(r.input[action.resourceKey!]))) {
      r.requiresBrowserIdentity = true;
    }
    if (r.status === "pending" && binding.preview) {
      r.before = await binding.preview(action,r.endpointId,r.input,r);
      this.verify(r);
      const race = this.journal.receipts.find(item => item.request === request);
      if (race) {
        check(race.actionId === r.actionId && key(race.input) === key(input),"同一请求已提交不同参数");
        this.verify(race);
        return callerView(race);
      }
    }
    if (r.risk === "read" && this.journal.receipts.length >= 200) {
      const discard = this.journal.receipts.findIndex(x => x.risk === "read" && !x.reference && x.source !== "automation" && !this.busy.has(x.id));
      if (discard >= 0) this.journal.receipts.splice(discard,1);
    }
    this.journal.receipts.push(r);
    if (r.status === "pending") { this.save(); return callerView(r); }
    return this.execute(r);
  }

  async decide(id: unknown, approve: boolean, browserSubject?:string) {
    const r = this.get(id);
    if (r.status !== "pending") { this.verify(r); return receiptView(r); }
    if (!approve || Date.now() >= (r.expiresAt ?? 0)) {
      r.status = "rejected";
      r.updatedAt = Date.now();
      this.save();
      return receiptView(r);
    }
    const { binding,action } = this.verify(r);
    this.checkDependencies(r,action);
    this.options.checkWrite?.(r,browserSubject);
    if (binding.preview) {
      const before = await binding.preview(action,r.endpointId,r.input,r);
      this.verify(r);
      if (r.status !== "pending") return receiptView(r);
      check(Date.now() < (r.expiresAt ?? 0) && key(before) === key(r.before), "目标数据已变更或审批已超时，请重新预览");
    }
    this.options.checkWrite?.(r,browserSubject);
    r.approvedAt = Date.now();
    return this.execute(r,false,browserSubject);
  }

  private async execute(r: SavedReceipt, refresh = false, browserSubject?:string) {
    const { binding,action } = this.verify(r);
    if (this.busy.has(r.id)) return receiptView(r);
    const op = refresh ? binding.plugin.actions.find(a => a.id === action.followUp && a.risk === "read" && a.account === action.account) : action;
    const input = refresh ? r.result?.nextInput : r.input;
    check(op && input,"当前任务没有可用的只读查询方式");
    validateRequest(binding,op,input);
    if (refresh && r.source !== "panel" && !r.ownerLookup) {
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
      const guard = () => {
        this.verify(r);
        if (!refresh && action.risk !== "read") {
          check(Date.now() < (r.expiresAt ?? 0),"审批已过期");
          this.checkDependencies(r,action);
          this.options.checkWrite?.(r,browserSubject);
        }
      };
      guard();
      const raw = await binding.run(op,r.endpointId,structuredClone(input),r.id,guard,r.before,r);
      this.verify(r);
      const result = checkedResult(raw,binding.plugin,op);
      if (result.status === "running" && action.risk === "read" && !action.followUp) {
        result.status = "success"; // The status query itself completed. Remote state is retained in data.
        delete result.nextInput;
      } else if (result.status === "running") {
        const follow = action.followUp
          ? binding.plugin.actions.find(a => a.id === action.followUp && a.risk === "read" && a.account === action.account)
          : undefined;
        check(follow && result.remoteId && isRecord(result.nextInput), "远程任务缺少查单编号或查询参数");
        validateRequest(binding, follow, result.nextInput);
        check(!action.resourceKey || result.nextInput[action.resourceKey] === r.input[action.resourceKey],
          "远程任务查单目标与原请求不一致");
      }
      r.result = result;
      r.status = result.status ?? "success";
      if (r.taskId && r.status === "success" && !refresh && r.risk === "read") {
        const locator = this.locator(r,result,action);
        const linked = locator && this.matchingLinks(r,locator.resourceId).find(row => row.taskId === r.taskId);
        if (linked && linked !== r) {
          linked.reference = {...locator,linked:linked.reference!.linked};
          linked.result = structuredClone(result);
          linked.updatedAt = Date.now();
        }
      }
      delete r.error;
    } catch (e) {
      if (!refresh) {
        r.status = r.risk === "read" || e instanceof CapabilityPreflightError ? "failed" : "unknown";
        if (e instanceof CapabilityPreflightError) delete r.result;
      }
      r.error = (e instanceof Error ? e.message : "执行异常").slice(0,500);
    } finally {
      r.updatedAt = Date.now();
      this.busy.delete(r.id);
      this.save();
    }
    this.verify(r);
    return receiptView(r);
  }

  async refresh(id: unknown, manual = false) {
    const r = this.get(id);
    check((r.status === "running" || r.status === "unknown") && r.result?.nextInput, "只允许续查原任务");
    if (r.suspended) {
      check(manual && r.recoveryKey && this.recoveryKey(r) === r.recoveryKey,"请以原身份手动核对原单");
      const {action,revision} = this.resolve(r);
      check(action.followUp && action.resourceKey && r.projectId === this.options.resolveProject(r.taskId) &&
        r.input[action.resourceKey] === r.result.nextInput[action.resourceKey], "原单资源或项目已变化");
      // Only this owner-selected lookup is resumed. Grants and pending writes stay revoked.
      r.revision = revision;
      r.ownerLookup = true;
      delete r.suspended;
    }
    return this.execute(r,true);
  }

  private poll() {
    if (this.disabled) return;
    const now = Date.now();
    for (const r of this.journal.receipts) {
      if (r.status === "pending" && (r.expiresAt ?? 0) <= now) {
        r.status = "rejected"; r.updatedAt = now; this.save();
      }
      if (!r.suspended && (r.status === "running" || r.status === "unknown") && r.result?.nextInput && (this.nextCheck.get(r.id) ?? 0) <= now) {
        this.nextCheck.set(r.id,now + (r.error ? 300_000 : 30_000));
        void this.refresh(r.id).catch(() => { this.nextCheck.set(r.id,now + 300_000); });
      }
    }
  }

  // A matter link retains only an exact, replayable read locator. The original
  // account, partner, grant and project are checked again on every readback.
  private locator(r: SavedReceipt, result: CapabilityResult, action: CapabilityAction) {
    const field = action.resourceKey;
    if (r.risk !== "read" || action.risk !== "read" || !action.resource || !field) return;
    const compound = Object.keys(r.input).length !== 1;
    const id = compound ? this.resolve(r).binding.referenceId?.(action,r.input) : r.input[field];
    if (typeof id !== "string" || !id.trim() || id.length > 512 ||
        ((compound || result.remoteId !== undefined) && result.remoteId !== id)) return;
    const version = isRecord(result.data) ? result.data.version : undefined;
    return {
      resourceId:id,
      ...(typeof version === "string" || typeof version === "number" ? {version:String(version).slice(0,256)} : {}),
      ...(result.change ? {fingerprint:result.change.fingerprint} : {}),
    };
  }

  private matchingLinks(r: SavedReceipt, resourceId: string) {
    return this.journal.receipts.filter(row => {
      if (!row.taskId || !row.reference?.linked || row.reference.resourceId !== resourceId ||
          row.slug !== r.slug || row.actionId !== r.actionId || row.endpointId !== r.endpointId ||
          row.agentId !== r.agentId || row.channelId !== r.channelId || row.revision !== r.revision) return false;
      try { this.verify(row,true); return true; } catch { return false; }
    });
  }

  private delivery(id: string) {
    const source = this.get(id);
    const {action} = this.verify(source,true);
    check(source.source === "automation" && !source.taskId && source.status === "success" &&
      source.result?.change, "需要已核对的订阅变更");
    const locator = this.locator(source,source.result,action);
    if (!locator) return;
    const links = this.matchingLinks(source,locator.resourceId);
    return {source,locator,links};
  }

  linkedMatter(id: string) {
    const delivery = this.delivery(id);
    if (!delivery) return;
    const {source,locator,links} = delivery;
    const linked = links.find(row => row.reference?.linked === "manual") ?? links.at(-1);
    if (!linked?.taskId) return;
    return {taskId:linked.taskId, agentId:source.agentId, channelId:source.channelId,
      manual:linked.reference?.linked === "manual", unchanged:linked.reference?.fingerprint === locator.fingerprint};
  }

  syncMatter(id: string, taskId: string, validateScope: (s:CapabilityScope) => boolean) {
    const delivery = this.delivery(id);
    if (!delivery) return;
    const {source,locator,links} = delivery;
    const current = links.find(row => row.taskId === taskId);
    const row: SavedReceipt = current ?? {
      ...source, id:randomUUID(), request:key("linked",source.request,taskId), taskId,
      projectId:this.options.resolveProject(taskId),
    };
    check(validateScope(row), "关联事项已变更，请核对任务、伙伴和会话");
    this.verify(row,true);
    row.reference = {...locator,linked:current?.reference?.linked ?? "flow"};
    row.result = structuredClone(source.result);
    row.showChange = true;
    row.updatedAt = Date.now();
    if (!current) this.journal.receipts.push(row);
    this.save();
  }

  unlink(id: unknown, scope: CapabilityScope) {
    const r = this.get(id);
    check(r.reference?.linked && r.taskId && r.taskId === scope.taskId && r.agentId === scope.agentId &&
      r.channelId === scope.channelId, "请在原事项中解除关联");
    check(r.reference.linked === "manual", "请在订阅设置中管理自动关联");
    delete r.reference;
    delete r.showChange;
    this.save();
    return {ok:true};
  }

  async reference(id:unknown, scope:CapabilityScope, partId?:string, operation?: "link" | "refresh") {
    const r = this.get(id);
    check(scopeOf(r) === scopeOf(scope) && r.agentId === scope.agentId && r.status === "success" &&
      (r.result || r.reference), "请在原任务或对话中重新选择资源");
    const { action, binding } = this.verify(r,true);
    check(action.risk === "read","仅可引用读取结果");
    const previous = r.reference;
    if (operation) {
      check(!partId && scope.taskId && r.channelId === scope.channelId && scope.agentId &&
        (operation !== "refresh" || previous?.linked), "请在原事项中选择资源");
    }
    // Verify current platform access. A cached block may have been deleted or unshared.
    const guard = () => {
      if (operation) check(this.options.canAccessMatter?.(scope) ?? true, "关联事项已变更");
      this.verify(r,true);
    };
    guard();
    const raw = await binding.run(action,r.endpointId,structuredClone(r.input),randomUUID(),guard,undefined,scope);
    guard();
    const result = checkedResult(raw,binding.plugin,action);
    check(!result.status || result.status === "success","引用资源已失效，请重新选择");
    const data = isRecord(result.data) ? result.data : {};
    // Match the selected identifier in the newly authorized response, never
    // accept text or a citation link from the renderer. A repeated ID is ambiguous.
    const blocks = partId && Array.isArray(data.blocks) ? data.blocks.filter(b => isRecord(b) && b.id === partId) : [];
    const items = partId && Array.isArray(data.items)
      ? data.items.filter(i => isRecord(i) && i.canReference === true && i.id === partId) : [];
    const part = blocks[0] ?? items[0];
    const selectedText = items.length ? part?.description : part?.text;
    check(!partId || (blocks.length + items.length === 1 && typeof selectedText === "string"),
      "选中的内容已不可用，请重新读取");
    const resourceId = result.remoteId ?? (action.resourceKey && r.input[action.resourceKey]);
    const version = part?.version ?? data.version;
    const reference = typeof resourceId === "string" ? {resourceId,
      ...(version !== undefined ? {version:String(version)} : {}),...(partId ? {partId} : {})} : undefined;
    check(!r.reference || !reference || r.reference.resourceId === reference.resourceId,"引用目标已改变");
    if (operation) {
      check(r.reference === previous, "关联已变化，请刷新后重试");
      const locator = this.locator(r,result,action);
      check(locator && (!r.result?.remoteId || locator.resourceId === r.result.remoteId),
        "该读取结果未提供可核对的唯一资源标识");
      const links = this.matchingLinks(r,locator.resourceId);
      check(!links.some(row => row.taskId !== r.taskId && row.reference?.linked === "manual"),
        "该资源已关联到当前对话的其他事项");
      const linked = links.find(row => row.taskId === r.taskId) ?? r;
      linked.reference = {...locator,linked:linked.reference?.linked ?? "manual"};
      linked.result = result;
      linked.updatedAt = Date.now();
      this.save();
    }
    // Only persist locators for explicit references, never the body or arbitrary inputs.
    else if (!r.reference?.linked && reference && action.resourceKey && Object.keys(r.input).every(k =>
      k === action.resourceKey || /^([a-zA-Z]+Id|version|cursor|pageToken)$/.test(k))) {
      r.reference = reference;
      r.result = result;
      this.save();
    }
    if (items.length) {
      const source = checkedResult({
        data:{text:selectedText}, remoteId:partId, url:part.url, title:part.title,
      },binding.plugin,action);
      return {...source,...reference,resourceId:partId};
    }
    return {...result,...reference,...(part ? {data:{text:selectedText}} : {})};
  }

  scoped(id: unknown, scope: CapabilityScope, reference = false) {
    const r = this.get(id);
    check(scopeOf(r) === scopeOf(scope) && r.agentId === scope.agentId,"请在原任务或对话中使用该结果");
    if (r.reference?.linked) check(r.channelId === scope.channelId,"请在原事项中使用该结果");
    check(r.result && r.status === "success","当前尚无可引用结果");
    const { action, binding } = this.verify(r,reference || (r.source !== "panel" && !r.ownerLookup));
    return { receipt:receiptView(r), result:r.result, action, plugin:binding.plugin };
  }

  tools(scope: CapabilityScope, draftProjectId?: string) {
    if (!scope.agentId || !this.journal.grants.some(g => g.agentId === scope.agentId)) return [];
    // A new task may preview its project catalog before there is a task ID.
    // Calls and receipt verification always resolve the saved task's actual project.
    const projectId = scope.taskId ? this.options.resolveProject(scope.taskId) : draftProjectId;
    const tools = new Map<string,{pluginSlug:string;pluginName:string;target:Target;tool:{
      name:string;description:string;inputSchema:Record<string,unknown>;riskLevel:"read"|"write"
    }}>();
    for (const g of this.journal.grants) {
      if (!scope.agentId || g.agentId !== scope.agentId || (g.projectId && g.projectId !== projectId) || !this.activeGrant(g)) continue;
      const { binding,action } = this.resolve(g);
      if (!action.expose.includes("agent")) continue;
      // Hidden previews are internal to the operation. Separately exposed
      // previews and paid follow-ups require real grants in this context.
      const dependencies = [action.previewAction, ...(action.risk === "paid" ? [action.followUp] : [])];
      const ready = dependencies.every(id => {
        if (!id) return true;
        const dep = binding.plugin.actions.find(a => a.id === id && a.account === action.account);
        if (!dep) return false;
        if (!dep.expose.length && id === action.previewAction) return true;
        return this.journal.grants.some(other => other.slug === g.slug && other.endpointId === g.endpointId &&
          other.agentId === g.agentId && other.actionId === id &&
          (!other.projectId || other.projectId === projectId) &&
          (!other.resourceId || !g.resourceId || other.resourceId === g.resourceId) && this.activeGrant(other));
      });
      // Older paid plans require the submit tool to remain discoverable so
      // clients can request its missing follow-up. invoke() still fails closed.
      if (!ready && action.risk !== "paid") continue;
      const nameHint = action.remoteTool ? action.handler.slice(4) : action.id;
      const name = "kl_" + nameHint.replace(/[^a-z0-9_]/gi,"_").slice(0,36) + "_" + key(g.slug,g.actionId,g.endpointId).slice(0,16);
      const account = binding.plugin.identities.find(i => i.endpointId === g.endpointId);
      tools.set(name,{pluginSlug:g.slug,pluginName:binding.plugin.name,target:{slug:g.slug,endpointId:g.endpointId,actionId:g.actionId},
        tool:{ name,description:[account?.title,action.title,action.description,!ready ? "需先授权预览与原单查询，当前不能提交" : "",action.risk !== "read" ? "需用户在原会话或事项批准，pending 不表示成功" : ""].filter(Boolean).join(" · "),
          inputSchema:action.inputSchema,riskLevel:action.risk === "read" ? "read" : "write" }});
    }
    return [...tools.values()];
  }
}
