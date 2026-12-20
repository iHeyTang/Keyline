// Only accept the public services route. Other workbench routes retain their own parameters.
export function isServicesLink({ pathname, search, hash }: Pick<Location, "pathname" | "search" | "hash">): boolean {
  if ((pathname !== "/app/" && pathname !== "/app") || hash) return false;
  const params = new URLSearchParams(search);
  return params.size === 1 && params.get("settings") === "services";
}

// Called by the authenticated workbench, never by the sign-in screen.
export function consumeServicesLink(): boolean {
  if (!isServicesLink(window.location)) return false;
  window.history.replaceState(window.history.state, "", window.location.pathname);
  return true;
}

// Consume only after web authentication. A link can open a preview, never grant membership.
export function consumeTeamInvite(): string {
  const url = new URL(window.location.href);
  if (!/^\/app\/?$/.test(url.pathname) || !url.searchParams.has("invite")) return "";
  const code = url.searchParams.get("invite")?.trim() ?? "";
  url.searchParams.delete("invite");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  return /^[a-zA-Z0-9_-]{4,128}$/.test(code) ? code : "";
}

// An invalid target must still suppress automatic selection of a different computer.
export function consumeDeviceLink(): string | null {
  if (!window.location.href) return null;
  const url = new URL(window.location.href);
  if (!/^\/app\/?$/.test(url.pathname) || !url.searchParams.has("device")) return null;
  const ids = url.searchParams.getAll("device");
  url.searchParams.delete("device");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  return ids.length === 1 && ids[0].length <= 256 ? ids[0].trim() : "";
}
