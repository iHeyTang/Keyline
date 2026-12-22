import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

type Server = { urls: string };
type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;

// werift gathers a wildcard IPv6 mapping only for a literal IPv6 STUN host.
// Resolve just the configured names, using system DNS (including split DNS).
// A slow resolver must not prevent local candidates or other STUN routes.
export async function agentStunRoutes(
  servers: Server[],
  resolve: Resolve = host => lookup(host, { all: true }),
): Promise<Server[]> {
  const pending = new Map<string, ReturnType<Resolve>>();
  const groups = await Promise.all(servers.slice(0, 8).map(async ({ urls }) => {
    const match = /^stun:([\w.-]+)(:\d+)?$/.exec(urls);
    if (!match || isIP(match[1])) return [urls];
    const [, host, port = ""] = match;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!pending.has(host)) pending.set(host, resolve(host));
      const addresses = await Promise.race([
        pending.get(host)!,
        new Promise<never>((_, reject) => { timer = setTimeout(reject, 300); }),
      ]);
      // Bound fan-out per hostname. Each extra STUN target is queried on
      // multiple interfaces. Preserve OS address preference within each family.
      const routes: string[] = [];
      for (const family of [4, 6]) {
        const address = addresses.find(a => a.family === family && isIP(a.address) === family)?.address;
        if (address) routes.push("stun:" + (family === 6 ? "[" + address + "]" : address) + port);
      }
      return routes.length ? routes : [urls];
    } catch {
      return [urls];
    } finally {
      clearTimeout(timer);
    }
  }));
  return [...new Set(groups.flat())].map(urls => ({ urls }));
}
