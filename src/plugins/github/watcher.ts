import type { PlatformEndpoint } from "../../../packages/agent/connectors/types.ts";

export const watcherAccounts = (endpoints: readonly PlatformEndpoint[]) =>
  endpoints.filter(ep => ep.platform === "github" && ep.enabled);

export function initialWatcherTarget(endpoints: readonly PlatformEndpoint[], urls: readonly string[]) {
  const enabled = watcherAccounts(endpoints);
  const candidates = enabled.flatMap(ep => {
    try {
      const origin = new URL(ep.config.githubWebBaseUrl || "https://github.com").origin;
      return urls.flatMap(raw => {
        try {
          const url = new URL(raw);
          if (url.origin !== origin) return [];
          const match = /^\/([\w.-]+\/[\w.-]+)(?:\/|$)/.exec(url.pathname);
          return match ? [{ endpointId: ep.id, repo: match[1]!.replace(/\.git$/i, "") }] : [];
        } catch { return []; }
      });
    } catch { return []; }
  });
  if (candidates.length === 1) return candidates[0]!;
  return {endpointId: enabled.length === 1 ? enabled[0]!.id : "", repo: ""};
}
