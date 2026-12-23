import type { AgentSkill } from "../skills.ts";
import type {
  BuiltinConnectorPlatform,
  ConnectorCardActionEvent,
  ConnectorCardActionResult,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorSecretPayload,
  ConnectorSourceKind,
  OutboundMessage,
  OutboundTarget,
  PlatformEndpointConfig,
  PlatformEndpointUpsertInput,
  PluginConnectorQrSpec,
} from "../connectors/types.ts";
import type { ConnectorManager } from "../connectors/connector-manager.ts";
import type { AgentStore, SyncTombstoneEntityType } from "../store.ts";
import type { McpRunGrant, McpToolsetId } from "../mcp/types.ts";
import type {
  McpServerInput,
  McpServerRecord,
  SignalFlowRule,
  SignalFlowRuleInput,
  StagedActionRecord,
  StagedActionTemplate,
} from "../protocol.ts";
import type { MicroToolHostMethodSpec } from "../micro-tool-host-api.ts";
import type { PluginProcessHost } from "./plugin-process.ts";
import type {
  KeylinePluginManifest,
  PluginLegacyToolNormalizeRule,
  PluginLegacyToolsContribution,
} from "./types.ts";

/**
 * Reserved official legacy platform IDs mapped to their canonical `keyline-<id>`
 * plugin slugs. No third-party plugin may claim a reserved platform ID, and no
 * plugin ever executes in-process inside the Agent main process.
 */
export const OFFICIAL_RESERVED_PLATFORMS: Readonly<Record<string, BuiltinConnectorPlatform>> = Object.freeze({
  "keyline-feishu": "feishu",
  "keyline-github": "github",
  "keyline-wechat": "wechat",
  "keyline-wecom": "wecom",
  "keyline-dingtalk": "dingtalk",
  "keyline-webhook": "webhook",
});

/**
 * Reserved official capability slugs preserved solely for continuity with
 * persisted capability grants (`builtin-feishu`) and Cloud webhook routes
 * (`builtin-webhook`).
 */
export const OFFICIAL_RESERVED_CAPABILITY_SLUGS: Readonly<Record<string, string>> = Object.freeze({
  "keyline-feishu": "builtin-feishu",
  "keyline-webhook": "builtin-webhook",
});

export interface RegisteredPluginExtension {
  slug: string;
  manifest: KeylinePluginManifest;
  packageDir: string;
  host?: PluginProcessHost;
  platforms: ConnectorPlatform[];
  primaryPlatform?: ConnectorPlatform;
  connectorMetas: ConnectorPlatformMeta[];
  connectorUi?: Record<string, unknown>;
  iconDataUrl?: string;
  legacySkills?: readonly AgentSkill[];
  capabilitySlug: string;
}

const extensions = new Map<string, RegisteredPluginExtension>();
const observers = new Set<() => void>();
const repositoryGuards = new Map<string, () => void>();

export const moduleExtensionRegistry = extensions;

export function registerRepositoryGuard(guardId: string, fn: () => void): () => void {
  repositoryGuards.set(guardId, fn);
  return () => {
    repositoryGuards.delete(guardId);
  };
}

export function invokeRepositoryGuard(guardId: string): void {
  const fn = repositoryGuards.get(guardId);
  if (fn) fn();
}

export function listPluginExtensions(): RegisteredPluginExtension[] {
  return [...extensions.values()];
}

export function getPluginExtensionBySlug(slug: string): RegisteredPluginExtension | undefined {
  return extensions.get(slug);
}

export function getPluginExtensionByPlatform(platform: string): RegisteredPluginExtension | undefined {
  for (const ext of extensions.values()) {
    if (ext.platforms.includes(platform as ConnectorPlatform)) return ext;
  }
  return undefined;
}

export function getPluginExtensionByCapabilitySlug(capSlug: string): RegisteredPluginExtension | undefined {
  for (const ext of extensions.values()) {
    if (ext.capabilitySlug === capSlug || ext.slug === capSlug) return ext;
  }
  return undefined;
}

export function observePluginExtensions(fn: () => void): () => void {
  observers.add(fn);
  fn();
  return () => { observers.delete(fn); };
}

export function replacePluginExtension(slug: string, next?: RegisteredPluginExtension): void {
  const existed = extensions.has(slug);
  if (next) {
    extensions.set(slug, next);
  } else {
    extensions.delete(slug);
  }
  if (next || existed) {
    for (const fn of [...observers]) {
      fn();
    }
  }
}

export function clearAllPluginExtensions(): void {
  if (extensions.size === 0) return;
  extensions.clear();
  for (const fn of [...observers]) {
    fn();
  }
}

export function listConnectorProviderUis(): Array<{
  platform: ConnectorPlatform;
  iconDataUrl?: string;
  ui: Record<string, unknown>;
}> {
  const out: Array<{ platform: ConnectorPlatform; iconDataUrl?: string; ui: Record<string, unknown> }> = [];
  for (const ext of extensions.values()) {
    if (!ext.connectorUi || !ext.primaryPlatform) continue;
    out.push({
      platform: ext.primaryPlatform,
      ...(ext.iconDataUrl ? { iconDataUrl: ext.iconDataUrl } : {}),
      ui: ext.connectorUi,
    });
  }
  return out;
}

export function listRegisteredPlatformCatalog(): ConnectorPlatformMeta[] {
  const out: ConnectorPlatformMeta[] = [];
  for (const ext of extensions.values()) {
    for (const meta of ext.connectorMetas ?? []) {
      out.push(meta);
    }
  }
  return out;
}

export function getConnectorContributionForPlatform(platform: string) {
  const ext = getPluginExtensionByPlatform(platform);
  if (!ext) return undefined;
  const connectors = ext.manifest.contributes.connectors ?? [];
  const idx = ext.platforms.indexOf(platform as ConnectorPlatform);
  return {
    ext,
    connector: idx >= 0 ? connectors[idx] : connectors[0],
    meta: idx >= 0 ? ext.connectorMetas[idx] : ext.connectorMetas[0],
  };
}

export function getDeclaredQrSpec(platform: string): PluginConnectorQrSpec | undefined {
  return getConnectorContributionForPlatform(platform)?.connector?.qr;
}

export function renderDeclaredQrCardFields(
  platform: string,
  options: Record<string, unknown>,
  agentName: string,
): { title: string; description: string; [key: string]: unknown } | undefined {
  const spec = getDeclaredQrSpec(platform);
  if (!spec?.cardTemplates) return undefined;
  // Pick variant matching first declared option value (e.g. feishuRegion: "feishu" | "lark"), else "default"
  let template: { title: string; description: string; [key: string]: unknown } | undefined;
  if (spec.options) {
    for (const key of Object.keys(spec.options)) {
      const val = typeof options[key] === "string" ? String(options[key]) : spec.options[key]?.default;
      if (val && spec.cardTemplates[val]) {
        template = spec.cardTemplates[val];
        break;
      }
    }
  }
  template ??= spec.cardTemplates.default;
  if (!template) return undefined;
  const interpolate = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(/\{\{agentName\}\}/g, agentName);
    }
    return value;
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(template)) {
    out[k] = interpolate(v);
  }
  return out as { title: string; description: string; [key: string]: unknown };
}

export function isDeclaredLegacyThreadReference(context?: Record<string, unknown>, id?: string): boolean {
  for (const ext of extensions.values()) {
    for (const c of ext.manifest.contributes.connectors ?? []) {
      if (context && typeof context === "object" && c.threadReferenceKeys?.length) {
        for (const key of c.threadReferenceKeys) {
          const val = context[key];
          if (typeof val === "string" && val.trim()) {
            return true;
          }
        }
      }
      if (id && c.threadIdPrefixes?.length) {
        for (const prefix of c.threadIdPrefixes) {
          if (id.startsWith(prefix)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function getDeclaredLegacySkills(): AgentSkill[] {
  return listPluginExtensions().flatMap((ext) => ext.legacySkills ?? []);
}

export function getDeclaredReadOnlyTools(): string[] {
  return listPluginExtensions().flatMap((ext) => ext.manifest.contributes.legacyTools?.readOnlyTools ?? []);
}

export function getDeclaredHiddenInReadOnly(): string[] {
  return listPluginExtensions().flatMap((ext) => ext.manifest.contributes.legacyTools?.hiddenInReadOnly ?? []);
}

export function getDeclaredActionLabels(): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const ext of extensions.values()) {
    Object.assign(labels, ext.manifest.contributes.legacyTools?.actionLabels);
    for (const sa of ext.manifest.contributes.automation?.stagedActions ?? []) {
      labels[sa.type] = sa.label;
    }
  }
  return labels;
}

const regexCache = new Map<string, RegExp>();
function cachedRegex(pattern: string): RegExp | undefined {
  let re = regexCache.get(pattern);
  if (!re) {
    try {
      re = new RegExp(pattern, "i");
      regexCache.set(pattern, re);
    } catch {
      return undefined;
    }
  }
  return re;
}

export interface DeclaredLegacyToolset {
  id: McpToolsetId;
  summary: string;
  skillHint?: string;
  matches: (prompt: string, projectUrls: string) => boolean;
}

export function getDeclaredLegacyToolsets(): Record<string, DeclaredLegacyToolset> {
  const out: Record<string, DeclaredLegacyToolset> = Object.create(null);
  for (const ext of extensions.values()) {
    const ts = ext.manifest.contributes.legacyTools?.toolset;
    if (!ts) continue;
    const re = cachedRegex(ts.matchPattern);
    out[ts.id] = {
      id: ts.id as McpToolsetId,
      summary: ts.summary,
      ...(ts.skillHint ? { skillHint: ts.skillHint } : {}),
      matches: (prompt: string, projectUrls: string) => {
        if (!re) return false;
        if (re.test(prompt)) return true;
        return Boolean(ts.matchProjectUrls && projectUrls && re.test(projectUrls));
      },
    };
  }
  return out;
}

export function getDeclaredLegacyAliases(): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const ext of extensions.values()) {
    if (ext.manifest.contributes.legacyTools?.aliases) {
      Object.assign(out, ext.manifest.contributes.legacyTools.aliases);
    }
  }
  return out;
}

function applyNormalizeRule(
  rule: PluginLegacyToolNormalizeRule,
  args: Record<string, unknown>,
): { handlerToolName: string; handlerArgs: Record<string, unknown> } | undefined {
  if (rule.kind === "action_dispatch") {
    const sessionKey = rule.sessionArg ?? "sessionId";
    const actionKey = rule.actionArg ?? "action";
    const hasSession = typeof args[sessionKey] === "string" && String(args[sessionKey]).trim().length > 0;
    const rawAction = args[actionKey];
    const action = String(
      rawAction ?? (hasSession ? (rule.sessionDefaultAction ?? "poll") : (rule.defaultAction ?? "begin")),
    ).trim().toLowerCase();
    const mapped = rule.dispatchMap?.[action];
    if (!mapped) {
      const allowed = Object.keys(rule.dispatchMap ?? {}).map((k) => `"${k}"`).join(" 或 ");
      throw new Error(`${rule.tool} 的 ${actionKey} 必须为 ${allowed}（收到：${action || "(空)"}）。`);
    }
    if (hasSession && action === (rule.sessionDefaultAction ?? "poll")) {
      return { handlerToolName: mapped, handlerArgs: { [sessionKey]: args[sessionKey] } };
    }
    return { handlerToolName: mapped, handlerArgs: args };
  }
  if (rule.kind === "query_dispatch") {
    const queryKey = rule.queryArg ?? "query";
    if (typeof args[queryKey] === "string" && String(args[queryKey]).trim() && rule.targetTool) {
      return { handlerToolName: rule.targetTool, handlerArgs: args };
    }
  }
  return undefined;
}

export function normalizeDeclaredLegacyTool(
  name: string,
  args: Record<string, unknown>,
): { handlerToolName: string; handlerArgs: Record<string, unknown> } | undefined {
  for (const ext of extensions.values()) {
    for (const rule of ext.manifest.contributes.legacyTools?.normalizeRules ?? []) {
      if (rule.tool !== name) continue;
      const normalized = applyNormalizeRule(rule, args);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

export function declaredWantsBrowserForUrl(url: string): boolean {
  for (const ext of extensions.values()) {
    const pattern = ext.manifest.contributes.legacyTools?.wantsBrowserExcludePattern;
    if (!pattern) continue;
    const re = cachedRegex(pattern);
    if (re && !re.test(url)) continue;
    if (re && re.test(url)) return false;
  }
  return true;
}

export function getDeclaredMicroToolHostApiSpecs(): MicroToolHostMethodSpec[] {
  const out: MicroToolHostMethodSpec[] = [];
  for (const ext of extensions.values()) {
    for (const item of ext.manifest.contributes.microToolHostApis ?? []) {
      out.push({
        method: item.method,
        permission: item.permission,
        kind: item.riskLevel,
        ...(item.auditCategory ? { auditCategory: item.auditCategory } : {}),
        description: item.description,
      });
    }
  }
  return out;
}

export function getDeclaredMicroToolRequiredArgs(): Array<[string, readonly string[]]> {
  const out: Array<[string, readonly string[]]> = [];
  for (const ext of extensions.values()) {
    for (const item of ext.manifest.contributes.microToolHostApis ?? []) {
      if (item.requiredArgs?.length) {
        out.push([item.method, item.requiredArgs]);
      }
    }
  }
  return out;
}

export function findMicroToolHostApiExtension(method: string): RegisteredPluginExtension | undefined {
  for (const ext of extensions.values()) {
    if (ext.manifest.contributes.microToolHostApis?.some((m) => m.method === method)) {
      return ext;
    }
  }
  return undefined;
}

export function findWorkspaceRpcExtension(method: string): {
  ext: RegisteredPluginExtension;
  isSetupMethod: boolean;
} | undefined {
  for (const ext of extensions.values()) {
    const rpc = ext.manifest.contributes.workspaceRpc;
    if (!rpc?.methods.includes(method)) continue;
    return {
      ext,
      isSetupMethod: Boolean(rpc.setupMethods?.includes(method)),
    };
  }
  return undefined;
}

export function findLegacyToolsExtensionForTool(toolName: string): {
  ext: RegisteredPluginExtension;
  legacyTools: PluginLegacyToolsContribution;
} | undefined {
  for (const ext of extensions.values()) {
    const lt = ext.manifest.contributes.legacyTools;
    if (!lt) continue;
    if (lt.tools.some((t) => t.name === toolName) || (lt.aliases && Object.hasOwn(lt.aliases, toolName))) {
      return { ext, legacyTools: lt };
    }
  }
  return undefined;
}

export function listLegacyToolsExtensions(): Array<{
  ext: RegisteredPluginExtension;
  legacyTools: PluginLegacyToolsContribution;
}> {
  const out: Array<{ ext: RegisteredPluginExtension; legacyTools: PluginLegacyToolsContribution }> = [];
  for (const ext of extensions.values()) {
    if (ext.manifest.contributes.legacyTools) {
      out.push({ ext, legacyTools: ext.manifest.contributes.legacyTools });
    }
  }
  return out;
}

export function findAutomationSourceExtension(kind: string): RegisteredPluginExtension | undefined {
  for (const ext of extensions.values()) {
    if (ext.manifest.contributes.automation?.sources?.some((s) => s.kind === kind)) {
      return ext;
    }
  }
  return undefined;
}

export function findAutomationStagedActionExtension(actionType: string): RegisteredPluginExtension | undefined {
  for (const ext of extensions.values()) {
    if (ext.manifest.contributes.automation?.stagedActions?.some((s) => s.type === actionType)) {
      return ext;
    }
  }
  return undefined;
}

export function resolveDeclaredPollInterval(source: SignalFlowRule["source"]): number | null {
  for (const ext of extensions.values()) {
    const spec = ext.manifest.contributes.automation?.sources?.find((s) => s.kind === source.kind);
    if (!spec) continue;
    const raw = (source as { pollIntervalSec?: unknown }).pollIntervalSec;
    return typeof raw === "number" && Number.isFinite(raw) ? raw : spec.defaultIntervalSec;
  }
  return null;
}

export function resolveDeclaredSeedExisting(source: SignalFlowRule["source"]): boolean {
  for (const ext of extensions.values()) {
    const spec = ext.manifest.contributes.automation?.sources?.find((s) => s.kind === source.kind);
    if (!spec) continue;
    const raw = (source as { seedExisting?: unknown }).seedExisting;
    if (typeof raw === "boolean") return raw;
    return Boolean(spec.seedExistingDefault);
  }
  return false;
}

export function findRepositoryDeliveryExtension(remoteProvider?: string): RegisteredPluginExtension | undefined {
  for (const ext of extensions.values()) {
    const rd = ext.manifest.contributes.repositoryDelivery;
    if (!rd) continue;
    if (!remoteProvider || rd.remoteProviders.includes(remoteProvider)) {
      return ext;
    }
  }
  return undefined;
}

export function listBackgroundRuntimeExtensions(): RegisteredPluginExtension[] {
  return listPluginExtensions().filter((ext) => Boolean(ext.manifest.contributes.backgroundRuntime && ext.host));
}

export function resolveWatcherSummaryTarget(
  store: AgentStore,
  requestId: string | undefined,
  title: string,
): { bindingId: string; explicitChatId?: string; header: string } | undefined {
  if (!requestId) return undefined;
  for (const ext of extensions.values()) {
    const br = ext.manifest.contributes.backgroundRuntime;
    if (!br?.watcherSummaryPrefix) continue;
    if (!requestId.startsWith(br.watcherSummaryPrefix)) continue;
    const escaped = br.watcherSummaryPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = requestId.match(new RegExp(`^${escaped}(${escaped}[^:]+):`));
    if (!match) continue;
    try {
      const watcher = store.background.githubWatcher(match[1]!);
      if (watcher?.enabled && watcher.notifyConnectorBindingId) {
        const header = (br.watcherSummaryHeaderTemplate || "【监听处理完成】{{title}}").replace(/\{\{title\}\}/g, title);
        return {
          bindingId: watcher.notifyConnectorBindingId,
          ...(watcher.notifyExternalChatId ? { explicitChatId: watcher.notifyExternalChatId } : {}),
          header,
        };
      }
    } catch { /* Watcher may have been deleted while task ran. */ }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Out-of-process RPC dispatch helpers (Host -> Plugin child process)
// ---------------------------------------------------------------------------

function requireHost(ext: RegisteredPluginExtension): PluginProcessHost {
  if (!ext.host) {
    throw new Error(`插件「${ext.manifest.name}」未配置可执行子进程运行时。`);
  }
  return ext.host;
}

export async function callPluginWorkspaceRpc(
  ext: RegisteredPluginExtension,
  method: string,
  args: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<unknown> {
  return requireHost(ext).request("rpc.call", { method, args }, timeoutMs);
}

export async function callPluginLegacyTool(
  ext: RegisteredPluginExtension,
  name: string,
  args: Record<string, unknown>,
  grant: McpRunGrant,
  timeoutMs = 90_000,
): Promise<unknown> {
  return requireHost(ext).request("legacyTool.call", { name, args, grant }, timeoutMs);
}

export async function callPluginMicroToolApi(
  ext: RegisteredPluginExtension,
  method: string,
  args: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<unknown> {
  return requireHost(ext).request("microToolApi.call", { method, args }, timeoutMs);
}

export async function pollPluginWorkflowSource(
  flow: SignalFlowRule,
  options?: { forceFresh?: boolean },
  timeoutMs = 60_000,
): Promise<unknown> {
  const ext = findAutomationSourceExtension(flow.source.kind);
  if (!ext?.host) return undefined;
  return ext.host.request("workflow.poll", { flow, ...(options?.forceFresh ? { forceFresh: true } : {}) }, timeoutMs);
}

export async function dispatchPluginWorkflowAction(
  action: StagedActionRecord,
  params: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<unknown> {
  const ext = findAutomationStagedActionExtension(action.actionType);
  if (!ext?.host) return undefined;
  return ext.host.request("workflow.dispatch", { action, params }, timeoutMs);
}

export async function inspectPluginDrafts(prompt: string): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const ext of extensions.values()) {
    if (!ext.manifest.contributes.automation?.supportsDraft || !ext.host) continue;
    try {
      const part = await ext.host.request<Record<string, unknown>>("draft.inspect", { prompt }, 20_000);
      if (part && typeof part === "object" && !Array.isArray(part)) {
        Object.assign(result, part);
      }
    } catch { /* Non-fatal draft inspection */ }
  }
  return result;
}

export async function draftPluginSource(
  prompt: string,
  ctx: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  for (const ext of extensions.values()) {
    if (!ext.manifest.contributes.automation?.supportsDraft || !ext.host) continue;
    const draft = await ext.host.request<Record<string, unknown> | null>("draft.source", { prompt, ctx }, 15_000);
    if (draft && typeof draft === "object") return draft;
  }
  return undefined;
}

export async function draftPluginWriteBack(
  source: SignalFlowRuleInput["source"],
  prompt: string,
  fields: string[],
): Promise<StagedActionTemplate[]> {
  const out: StagedActionTemplate[] = [];
  for (const ext of extensions.values()) {
    if (!ext.manifest.contributes.automation?.supportsDraft || !ext.host) continue;
    const items = await ext.host.request<StagedActionTemplate[] | null>(
      "draft.writeBack",
      { source, prompt, fields },
      15_000,
    );
    if (Array.isArray(items)) out.push(...items);
  }
  return out;
}

export async function callPluginGuidancePrompt(
  ext: RegisteredPluginExtension,
  params: { agent: { id: string; skillIds?: string[] }; trustScope: string },
): Promise<string[]> {
  if (!ext.manifest.contributes.legacyGuidance?.hasDynamicPrompt || !ext.host) return [];
  const res = await ext.host.request<string[] | null>("guidance.prompt", params, 10_000);
  return Array.isArray(res) ? res.filter((s): s is string => typeof s === "string") : [];
}

export async function callPluginGuidanceTurnPrompt(
  ext: RegisteredPluginExtension,
  params: { agent: { id: string; skillIds?: string[] }; text: string },
): Promise<string | undefined> {
  if (!ext.manifest.contributes.legacyGuidance?.hasDynamicPrompt || !ext.host) return undefined;
  const res = await ext.host.request<string | null>("guidance.turnPrompt", params, 10_000);
  return typeof res === "string" && res.trim() ? res : undefined;
}

export async function callPluginGuidanceWritableDirs(ext: RegisteredPluginExtension): Promise<string[]> {
  if (!ext.manifest.contributes.legacyGuidance?.hasWritableDirs || !ext.host) return [];
  const res = await ext.host.request<string[] | null>("guidance.writableDirs", {}, 10_000);
  return Array.isArray(res) ? res.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
}

// ---------------------------------------------------------------------------
// Strictly-scoped Bidirectional Host RPC Handler (Plugin child -> Agent host)
// ---------------------------------------------------------------------------

export interface PluginHostRpcDeps {
  getStore: () => AgentStore | undefined;
  getConnectorManager: () => ConnectorManager | undefined;
  getAgentName: (agentId: string) => string;
  onChanged: (channelId?: string) => void;
  onWake: () => void;
  isClosed: () => boolean;
  managesCapabilityProvider: (slug: string, agentId: string) => boolean;
  invokeLegacyCapabilityAction?: (
    name: string,
    args: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => Promise<unknown> | undefined;
  saveMcpServer?: (input: McpServerInput) => Promise<McpServerRecord>;
  requestApproval?: (input: Record<string, unknown>) => Promise<unknown>;
  onStagedActionsChanged?: () => void;
  recordSyncTombstone?: (entity: SyncTombstoneEntityType, id: string) => void;
  invokePreDispatch?: (requestId: string) => void;
  invokeRepositoryGuard?: (guardId: string) => void;
  handleCardAction?: (action: ConnectorCardActionEvent) => Promise<ConnectorCardActionResult | void>;
}

function assertOwnedPlatform(ext: RegisteredPluginExtension, platform: string): void {
  if (!ext.platforms.includes(platform as ConnectorPlatform)) {
    throw new Error(`插件「${ext.slug}」无权访问平台「${platform}」的资源。`);
  }
}

function assertOwnedEndpoint(
  ext: RegisteredPluginExtension,
  connectors: ConnectorManager,
  endpointId: string,
) {
  const ep = connectors.store.getEndpoint(endpointId);
  if (!ep) throw new Error(`找不到连接器端点：${endpointId}`);
  assertOwnedPlatform(ext, ep.platform);
  return ep;
}

export function createPluginHostRequestHandler(deps: PluginHostRpcDeps) {
  return async (
    slug: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    const ext = extensions.get(slug);
    if (!ext) throw new Error(`插件「${slug}」未注册或已停用。`);
    const store = deps.getStore();
    const connectors = deps.getConnectorManager();

    // 1. Pre-dispatch / repository guard hooks (available to all v4 plugins)
    if (method === "host.capability.beforeDispatch") {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      if (!requestId) throw new Error("缺少 requestId。");
      deps.invokePreDispatch?.(requestId);
      return { ok: true };
    }
    if (method === "host.repository.guard") {
      const guardId = typeof params.guardId === "string" ? params.guardId : "";
      if (!guardId) throw new Error("缺少 guardId。");
      invokeRepositoryGuard(guardId);
      deps.invokeRepositoryGuard?.(guardId);
      return { ok: true };
    }

    // 2. Scoped connector endpoint, credential & channel data APIs
    if (method.startsWith("host.connector.")) {
      if (!connectors) throw new Error("连接器管理器尚未就绪。");
      switch (method) {
        case "host.connector.listEndpoints": {
          const requestedPlatform = typeof params.platform === "string" ? params.platform : undefined;
          const targetPlatforms = requestedPlatform
            ? (assertOwnedPlatform(ext, requestedPlatform), [requestedPlatform as ConnectorPlatform])
            : ext.platforms;
          return targetPlatforms.flatMap((p) => connectors.store.listEndpoints(p));
        }
        case "host.connector.getEndpoint": {
          const endpointId = String(params.endpointId ?? "").trim();
          if (!endpointId) return null;
          const ep = connectors.store.getEndpoint(endpointId);
          if (!ep) return null;
          assertOwnedPlatform(ext, ep.platform);
          return ep;
        }
        case "host.connector.getEndpointSecrets": {
          if (!ext.manifest.runtime.permissions.includes("secrets")) {
            throw new Error(`插件「${slug}」未声明 secrets 权限。`);
          }
          const endpointId = String(params.endpointId ?? "").trim();
          const ep = assertOwnedEndpoint(ext, connectors, endpointId);
          const secrets = await connectors.loadEndpointSecretsForPlugin(ep.id);
          ext.host?.registerSecrets(secrets);
          return secrets;
        }
        case "host.connector.saveSecrets": {
          if (!ext.manifest.runtime.permissions.includes("secrets")) {
            throw new Error(`插件「${slug}」未声明 secrets 权限。`);
          }
          const endpointId = String(params.endpointId ?? "").trim();
          const ep = assertOwnedEndpoint(ext, connectors, endpointId);
          const patch = (params.patch && typeof params.patch === "object" && !Array.isArray(params.patch))
            ? (params.patch as ConnectorSecretPayload)
            : {};
          ext.host?.registerSecrets(patch);
          await connectors.saveEndpointSecretsForPlugin(ep.id, patch);
          return { ok: true };
        }
        case "host.connector.patchEndpointConfig": {
          const endpointId = String(params.endpointId ?? "").trim();
          const ep = assertOwnedEndpoint(ext, connectors, endpointId);
          const patch = (params.patch && typeof params.patch === "object" && !Array.isArray(params.patch))
            ? (params.patch as Partial<PlatformEndpointConfig>)
            : {};
          connectors.store.patchEndpointConfig(ep.id, patch);
          return { ok: true };
        }
        case "host.connector.confirmDispatch": {
          const endpointId = String(params.endpointId ?? "").trim();
          const ep = assertOwnedEndpoint(ext, connectors, endpointId);
          connectors.confirmEndpointDispatchForPlugin(ep);
          return { ok: true };
        }
        case "host.connector.upsertEndpoint": {
          if (!ext.manifest.runtime.permissions.includes("secrets")) {
            throw new Error(`插件「${slug}」未声明 secrets 权限。`);
          }
          const input = (params.input && typeof params.input === "object" && !Array.isArray(params.input))
            ? (params.input as PlatformEndpointUpsertInput)
            : null;
          if (!input || !input.platform) throw new Error("upsertEndpoint 缺少 platform。");
          assertOwnedPlatform(ext, input.platform);
          if (input.secrets) ext.host?.registerSecrets(input.secrets);
          return await connectors.upsertEndpoint(input);
        }
        case "host.connector.listBindings": {
          const endpointId = typeof params.endpointId === "string" && params.endpointId.trim()
            ? params.endpointId.trim()
            : undefined;
          if (endpointId) {
            assertOwnedEndpoint(ext, connectors, endpointId);
            return connectors.store.listBindingsForEndpoint(endpointId);
          }
          const agentId = typeof params.agentId === "string" && params.agentId.trim()
            ? params.agentId.trim()
            : undefined;
          return connectors.store.listPartnerConnectors(agentId).filter((row) =>
            ext.platforms.includes(row.endpoint.platform));
        }
        case "host.connector.getAgentName": {
          const agentId = String(params.agentId ?? "").trim();
          return agentId ? deps.getAgentName(agentId) : "";
        }
        case "host.connector.recordPostedExternalItem": {
          const endpointId = String(params.endpointId ?? "").trim();
          const itemId = String(params.itemId ?? "").trim();
          assertOwnedEndpoint(ext, connectors, endpointId);
          if (itemId) connectors.recordPostedExternalItem(endpointId, itemId);
          return { ok: true };
        }
        case "host.connector.hasPostedExternalItem": {
          const endpointId = String(params.endpointId ?? "").trim();
          const itemId = String(params.itemId ?? "").trim();
          assertOwnedEndpoint(ext, connectors, endpointId);
          return Boolean(itemId && connectors.hasPostedExternalItem(endpointId, itemId));
        }
        case "host.connector.getCursor": {
          const endpointId = String(params.endpointId ?? "").trim();
          const key = String(params.key ?? "").trim();
          assertOwnedEndpoint(ext, connectors, endpointId);
          return key ? connectors.store.getCursor(endpointId, key) : null;
        }
        case "host.connector.setCursor": {
          const endpointId = String(params.endpointId ?? "").trim();
          const key = String(params.key ?? "").trim();
          const value = String(params.value ?? "");
          assertOwnedEndpoint(ext, connectors, endpointId);
          if (key) connectors.store.setCursor(endpointId, key, value);
          return { ok: true };
        }
        case "host.connector.channelData": {
          const endpointId = String(params.endpointId ?? "").trim();
          assertOwnedEndpoint(ext, connectors, endpointId);
          const op = String(params.op ?? "");
          if (op === "findEventById") {
            return connectors.store.findEventById(endpointId, String(params.eventId ?? "")) ?? null;
          }
          if (op === "findEventByExternalMessageId") {
            return connectors.store.findEventByExternalMessageId(endpointId, String(params.externalMessageId ?? "")) ?? null;
          }
          if (op === "listChannelLinks") {
            return connectors.store.listChannelLinksForEndpoint(endpointId);
          }
          if (op === "searchLinkedMessages") {
            return connectors.store.searchLinkedMessages(
              endpointId,
              String(params.query ?? ""),
              typeof params.pageToken === "string" ? params.pageToken : undefined,
            );
          }
          if (op === "listEventsForThread") {
            const channelLinkId = String(params.channelLinkId ?? "");
            const links = connectors.store.listChannelLinksForEndpoint(endpointId);
            if (!links.some((l) => l.id === channelLinkId)) {
              throw new Error("目标会话不属于该连接器端点。");
            }
            const beforeEventId = typeof params.beforeEventId === "string" ? params.beforeEventId : undefined;
            const before = beforeEventId ? connectors.store.findEventById(endpointId, beforeEventId) : undefined;
            return connectors.store.listEventsForThread(channelLinkId, {
              threadId: typeof params.threadId === "string" ? params.threadId : undefined,
              rootMessageId: typeof params.rootMessageId === "string" ? params.rootMessageId : undefined,
              limit: typeof params.limit === "number" ? Math.min(Math.max(1, params.limit), 100) : 40,
              before,
            });
          }
          throw new Error(`不支持的 channelData 操作：${op}`);
        }
        case "host.connector.sendViaEndpoint": {
          const endpointId = String(params.endpointId ?? "").trim();
          assertOwnedEndpoint(ext, connectors, endpointId);
          const target = params.target as OutboundTarget;
          const message = params.message as OutboundMessage;
          const strictReqId = typeof params.strictRequestId === "string" ? params.strictRequestId : undefined;
          const enrichedTarget: OutboundTarget = strictReqId
            ? {
                ...target,
                strictReply: {
                  requestId: strictReqId,
                  platform: ext.primaryPlatform!,
                  beforeDispatch: () => deps.invokePreDispatch?.(strictReqId),
                },
              }
            : target;
          return await connectors.sendViaEndpoint(endpointId, enrichedTarget, message);
        }
        case "host.connector.readMessageViaEndpoint": {
          const endpointId = String(params.endpointId ?? "").trim();
          const ep = assertOwnedEndpoint(ext, connectors, endpointId);
          return await connectors.readMessageViaEndpoint(
            endpointId,
            ep.platform,
            String(params.externalMessageId ?? ""),
            Boolean(params.includeThread),
          );
        }
        case "host.connector.cardAction": {
          const endpointId = String(params.endpointId ?? "").trim();
          const ep = assertOwnedEndpoint(ext, connectors, endpointId);
          if (!deps.handleCardAction) return null;
          const action: ConnectorCardActionEvent = {
            platform: ep.platform,
            endpointId: ep.id,
            actionValue: (params.actionValue && typeof params.actionValue === "object" && !Array.isArray(params.actionValue))
              ? (params.actionValue as Record<string, unknown>)
              : {},
            ...(typeof params.eventId === "string" ? { eventId: params.eventId } : {}),
            ...(typeof params.actionTag === "string" ? { actionTag: params.actionTag } : {}),
            ...(typeof params.operatorOpenId === "string" ? { operatorOpenId: params.operatorOpenId } : {}),
            ...(typeof params.externalChatId === "string" ? { externalChatId: params.externalChatId } : {}),
            ...(typeof params.externalMessageId === "string" ? { externalMessageId: params.externalMessageId } : {}),
            ...(typeof params.externalThreadId === "string" ? { externalThreadId: params.externalThreadId } : {}),
            timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
          };
          return (await deps.handleCardAction(action)) ?? null;
        }
        case "host.connector.notifyChanged": {
          deps.onChanged(typeof params.channelId === "string" ? params.channelId : undefined);
          return { ok: true };
        }
      }
    }

    // 3. Capability, MCP server sync, staged action & approval host APIs
    if (method === "host.capability.managesProvider") {
      const agentId = String(params.agentId ?? "").trim();
      const targetSlug = typeof params.slug === "string" && params.slug.trim() ? params.slug.trim() : ext.capabilitySlug;
      if (targetSlug !== ext.capabilitySlug && targetSlug !== ext.slug) {
        throw new Error(`插件「${slug}」无权查询其他插件的托管状态。`);
      }
      return Boolean(agentId && deps.managesCapabilityProvider(targetSlug, agentId));
    }
    if (method === "host.capability.legacyAction") {
      if (!deps.invokeLegacyCapabilityAction) return null;
      const name = String(params.name ?? "");
      const args = (params.args && typeof params.args === "object") ? (params.args as Record<string, unknown>) : {};
      const context = (params.context && typeof params.context === "object") ? (params.context as Record<string, unknown>) : {};
      const res = deps.invokeLegacyCapabilityAction(name, args, context);
      return res ? await res : null;
    }
    if (method === "host.mcp.listOwnedServers") {
      if (!store) throw new Error("存储尚未就绪。");
      const owned = ext.manifest.contributes.legacyGuidance?.ownedMcpServers ?? [];
      if (!owned.length) return [];
      return store.workspace.listMcpServers(true).filter((srv) =>
        owned.some((rule) =>
          (rule.id && srv.id === rule.id)
          || (rule.argContains && (srv.args ?? []).some((arg) => arg.includes(rule.argContains!))),
        ),
      );
    }
    if (method === "host.mcp.saveServerAndBind") {
      if (!store || !deps.saveMcpServer) throw new Error("MCP 服务器管理尚未就绪。");
      const owned = ext.manifest.contributes.legacyGuidance?.ownedMcpServers ?? [];
      const server = params.server as McpServerInput | undefined;
      if (!server || typeof server !== "object") throw new Error("缺少 server 定义。");
      const allowed = owned.some((rule) =>
        (rule.id && server.id === rule.id)
        || (rule.argContains && (server.args ?? []).some((arg) => arg.includes(rule.argContains!))),
      );
      if (!allowed) throw new Error(`插件「${slug}」无权注册未声明的 MCP 服务。`);
      const saved = await deps.saveMcpServer(server);
      const bindToAgentId = typeof params.bindToAgentId === "string" ? params.bindToAgentId.trim() : "";
      let bound = false;
      if (bindToAgentId) {
        const targetAgent = store.workspace.findAgent(bindToAgentId);
        if (targetAgent) {
          const existingIds = targetAgent.mcpPolicy?.serverIds ?? [];
          const nextIds = existingIds.includes(saved.id) ? existingIds : [...existingIds, saved.id];
          store.workspace.upsertAgent({
            id: targetAgent.id,
            orgId: targetAgent.orgId,
            name: targetAgent.name,
            mcpPolicy: { ...targetAgent.mcpPolicy, serverIds: nextIds },
          });
          bound = true;
          deps.onChanged();
        }
      }
      return { server: saved, bound };
    }
    if (method === "host.stagedActions.create") {
      if (!store) throw new Error("存储尚未就绪。");
      const declared = new Set([
        ...(ext.manifest.contributes.legacyTools?.stagedActions ?? []),
        ...(ext.manifest.contributes.automation?.stagedActions?.map((s) => s.type) ?? []),
      ]);
      const input = params.input as Parameters<AgentStore["stagedActions"]["create"]>[0] | undefined;
      if (!input || !declared.has(input.actionType)) {
        throw new Error(`插件「${slug}」无权创建未声明的暂存动作。`);
      }
      const created = store.stagedActions.create(input);
      deps.onStagedActionsChanged?.();
      return created;
    }
    if (method === "host.signalFlows.findEntityByLinkedTarget") {
      if (!store) return null;
      return store.signalFlows.findEntityByLinkedTarget(
        String(params.targetKind ?? "matter") as "matter",
        String(params.targetId ?? ""),
      ) ?? null;
    }
    if (method === "host.signalFlows.recordSelfWrite") {
      if (!store) throw new Error("存储尚未就绪。");
      const sourceId = String(params.sourceId ?? "");
      const entityKey = String(params.entityKey ?? "");
      const fingerprint = String(params.fingerprint ?? "");
      const at = typeof params.at === "number" ? params.at : Date.now();
      store.signalFlows.recordSelfWrite(sourceId, entityKey, fingerprint, at);
      return { ok: true };
    }
    if (method === "host.approval.request") {
      if (!deps.requestApproval) throw new Error("审批通道未就绪。");
      return await deps.requestApproval(params);
    }

    // 4. Scoped background runtime / watcher & workspace APIs
    if (method.startsWith("host.watchers.") || method.startsWith("host.tasks.") || method.startsWith("host.workspace.")) {
      if (!store) throw new Error("存储尚未就绪。");
      const hasRuntime = Boolean(ext.manifest.contributes.backgroundRuntime);
      switch (method) {
        case "host.workspace.getActiveOrgId":
          return store.workspace.getActiveOrganizationId() ?? null;
        case "host.workspace.findAgent": {
          const agentId = String(params.agentId ?? "").trim();
          return agentId ? (store.workspace.findAgent(agentId) ?? null) : null;
        }
        case "host.workspace.listProjects":
          return store.workspace.listProjects(
            Boolean(params.includeArchived),
            typeof params.orgId === "string" ? params.orgId : undefined,
          );
        case "host.workspace.findSecretaryAgent":
          return store.workspace.findSecretaryAgent(typeof params.orgId === "string" ? params.orgId : undefined) ?? null;
        case "host.tasks.getTaskRequestId": {
          const taskId = String(params.taskId ?? "").trim();
          return taskId ? (store.background.taskRequestId(taskId) ?? null) : null;
        }
        case "host.tasks.createBackgroundTask": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          return store.createBackgroundTask(params.input as Parameters<AgentStore["createBackgroundTask"]>[0]);
        }
        case "host.tasks.wake": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          deps.onWake();
          return { ok: true };
        }
        case "host.tasks.isClosed":
          return deps.isClosed();
        case "host.tasks.recordSyncTombstone": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          const entity = ext.manifest.contributes.backgroundRuntime?.syncEntity as SyncTombstoneEntityType | undefined;
          const id = String(params.id ?? "").trim();
          if (entity && id) deps.recordSyncTombstone?.(entity, id);
          return { ok: true };
        }
        case "host.watchers.list":
          return store.background.listGitHubWatchers(typeof params.orgId === "string" ? params.orgId : undefined);
        case "host.watchers.get": {
          const id = String(params.id ?? "").trim();
          return id ? (store.background.githubWatcher(id) ?? null) : null;
        }
        case "host.watchers.create": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          return store.background.createGitHubWatcher(
            params.input as Parameters<AgentStore["background"]["createGitHubWatcher"]>[0],
            typeof params.now === "number" ? params.now : Date.now(),
          );
        }
        case "host.watchers.update": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          return store.background.updateGitHubWatcher(
            String(params.id ?? ""),
            params.patch as Parameters<AgentStore["background"]["updateGitHubWatcher"]>[1],
            typeof params.now === "number" ? params.now : Date.now(),
          );
        }
        case "host.watchers.setEnabled": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          return store.background.setGitHubWatcherEnabled(
            String(params.id ?? ""),
            Boolean(params.enabled),
            typeof params.now === "number" ? params.now : Date.now(),
          );
        }
        case "host.watchers.delete": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          return store.background.deleteGitHubWatcher(String(params.id ?? ""));
        }
        case "host.watchers.isEventProcessed":
          return store.background.isGitHubWatcherEventProcessed(String(params.watcherId ?? ""), String(params.signature ?? ""));
        case "host.watchers.isSeeded":
          return store.background.isGitHubWatcherSeeded(String(params.watcherId ?? ""));
        case "host.watchers.markEventProcessed": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          store.background.markGitHubWatcherEventProcessed(
            String(params.watcherId ?? ""),
            String(params.signature ?? ""),
            String(params.title ?? ""),
            params.countIncrement !== false && params.countIncrement !== 0,
            typeof params.now === "number" ? params.now : Date.now(),
          );
          return { ok: true };
        }
        case "host.watchers.recordPollState": {
          if (!hasRuntime) throw new Error(`插件「${slug}」未声明 backgroundRuntime。`);
          store.background.recordGitHubWatcherPollState(
            String(params.watcherId ?? ""),
            params.status as Parameters<AgentStore["background"]["recordGitHubWatcherPollState"]>[1],
          );
          return { ok: true };
        }
      }
    }

    throw new Error(`Unsupported host RPC method: ${method}`);
  };
}
