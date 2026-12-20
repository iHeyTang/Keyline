import type { ConnectorPlatform, PlatformEndpoint, PlatformEndpointUpsertInput } from "../../packages/agent/protocol.ts";
import { isExternalConnectorPlatform } from "../../packages/agent/connectors/types.ts";
import type { ConnectorQrSnippetCard } from "../panels/agent-snippets.ts";
import { tr } from "../shared/i18n.ts";
import { message, onProviderChange, provider, providers, type ProviderEntry, type ProviderEndpoint } from "./provider-ui.ts";

export type PluginQrCard = { region?: string };
export type PluginQrFlow = string;
export type PluginQrPlatform = ConnectorPlatform;

interface Draft {
  endpointId?: string;
  enabled: boolean;
  label: string;
  pluginFields: Record<string,string>;
}
export function endpointModel(entry: ProviderEntry, spec: ProviderEndpoint) {
  const { platform, ui } = entry;
  const qr = ui.qr;
  const region = (id?: string) => qr?.regions?.find(item => item.value === id) ?? qr?.regions?.[0];
  const cardRegion = (card:ConnectorQrSnippetCard) => qr?.regionKey ? String((card as unknown as Record<string,unknown>)[qr.regionKey] ?? "") : undefined;
  const regionArgs = (id?: string) => qr?.regionKey && region(id) ? {[qr.regionKey]:region(id)!.value} : {};
  const defaultLabel = (t: typeof tr, agent?: string) => (agent ? agent + " · " : "") + message(spec.defaultLabel,t);
  function read(endpoint?: PlatformEndpoint) {
    return Object.fromEntries(spec.fields.map(field => {
      const stored = field.externalId ? endpoint?.externalAppId : field.secret ? undefined : endpoint?.config[field.key];
      return [field.key, typeof stored === "string" ? stored : field.value ?? ""];
    })) as Record<string,string>;
  }
  function serialize(fields:Record<string,string>) {
    const config: Record<string,string> = {};
    const secrets: Record<string,string> = {};
    let externalAppId: string | undefined;
    for (const field of spec.fields) {
      const raw = fields[field.key]?.trim();
      const value = raw && (!field.values || field.values.includes(raw)) ? raw : field.value;
      if (!value) continue;
      if (field.externalId) externalAppId = value;
      (field.secret ? secrets : config)[field.key] = value;
    }
    return {externalAppId, config, secrets};
  }
  function endpointInput(form:Draft, ownerIds:string[], t:typeof tr):PlatformEndpointUpsertInput {
    const {externalAppId,config,secrets} = serialize(form.pluginFields);
    return {
      ...(form.endpointId ? {endpointId:form.endpointId} : {}),
      platform,identityKind:spec.kind,label:form.label.trim() || defaultLabel(t),enabled:form.enabled,
      ...(externalAppId ? {externalAppId} : {}),
      config:{...config,...(ownerIds.length ? {ownerCanonicalIds:ownerIds} : {})},
      ...(Object.keys(secrets).length ? {secrets} : {}),
    };
  }
  const authorization = qr?.flow && qr.begin && qr.poll ? {
    poll: (sessionId:string) => ({method:qr.poll!,args:{sessionId}}),
    begin: (card:ConnectorQrSnippetCard, agentId?:string) => ({
      method:qr.begin!, args:{
        ...(card.endpointId ? {endpointId:card.endpointId} : {}), ...(agentId ? {agentId} : {}),
        ...(card.scopes?.length ? {scopes:card.scopes} : {}),
      },
    }),
    hint: (platform:string) => tr("请使用手机{platform}扫码确认个人权限","Scan with {platform} on your phone to authorize personal access",{platform}),
    connectedLabel: (platform:string) => tr("{platform}个人权限已授权","{platform} personal access authorized",{platform}),
    success:(count:number,appId:string) => count > 0
      ? tr("已完成授权（{count} 项权限，应用 {appId}），可回到对话继续操作","Authorized ({count} permissions, app {appId}). Return to chat to continue.",{count,appId})
      : tr("已完成个人身份授权，可回到对话继续操作","Personal authorization complete. Return to chat to continue."),
    permissionError: () => qr.error ? message(qr.error) : tr("请检查应用权限","Check app permissions"),
    adminLink: () => qr.admin ? message(qr.admin) : tr("打开管理后台","Open admin console"),
  } : undefined;
  return {
    platform, spec, defaultLabel, read, serialize, endpointInput, regionArgs, authorization,
    qrFlow:qr?.flow,legacyQrAlias:qr?.legacyAlias,logo:entry.iconDataUrl ?? "",
    qrOptions(record: Record<string,unknown>) {
      const raw = qr?.regionKey ? record[qr.regionKey] ?? record.region : undefined;
      const match = typeof raw === "string" ? qr?.regions?.find(x => x.value === raw.trim().toLowerCase()) : undefined;
      return match ? regionArgs(match.value) : {};
    },
    cardArgs: (card:ConnectorQrSnippetCard) => regionArgs(cardRegion(card)),
    cardName:(card:ConnectorQrSnippetCard) => message(region(cardRegion(card))?.name ?? ui.name),
    scanHint:() => qr?.scanHint ? message(qr.scanHint) : tr("扫码确认","Scan to confirm"),
    shortLabel:(t:typeof tr) => message(ui.name,t),
    shareBridge:spec.shareBridge,allowListedOutbound:spec.allowListedOutbound,supportsChatSync:spec.supportsChatSync,
    sessionHint:() => spec.sessionHint && message(spec.sessionHint),
    typingLabel:() => spec.typingLabel && message(spec.typingLabel),
    typingDescription:() => spec.typingDescription && message(spec.typingDescription),
  };
}

export type ConnectorModel = ReturnType<typeof endpointModel>;
export let connectorModels:ConnectorModel[] = [];
onProviderChange(() => {
  connectorModels = providers().flatMap(entry => entry.ui.endpoint && !entry.ui.endpoint.account
    ? [endpointModel(entry,entry.ui.endpoint)] : []);
});
export const connectorModel = (platform?: string) => connectorModels.find(plugin => plugin.platform === platform);

// A message may select a known flow, never supply a privileged method.
export function parsePluginQr(type: string, flow?: string, platform?: string) {
  const plugin = connectorModels.find(p => p.authorization && (type === p.legacyQrAlias || flow === p.qrFlow));
  if (plugin && platform && plugin.platform !== platform) return null;
  if (flow && flow !== "onboarding" && plugin?.qrFlow !== flow) return null;
  return plugin ? {platform:plugin.platform,flow:plugin.qrFlow} : undefined;
}
export function onboardingPlatform(id?: string) {
  if (!id) return null;
  if (isExternalConnectorPlatform(id)) return id;
  const entry=provider(id);
  return entry?.ui.qr ? entry.platform : null;
}
export const qrPresentation = (id:string) => {
  const fast = provider(id)?.ui.qr?.fast;
  return {browser:!fast,initialDelay:fast ? 400 : 1800,pollDelay:fast ? 1000 : undefined};
};
