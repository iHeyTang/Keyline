import { repositoryProvider } from "./provider-ui.ts";
import type { PlatformEndpoint } from "../../packages/agent/connectors/types.ts";

// Persisted rule keys and the agent wire schema predate packaged providers.
export type {
  GitHubWatcher as RepositoryWatcher,
  GitHubWatchEventType as RepositoryWatchEventType,
  GitHubWatchReplyMode as RepositoryWatchReplyMode,
} from "../../packages/agent/protocol.ts";

export const watcherAccounts = (endpoints: readonly PlatformEndpoint[]) =>
  endpoints.filter(ep => ep.platform === repositoryProvider()?.platform && ep.enabled);

export function initialWatcherTarget(endpoints: readonly PlatformEndpoint[], urls: readonly string[]) {
  const enabled = watcherAccounts(endpoints);
  const descriptor=repositoryProvider();
  if (!descriptor) return {endpointId:"",repo:""};
  const candidates = enabled.flatMap(ep => {
    try {
      const origin = new URL(String(ep.config[descriptor.webBase] || descriptor.origin)).origin;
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
