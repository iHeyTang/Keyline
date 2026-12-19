import type { CapabilityAction, CapabilityPlugin, CapabilityWebApp, CapabilityWebLink } from "./capability-types.ts";

export function webUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !/^https:\/\//i.test(value) || value.length > 8192 ||
      /[\u0000-\u001f\u007f\\]/.test(value) || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!url.username && !url.password) return url;
}

function matchesHost(url: URL, hosts?: string[]) {
  return !url.port && hosts?.some(h => url.hostname === h || url.hostname.endsWith("." + h));
}

export function matchesWebApp(app: CapabilityWebApp, value: unknown) {
  const url = webUrl(value);
  return !!url && (app.origins.includes(url.origin) || !!matchesHost(url, app.hosts));
}

function record(value: unknown): value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function remoteWebUrl(app:CapabilityWebApp, data:Record<string,unknown>) {
  for (const key of app.urlKeys ?? []) {
    for (const source of [data,data.data,data.result]) {
      if (!record(source) || !Object.hasOwn(source,key)) continue;
      const target = webUrl(source[key]);
      if (target && matchesWebApp(app,target.href)) return target;
    }
  }
}

export function sessionResource(app:CapabilityWebApp, url:URL) {
  if (!app.sessionTarget || !matchesWebApp(app,url.href)) return;
  const ids = url.searchParams.getAll(app.sessionTarget.query);
  if (ids.length === 1 && ids[0].trim() && ids[0].length <= 512) return ids[0];
}

// Never infer URLs from arbitrary text, query parameters, user-controlled properties, or an ID.
export function resultNavigation(plugin: CapabilityPlugin, action: CapabilityAction, raw: Record<string,unknown>) {
  const apps = plugin.webApps.filter(a => a.account === action.account);
  const url = webUrl(raw.url);
  const hosts = plugin.resources.find(r => r.id === action.resource)?.hosts;
  const navigation: {url?:string; links?:CapabilityWebLink[]} = {};
  if (url && (apps.some(app => matchesWebApp(app,url.href)) || matchesHost(url,hosts))) navigation.url = url.href;
  const data = raw.data;
  if (!record(data)) return navigation;
  if (action.remoteTool && !navigation.url) {
    for (const app of apps) {
      const target = remoteWebUrl(app,data);
      if (target) { navigation.url = target.href; break; }
    }
  }
  if (action.remoteTool || !apps.length) return navigation;
  const rows = Array.isArray(data.links) ? data.links : Array.isArray(data.items) ? data.items : [];
  const links = new Map<string,CapabilityWebLink>();
  const seen = new Set<string>();
  for (const item of rows) {
    if (!record(item) || typeof item.id !== "string" || !item.id.trim() || item.id.length > 512) continue;
    if (seen.has(item.id)) { links.delete(item.id); continue; }
    seen.add(item.id);
    const target = webUrl(item.url);
    if (!target || target.href === navigation.url || !apps.some(app => matchesWebApp(app,target.href))) continue;
    const title = typeof item.title === "string" ? item.title.trim().slice(0,150) : "";
    const resource = plugin.resources.find(r => r.id === item.resource && r.account === action.account);
    links.set(item.id,{id:item.id,title:title || target.host,url:target.href,...(resource ? {resource:resource.id} : {})});
  }
  if (links.size) navigation.links = [...links.values()].slice(0,100);
  return navigation;
}
