import { createHash, randomUUID } from "node:crypto";
import type { AgentStore } from "../store.ts";
import type { SignalPluginBinding } from "../protocol.ts";
import { handleCapabilityFlow } from "./capability-flows.ts";
import type { ConnectorManager } from "../connectors/connector-manager.ts";
import type { ControlledBrowserManager } from "../browser/browser-manager.ts";
import type { KeylinePluginRegistry } from "./plugin-registry.ts";
import type { KeylinePluginManifest } from "./types.ts";
import type { CapabilityAccount, CapabilityDeclarations, CapabilityIdentity, CapabilityInput, CapabilityReceipt } from "./capability-types.ts";
import { feishuBinding } from "./capability-feishu.ts";
import { CapabilityRuntime, type CapabilityScope, type CapabilityBinding } from "./capability-runtime.ts";
import { CapabilityMcp, type McpAccount } from "./capability-mcp.ts";
import { requireCapability as check, isRecord } from "./capability-manifest.ts";

interface Dependencies {
  store: AgentStore;
  registry: KeylinePluginRegistry;
  connectors: ConnectorManager;
  browser: ControlledBrowserManager;
  mcp: CapabilityMcp;
  onChange?: () => void;
}

const text = (s:unknown) => typeof s === "string" && s.trim() ? s.trim() : undefined;
function id(v:unknown) { const s = text(v); check(s && s.length <= 240, "请指定有效标识"); return s; }
function scope(args: CapabilityInput):CapabilityScope {
  return { taskId:text(args.taskId), channelId:text(args.channelId), agentId:text(args.agentId) };
}
function mcpAccount(pluginSlug:string,a:CapabilityAccount):McpAccount {
  check(a.mcpUrl,"非 MCP 账号");
  return {pluginSlug,accountId:a.id,mcpUrl:a.mcpUrl,mcpPlan:a.mcpPlan};
}
function mcpKey(a:McpAccount) { return createHash("sha256").update(JSON.stringify(a)).digest("hex"); }

export class CapabilityHost {
  readonly runtime: CapabilityRuntime;
  private deps: Dependencies;
  private readonly identities = new Map<string,CapabilityIdentity>();
  private readonly views = new Map<string,{endpointId:string;url:string;scope:string;project?:unknown}>();
  private cache?: CapabilityBinding[];

  constructor(deps: Dependencies) {
    this.deps = deps;
    this.runtime = new CapabilityRuntime({
      dataDir:deps.store.dataDir, bindings:() => this.bindings(),
      resolveProject:taskId => {
        if (!taskId) return undefined;
        const task = deps.store.background.findTask(taskId);
        return task?.projectId ?? (task?.rootTaskId ? deps.store.background.findTask(task.rootTaskId)?.projectId : undefined);
      },
      checkWrite:r => this.checkWrite(r), onChange:deps.onChange,
    });
    void this.rescan().catch(() => {});
  }

  private async rescan() {
    const accounts = this.deps.registry.capabilityManifests().flatMap(({manifest}) =>
      manifest.contributes.accounts!.filter(a => a.mcpUrl).map(a => ({slug:manifest.slug,a})));
    await Promise.all(accounts.map(async ({slug,a}) => {
      const m = mcpAccount(slug,a);
      const k = mcpKey(m);
      const state = await this.deps.mcp.status(m).catch(() => ({
        connected:false, pending:false, error:"无法读取账号，请重新授权",identity:undefined,
      }));
      this.identities.set(k,{
        account:a.id, title:a.title, endpointId:"mcp:" + k.slice(0,24) + ":" + (state.identity || "offline"),
        connected:state.connected && Boolean(state.identity),pending:state.pending,error:state.error,
      });
    }));
    this.cache = undefined;
  }

  private bindings():CapabilityBinding[] {
    // A snapshot lasts only for one synchronous permission check / list render.
    if (this.cache) return this.cache;
    const {registry,connectors,mcp} = this.deps;
    const out = [feishuBinding(connectors)];
    for (const {manifest,generation,platforms} of registry.capabilityManifests()) {
      const {slug,name,version} = manifest;
      if (slug === "builtin-feishu") continue;
      const {accounts,actions,webApps,eventSources,resources} = manifest.contributes as CapabilityDeclarations;
      const principals = new Map<string,string>();
      const identities:CapabilityIdentity[] = [];
      for (const a of accounts) {
        if (a.mcpUrl) {
          const m = mcpAccount(slug,a);
          const identity = this.identities.get(mcpKey(m));
          if (identity) {
            identities.push(identity);
            principals.set(identity.endpointId,identity.endpointId);
          }
        } else {
          const platform = platforms.get(a.connectorId!);
          if (!platform) continue;
          for (const e of connectors.store.listEndpoints(platform)) {
            identities.push({account:a.id,endpointId:e.id,title:e.label,connected:e.enabled});
            principals.set(e.id,JSON.stringify([platform,e.id,e.createdAt,e.externalAppId,e.externalActorId,e.config]));
          }
        }
      }
      out.push({
        plugin:{slug,name,version,accounts,actions,resources,eventSources,webApps,identities},
        principal:ep => JSON.stringify([generation,manifest.author,principals.get(ep)]),
        async preview(action,endpointId,input) {
          if (action.risk !== "paid") return;
          const a = accounts.find(a => a.id === action.account);
          const projectKey = a?.mcpPlan?.projectKey;
          if (!a || !projectKey) return;
          const read = actions.find(r => r.account === a.id && r.resource === action.resource &&
            r.resourceKey === projectKey && r.risk === "read" && r.id === action.previewAction);
          check(read,"付费动作需要声明项目回读方式");
          const account = mcpAccount(slug,a);
          const state = await mcp.status(account);
          check(state.connected && state.identity && endpointId.endsWith(":" + state.identity),"授权身份已变化");
          const {data,title} = await mcp.invoke(account,{handler:read.handler,risk:"read",
            input:{[projectKey]:input[projectKey]},requestId:randomUUID()});
          check(isRecord(data),"未能核对项目");
          const project = isRecord(data.project) ? data.project : data;
          const revision = project.revision ?? project.version ?? project.updated_at ?? project.updatedAt;
          const content = project.nodes ?? data.nodes;
          return { projectId:input[projectKey],title,revision,
            ...(content ? {snapshot:createHash("sha256").update(JSON.stringify([content,project.edges])).digest("hex").slice(0,16)} : {}) };
        },
        recovery:(action,input,requestId) => {
          const plan = accounts.find(a => a.id === action.account)?.mcpPlan;
          return action.risk === "paid" && plan ? {
            [plan.requestKey]:requestId,[plan.projectKey]:input[plan.projectKey],
          } : undefined;
        },
        run:async (action,endpointId,input,requestId) => {
          const a = accounts.find(a => a.id === action.account)!;
          const {handler,risk} = action;
          if (a.mcpUrl) {
            const account = mcpAccount(slug,a);
            const state = await mcp.status(account);
            check(state.connected && state.identity && endpointId.endsWith(":" + state.identity),"授权身份已变化");
            return mcp.invoke(account,{handler,risk,input,requestId});
          }
          const platform = platforms.get(a.connectorId!);
          check(platform,"缺少连接器");
          return connectors.invokeCapability(endpointId,platform,{actionId:action.id,handler,input,requestId});
        },
      });
    }
    this.cache = out;
    queueMicrotask(() => { this.cache = undefined; });
    return out;
  }

  private checkWrite(r:CapabilityReceipt) {
    const tabs = this.deps.browser.getStatus().tabs;
    const app = this.bindings().find(x => x.plugin.slug === r.slug)?.plugin;
    const action = app?.actions.find(a => a.id === r.actionId);
    const project = action?.resourceKey ? r.input[action.resourceKey] : undefined;
    let hasCanvas = false;
    let matchingCanvas = false;
    for (const [tabId,view] of this.views) {
      if (r.endpointId !== view.endpointId) continue;
      const tab = tabs.find(t => t.tabId === tabId);
      if (!tab) { this.views.delete(tabId); continue; }
      hasCanvas = true;
      if (view.project && project && view.project !== project) continue;
      matchingCanvas = true;
      check(tab.controlState === "agent" && tab.owner.kind === "agent" && tab.owner.agentId === r.agentId &&
        (tab.owner.taskId || tab.owner.channelId) === view.scope, "请先将网页控制权交还给原任务");
      check(tab.url === view.url && view.scope === (r.taskId || r.channelId),"网页已切换项目或任务，请关闭原页并重新核对");
    }
    check(!hasCanvas || matchingCanvas,"网页与目标项目不一致");
  }

  private safeScope(s:CapabilityScope) {
    if (!s.channelId) return true;
    return !this.deps.connectors.store.listChannelLinksByChannelIds([s.channelId]).some(link => link.trustScope !== "owner");
  }

  listTools(s:CapabilityScope) {
    return this.safeScope(s) ? this.runtime.tools(s) : [];
  }
  callTool(slug:string,name:string,args:CapabilityInput,context:CapabilityInput) {
    const s = scope(context);
    const hit = this.listTools(s).find(t => t.pluginSlug === slug && t.tool.name === name);
    if (!hit) return undefined;
    const requestId = hit.tool.riskLevel === "read" ? randomUUID() :
      createHash("sha256").update(JSON.stringify([context.runId,name,args])).digest("hex");
    return this.runtime.invoke(hit.target,args,requestId,s,"agent");
  }

  private authorizeFlow(target:SignalPluginBinding,platform:string) {
    const { endpointId,agentId,channelId,slug,actionId } = target;
    const ep = this.deps.connectors.store.getEndpoint(endpointId);
    check(ep?.enabled && ep.platform === platform,"自动化来源的账号或平台不匹配");
    const channel = this.deps.store.workspace.getChannel(channelId);
    check(!channel.archived && channel.kind === "direct" && channel.primaryAgentId === agentId &&
      !this.deps.connectors.store.listChannelLinksByChannelIds([channelId]).length,"请选择伙伴的本地私聊");
    const plugin = this.bindings().find(b => b.plugin.slug === slug)?.plugin;
    const action = plugin?.actions.find(a => a.id === actionId && a.expose.includes("automation"));
    check(action && plugin?.identities.some(i => i.account === action.account && i.connected && i.endpointId === endpointId) &&
      plugin.eventSources.some(event => event.resource === action.resource),"缺少匹配的业务事件声明");
    check(this.runtime.list({agentId,channelId}).grants.some(g => g.slug === slug && g.agentId === agentId &&
      g.actionId === actionId && g.endpointId === endpointId && !g.projectId),"请先在该伙伴的本地对话中授权动作");
  }

  async automate(target:SignalPluginBinding,input:CapabilityInput,requestId:string,endpointId:string,platform:string) {
    check(endpointId === target.endpointId,"自动化不可跨账号执行");
    this.authorizeFlow(target,platform);
    return this.runtime.invoke(target,input,requestId,{agentId:target.agentId,channelId:target.channelId},"automation");
  }

  async handle(method:string, args:CapabilityInput) {
    const s = scope(args);
    switch (method) {
      case "plugin_capability_flow_status":
      case "plugin_capability_flow_upsert":
        return handleCapabilityFlow(this.deps.store.signalFlows,method,args,(target,platform) => this.authorizeFlow(target,platform));
      case "plugin_capability_list":
        await this.rescan();
        return this.runtime.list(s);
      case "plugin_capability_grant": {
        const agentId = id(args.agentId);
        this.deps.store.workspace.getAgent(agentId);
        return this.runtime.grant({
          slug:id(args.slug),endpointId:id(args.endpointId),actionId:id(args.actionId),agentId,
          projectId:text(args.projectId),resourceId:text(args.resourceId),
        },args.enabled === true);
      }
      case "plugin_capability_invoke":
        check(isRecord(args.input),"动作参数无效");
        return this.runtime.invoke({slug:id(args.slug),endpointId:id(args.endpointId),actionId:id(args.actionId)},
          args.input,id(args.requestId),s,"panel");
      case "plugin_capability_decide":return this.runtime.decide(args.id,args.approve === true);
      case "plugin_capability_refresh":return this.runtime.refresh(args.id);
      case "plugin_capability_reference": {
        check(this.safeScope(s),"不允许将账号内容转交到外部对话");
        const result = await this.runtime.reference(args.id,s);
        const data = result.data;
        const value = isRecord(data) && typeof data.text === "string" ? data.text :
          typeof data === "string" ? data : JSON.stringify(data);
        return {title:result.title,url:result.url,text:value.slice(0,16000)};
      }
      case "plugin_capability_open": {
        const {receipt,result,plugin,action} = this.runtime.scoped(args.id,s);
        check(result.url && (s.taskId || s.channelId),"当前资源没有可用的链接或对话");
        const url = result.url;
        const app = plugin.webApps.find(a => a.account === action.account && a.origins.includes(new URL(url).origin));
        if (!app || !this.safeScope(s)) return this.deps.browser.openPreview(url,s);
        const opened = await this.deps.browser.open({url,activate:true,reveal:true,newTab:true,context:{actor:"agent",...s}});
        this.views.set(opened.tabId,{endpointId:receipt.endpointId,url,scope:s.taskId || s.channelId!,
          project:action.resourceKey ? receipt.input[action.resourceKey] : undefined});
        this.deps.browser.beginManualTakeover(opened.tabId);
        return opened;
      }
      case "plugin_capability_auth": {
        const slug = id(args.slug);
        const a = this.bindings().find(b => b.plugin.slug === slug)?.plugin.accounts.find(account => account.id === args.account);
        check(a?.mcpUrl,"仅能授权已安装插件声明的 MCP 服务");
        const account = mcpAccount(slug,a);
        if (args.disconnect !== true) return this.deps.mcp.authorize(account);
        const prior = this.identities.get(mcpKey(account));
        if (prior) this.runtime.invalidate(slug,prior.endpointId);
        this.identities.delete(mcpKey(account));
        await this.deps.mcp.disconnect(account);
        return {};
      }
      case "plugin_capability_subscription": {
        const plugin = this.bindings().find(b => b.plugin.slug === args.slug)?.plugin;
        const event = plugin?.eventSources.find(e => e.id === args.sourceId && e.delivery.includes("webhook"));
        const resource = plugin?.resources.find(r => r.id === event?.resource);
        check(resource && plugin?.identities.some(i => i.account === resource.account && i.endpointId === args.endpointId),"事件源与账号不匹配");
        return this.deps.connectors.capabilitySubscription(args);
      }
      default:throw new Error("未知能力请求");
    }
  }

  async retire(manifest:KeylinePluginManifest,uninstall:boolean) {
    this.cache = undefined;
    this.runtime.invalidate(manifest.slug);
    for (const a of manifest.contributes.accounts ?? []) {
      if (!a.mcpUrl) continue;
      const account = mcpAccount(manifest.slug,a);
      this.identities.delete(mcpKey(account));
      if (uninstall) await this.deps.mcp.disconnect(account);
      else this.deps.mcp.suspend(account);
    }
  }

  async invokeCli(args:CapabilityInput) {
    const s = scope(args);
    const agent = this.deps.store.workspace.getAgent(id(s.agentId));
    const channel = this.deps.store.workspace.getChannel(id(s.channelId));
    check(channel.primaryAgentId === agent.id && this.safeScope(s),"请使用已绑定的本机伙伴会话");
    const tool = this.listTools(s).find(t => t.target.slug === args.slug && t.target.actionId === args.actionId &&
      t.target.endpointId === args.endpointId);
    check(tool && isRecord(args.input) && (agent.executionSafetyMode !== "readonly" || tool.tool.riskLevel === "read"),"CLI 请求未授权");
    return this.runtime.invoke(tool.target,args.input,id(args.requestId),s,"agent");
  }

  invalidateEndpoint(endpointId:string) {
    this.runtime.invalidate(undefined,endpointId);
    this.runtime.invalidate(undefined,"user:" + endpointId);
  }
  close() { this.runtime.close(); this.deps.mcp.close(); }
}
