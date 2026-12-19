export type LinkBrowser = "builtin" | "system";
export interface LinkPreferences {
  defaultBrowser: LinkBrowser;
  sites: Record<string, LinkBrowser>;
  dispatchDisabled?: string[];
}

// This device's link choices are independent of the history/bookmark cache and
// are re-read on click, including when another window has changed the settings.
const storageKey = "keyline.browser.linkPreferences.v1";
const changeEvent = "keyline:link-preferences-changed";

export function linkHostname(input: string): string | undefined {
  const raw = input.trim();
  if (!raw || /[\s\\\u0000-\u001f\u007f]/u.test(raw)) return;
  const hasScheme = /^https?:\/\//i.test(raw);
  if (!hasScheme && (/^[/?#]/.test(raw) || raw.includes("://"))) return;
  try {
    const url = new URL(hasScheme ? raw : "https://" + raw);
    if (url.username || url.password) return;
    const host = url.hostname.replace(/\.$/, "");
    if (host.startsWith("[")) return host;
    if (host.length > 253 || !host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
    return host;
  } catch { return; }
}

export function getLinkPreferences(): LinkPreferences {
  const result: LinkPreferences = { defaultBrowser: "builtin", sites: Object.create(null) };
  try {
    const data = JSON.parse(window.localStorage.getItem(storageKey) ?? "{}");
    if (data?.defaultBrowser === "system") result.defaultBrowser = "system";
    if (Array.isArray(data?.dispatchDisabled)) {
      result.dispatchDisabled = data.dispatchDisabled.filter((s: unknown) => typeof s === "string" && linkHostname(s) === s);
    }
    for (const [host, target] of Object.entries(data?.sites ?? {})) {
      if ((target === "builtin" || target === "system") && host === linkHostname(host)) result.sites[host] = target;
    }
  } catch { /* Unavailable or corrupt storage falls back to the built-in browser. */ }
  return result;
}

export function preferredLinkBrowser(url: URL, prefs = getLinkPreferences()): LinkBrowser {
  const host = url.hostname.replace(/\.$/, "");
  return Object.hasOwn(prefs.sites, host) ? prefs.sites[host]! : prefs.defaultBrowser;
}

function save(prefs: LinkPreferences): boolean {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(prefs));
    window.dispatchEvent(new Event(changeEvent));
    return true;
  } catch { return false; }
}

export function setDefaultLinkBrowser(target: LinkBrowser) {
  return save({ ...getLinkPreferences(), defaultBrowser: target });
}

export function setSiteLinkBrowser(site: string, target: LinkBrowser | null): boolean {
  const host = linkHostname(site);
  if (!host) return false;
  const prefs = getLinkPreferences();
  if (target === null) delete prefs.sites[host];
  else prefs.sites[host] = target;
  return save(prefs);
}

export function setSiteDispatchEnabled(site: string, enabled: boolean): boolean {
  const host = linkHostname(site);
  if (!host) return false;
  const prefs = getLinkPreferences();
  const disabled = new Set(prefs.dispatchDisabled);
  if (enabled) disabled.delete(host);
  else disabled.add(host);
  return save({ ...prefs, dispatchDisabled: Array.from(disabled) });
}

export function subscribeLinkPreferences(update: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKey) update();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(changeEvent, update);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(changeEvent, update);
  };
}
