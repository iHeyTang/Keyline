import type { ConnectorPlatform } from "../../packages/agent/protocol.ts";
import { isBuiltinConnectorPlatform } from "../../packages/agent/connectors/types.ts";
import { tr } from "../shared/i18n.ts";
import { message, providers, provider } from "./provider-ui.ts";

// Historical channel titles can still be displayed with their stored label
// even if the corresponding package is no longer installed.
function fromLabel(raw?:string) {
  const key=raw?.trim().toLowerCase();
  return key ? providers().find(({platform,ui})=>
    [platform,...ui.name,...ui.settings.name,...ui.aliases ?? []].some(alias=>alias.toLowerCase()===key)) : undefined;
}

const OPAQUE_ID_RE = /^(?:[a-z]{2,12})_[a-zA-Z0-9_-]{4,}$|^[0-9a-f]{16,}$|^[0-9a-f]{8}-[0-9a-f-]{12,}$|^[a-zA-Z0-9._-]+@im\.[a-z]+$/i;
export function isOpaqueExternalId(value?:string|null) {
  const clean=value?.trim();
  return !clean || OPAQUE_ID_RE.test(clean);
}

export function cleanExternalChannelTitle(rawTitle?:string|null,platformLabel?:string) {
  const label=platformLabel?.trim();
  let title=rawTitle?.trim() ?? "";
  const prefix=title.match(/^\[([^\]\n]{1,80})\]\s*/);
  if (prefix && (prefix[1]===label || fromLabel(prefix[1]))) title=title.slice(prefix[0].length).trim();
  if (label && title.startsWith(label+" · ")) title=title.slice(label.length+3).trim();
  return title;
}

export function resolvePlatformKey(platform?:string,platformLabel?:string):ConnectorPlatform|"external" {
  if (platform?.startsWith("ext:") || (platform && isBuiltinConnectorPlatform(platform))) return platform as ConnectorPlatform;
  const known=fromLabel(platform) ?? fromLabel(platformLabel);
  if (known) return known.platform;
  if (platform && platform!=="external" && /^[a-z0-9][a-z0-9._-]{1,47}$/.test(platform)) return ("ext:"+platform) as ConnectorPlatform;
  return "external";
}
export function localizePlatformLabel(key:ConnectorPlatform|"external",rawLabel?:string) {
  const entry=provider(key);
  const label=rawLabel?.trim();
  if (entry) return message(entry.ui.name);
  if (label) return label;
  if (key==="external") return tr("外部","External");
  const name=key.replace(/^ext:/,"").replace(/^keyline-(?:connector-|provider-)?/,"");
  return name ? name.charAt(0).toUpperCase()+name.slice(1) : tr("外部","External");
}
export function platformLabelFromId(channelId?:string) {
  const platform=channelId?.match(/^ext:((?:ext:)?[^:]+):/)?.[1];
  const platformKey=resolvePlatformKey(platform);
  return {platformKey,platformLabel:localizePlatformLabel(platformKey)};
}
