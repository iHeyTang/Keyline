export type PasskeyUnsupportedAction = "get" | "create";

export interface NativePasskeyUnsupportedEvent {
  type?: string;
  tabId?: string;
  action?: string;
}

export interface BrowserPasskeyNotice {
  tabId: string;
  action: PasskeyUnsupportedAction;
  origin: string;
  pathname: string;
  shownAt: number;
}

export interface PasskeyTabContext {
  tabId: string;
  url: string;
}

/**
 * Keep the notice visible across immediate same-origin error redirects right
 * after WebAuthn rejects (e.g. `/login` -> `/login/fallback`), while clearing it
 * once the user navigates to another page afterwards.
 */
export const PASSKEY_REDIRECT_GRACE_MS = 1500;

function parseHttpUrl(rawUrl: string | null | undefined): URL | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

export function canOpenPasskeyUrlExternally(url: string | null | undefined): boolean {
  return parseHttpUrl(url) !== null;
}

export function parseBrowserPasskeyEvent(
  payload: NativePasskeyUnsupportedEvent | null | undefined,
  activeTab: PasskeyTabContext | null | undefined,
  now = Date.now(),
): BrowserPasskeyNotice | null {
  if (!payload || !activeTab) return null;
  if (typeof payload.tabId !== "string" || payload.tabId !== activeTab.tabId) return null;
  const action: PasskeyUnsupportedAction | null =
    payload.action === "get" || payload.action === "create" ? payload.action : null;
  if (!action) return null;
  const parsed = parseHttpUrl(activeTab.url);
  if (!parsed) return null;
  return {
    tabId: activeTab.tabId,
    action,
    origin: parsed.origin,
    pathname: parsed.pathname,
    shownAt: now,
  };
}

export function reconcilePasskeyNotice(
  notice: BrowserPasskeyNotice | null,
  activeTab: PasskeyTabContext | null | undefined,
  now = Date.now(),
): BrowserPasskeyNotice | null {
  if (!notice || !activeTab || notice.tabId !== activeTab.tabId) return null;
  const parsed = parseHttpUrl(activeTab.url);
  if (!parsed || parsed.origin !== notice.origin) return null;
  if (parsed.pathname === notice.pathname) return notice;
  if (now - notice.shownAt < PASSKEY_REDIRECT_GRACE_MS) {
    return { ...notice, pathname: parsed.pathname };
  }
  return null;
}
