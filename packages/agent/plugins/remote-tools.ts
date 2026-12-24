import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CapabilityMcp, McpAccount, McpDiscovery, McpDiscoveredTool } from "./capability-mcp.ts";
import type { CapabilityScope } from "./capability-runtime.ts";
import type { CapabilityAction, CapabilityInput, CapabilityWebApp } from "./capability-types.ts";
import { remoteWebUrl, sessionResource } from "./capability-web.ts";
import { isRecord, requireCapability as check } from "./capability-manifest.ts";

const hash = (...v:unknown[]) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const scopeKey = (endpoint:string,s:CapabilityScope) => hash(endpoint,s.agentId,s.taskId,s.channelId);
function describe(account:McpAccount, tool:McpDiscoveredTool):CapabilityAction {
  const hints = tool.annotations;
  const read = hints?.readOnlyHint === true && hints.destructiveHint !== true;
  return {
    id:"remote." + hash(account.accountId,tool.name).slice(0,32),
    account:account.accountId, handler:"mcp." + tool.name, title:tool.name,
    description:tool.description, expose:["agent"], remoteTool:true,
    risk:read ? "read" : "write",
    inputSchema:tool.inputSchema as CapabilityAction["inputSchema"],
  };
}

type Live = {endpoint:string; slug:string; account:McpAccount; discovery:McpDiscovery; revision:string; target?:string; recent?:{tool:string; identifiers:Record<string,string>}[]};
type Directory = {slug:string; actions:CapabilityAction[]; expires:number};

function targetValue(keys:string[], sources:unknown[], urlId?:string) {
  const ids = new Set(urlId ? [urlId] : []);
  for (const src of sources) {
    if (!isRecord(src)) continue;
    for (const k of keys) {
      if (!Object.hasOwn(src,k)) continue;
      const id = src[k];
      if (typeof id !== "string" || !id.trim() || id.length > 512) return null;
      ids.add(id);
    }
  }
  return ids.size > 1 ? null : ids.values().next().value;
}

const CATALOG_TTL_MS = 300_000;
const CATALOG_FAILURE_BACKOFF_MS = 30_000;

// Discovery is separate from execution. Never grant a new method automatically,
// use an admin discovery session to run a task, or reuse another task's target.
export class RemoteTools {
  private client:CapabilityMcp;
  private directories = new Map<string,Directory>();
  private sessions = new Map<string,Live>();
  // Discovery can fail for one run even when the account catalog is healthy.
  private unavailable = new Map<string,string>();
  available(endpoint:string, scope:CapabilityScope) {
    return !this.unavailable.has(scopeKey(endpoint,scope));
  }
  private scanning = new Map<string,Promise<void>>();
  private failedUntil = new Map<string,{until:number;message:string}>();
  constructor(client:CapabilityMcp) { this.client = client; }

  private startInspect(m:McpAccount, endpoint:string): Promise<void> {
    const scan = this.client.discover(m,"catalog").then(snapshot => {
      this.failedUntil.delete(endpoint);
      if (this.scanning.get(endpoint) === scan) this.update(m,endpoint,snapshot);
    }, error => {
      const message = error instanceof Error ? error.message : "暂时无法读取 MCP 工具，请稍后刷新";
      this.failedUntil.set(endpoint, { until: Date.now() + CATALOG_FAILURE_BACKOFF_MS, message });
      throw error;
    }).finally(() => { if (this.scanning.get(endpoint) === scan) this.scanning.delete(endpoint); });
    this.scanning.set(endpoint,scan);
    return scan;
  }

  async inspect(m:McpAccount, endpoint:string, options?: { force?: boolean }) {
    const force = options?.force === true;
    const now = Date.now();
    const catalog = this.directories.get(endpoint);
    if (!force && catalog) {
      if (catalog.expires > now) return;
      // Stale-while-revalidate: return cached catalog immediately and refresh in background.
      if (!this.scanning.has(endpoint)) {
        void this.startInspect(m, endpoint).catch(() => {});
      }
      return;
    }
    if (!force) {
      const failed = this.failedUntil.get(endpoint);
      if (failed && failed.until > now) throw new Error(failed.message);
    }
    const ongoing = this.scanning.get(endpoint);
    if (ongoing) return ongoing;
    return this.startInspect(m, endpoint);
  }
  private update(m:McpAccount,endpoint:string,snapshot:McpDiscovery) {
    this.failedUntil.delete(endpoint);
    this.directories.set(endpoint,{slug:m.pluginSlug,actions:snapshot.tools.map(t => describe(m,t)),expires:Date.now()+CATALOG_TTL_MS});
  }
  actions(endpoint:string) { return this.directories.get(endpoint)?.actions ?? []; }
  // A manual connection test supersedes any cached or in-flight catalog.
  verified(m:McpAccount,endpoint:string,discovery:McpDiscovery) {
    this.scanning.delete(endpoint);
    this.failedUntil.delete(endpoint);
    this.update(m,endpoint,discovery);
  }
  forgetCatalog(endpoint:string) {
    this.scanning.delete(endpoint);
    this.failedUntil.delete(endpoint);
    this.directories.delete(endpoint);
    for (const [key,s] of this.sessions) if (s.endpoint === endpoint) this.sessions.delete(key);
  }
  noteInspectFailure(endpoint:string, message:string) {
    this.failedUntil.set(endpoint, { until: Date.now() + CATALOG_FAILURE_BACKOFF_MS, message });
  }
  clear(slug:string) {
    for (const [key,s] of this.sessions) if (s.slug === slug) this.sessions.delete(key);
    for (const [id,s] of this.directories) if (s.slug === slug) this.directories.delete(id);
    for (const [id,owner] of this.unavailable) if (owner===slug) this.unavailable.delete(id);
    this.scanning.clear();
    this.failedUntil.clear();
  }
  async prepare(m:McpAccount,endpoint:string,scope:CapabilityScope) {
    check(scope.agentId && (scope.taskId || scope.channelId),"远程工具需要本地任务或会话");
    const key = scopeKey(endpoint,scope);
    const discovery = await this.client.discover(m,key).catch(error=>{
      this.sessions.delete(key);
      this.unavailable.set(key,m.pluginSlug);
      if (this.unavailable.size > 1024) this.unavailable.delete(this.unavailable.keys().next().value!);
      throw error;
    });
    this.unavailable.delete(key);
    this.update(m,endpoint,discovery);
    const previous = this.sessions.get(key);
    const sameSession = previous?.discovery.tools.some(tool=>discovery.tools.includes(tool));
    this.sessions.delete(key);
    this.sessions.set(key,{slug:m.pluginSlug,endpoint,account:m,discovery,
      recent:sameSession ? previous?.recent : [],
      target:sameSession ? previous?.target : undefined,
      revision:sameSession ? previous!.revision : randomUUID()});
    if (this.sessions.size > 128) this.sessions.delete(this.sessions.keys().next().value!);
  }
  instructions(endpoint:string,scope:CapabilityScope) {
    return this.sessions.get(scopeKey(endpoint,scope))?.discovery.instructions?.slice(0,16000);
  }
  private resolve(endpoint:string,scope:CapabilityScope,action:CapabilityAction) {
    const key = scopeKey(endpoint,scope);
    const live = this.sessions.get(key);
    const tool = live?.discovery.tools.find(t => "mcp."+t.name === action.handler);
    check(live && tool && this.client.isDiscoveryActive(live.account,key,tool)
      && isDeepStrictEqual(action,describe(live.account,tool)),"MCP 会话或工具已变化，请在原任务重新确认");
    return {key,live,tool};
  }
  preview(endpoint:string,scope:CapabilityScope,action:CapabilityAction,input:CapabilityInput = {},app?:CapabilityWebApp) {
    const {live,tool} = this.resolve(endpoint,scope,action);
    const explicit = app?.sessionTarget && targetValue(app.sessionTarget.keys,[input]);
    const target = explicit === undefined ? live.target : live.target && live.target !== explicit ? undefined : explicit;
    return {tool:tool.name,revision:live.revision,recent:live.recent ?? [],...(target ? {target} : {})};
  }
  invoke(endpoint:string,scope:CapabilityScope,action:CapabilityAction,input:CapabilityInput,
    beforeDispatch:(()=>void)|undefined,approved:unknown,app?:CapabilityWebApp) {
    const {key,live,tool} = this.resolve(endpoint,scope,action);
    const selector = app?.sessionTarget?.selectors.includes(tool.name);
    let dispatchRevision:string;
    return this.client.invokeDiscovered(live.account,key,tool.name,input,() => {
      beforeDispatch?.();
      const current = this.resolve(endpoint,scope,action).live;
      check(current === live && (action.risk === "read" ||
        (isRecord(approved) && approved.revision === live.revision && approved.tool === tool.name)),
        "工具上下文已变更，请重新核对目标后审批");
      // Even a read can select another remote resource in a stateful MCP session.
      dispatchRevision = live.revision = randomUUID();
      if (selector) delete live.target;
    },tool).then(result=>{
      // A failed or superseded selection must not leave an older implicit target active.
      if (selector && app?.sessionTarget && live.revision === dispatchRevision) {
        const data = isRecord(result.data) ? result.data : {};
        const url = remoteWebUrl(app,data);
        live.target = targetValue(app.sessionTarget.keys,[input,data,data.result,data.data],
          url && sessionResource(app,url)) ?? undefined;
      }
      // Display only recent locator parameters to the local reviewer. A skill's
      // references and arbitrary tool responses never become approval metadata.
      const identifiers = Object.fromEntries(Object.entries(input)
        .filter(([k,v])=>/(?:Id|_id|^id$|^key$)$/.test(k) && !/secret|token|auth|api.?key|password/i.test(k)
          && typeof v==="string" && v.length<=128).slice(0,6)) as Record<string,string>;
      if (Object.keys(identifiers).length) {
        live.recent = [...(live.recent ?? []),{tool:tool.name,identifiers}].slice(-3);
      }
      return result;
    });
  }
}
