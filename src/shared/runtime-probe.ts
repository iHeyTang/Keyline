import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";

type RuntimeRpc = <T>(method: string, args: Record<string, unknown>) => Promise<T>;

/** runtime_probe returns a provider and its probe details for each checked command. */
export async function probeRuntimeProvider(rpc: RuntimeRpc, providerId: string) {
  const results = await rpc<{ provider: RuntimeProviderRecord }[]>("runtime_probe", { providerId });
  return results.find(({ provider }) => provider.id === providerId)?.provider;
}

/** Resetting to the catalog command should let normal discovery choose the executable again. */
export function runtimePathConfig(previous: RuntimeProviderRecord | undefined, command: string, defaultCommand: string) {
  const config = { ...previous?.config };
  if (command === defaultCommand) delete config.manualCommand;
  else config.manualCommand = true;
  return config;
}
