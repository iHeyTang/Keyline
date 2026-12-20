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
