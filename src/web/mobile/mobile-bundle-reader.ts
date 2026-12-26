import { compactMobileBundle, mergeMobileWorkspaceBundle } from "../../shared/mobile-workspace-bundle.ts";

type Summary = { activeOrgId?: string | null; mobileVersion?: string };
type Request = (args: Record<string, unknown>) => Promise<Summary & { mobileBase?: string }>;

/** One base per mounted device. UI-only mutations never modify the rows used by the decoder. */
export function mobileBundleReader<T extends Summary>(request: Request) {
  let current: T | undefined;
  let revision = 0;

  async function load(orgId: string | null, onAuthoritative?: (bundle: T) => void) {
    const ticket = ++revision;
    const base = current?.activeOrgId === orgId ? current : undefined;
    const args = { includeSnapshot: false, conversationPage: true, ...(orgId ? { orgId } : {}) };
    const read = async (mobileVersion?: string) => {
      try {
        return await request({ ...args, mobile: true, ...(mobileVersion ? { mobileVersion } : {}) });
      } catch (error) {
        const response = error as { status?: number; code?: string };
        // A strict older relay may reject new read arguments.
        if (ticket !== revision || (response?.status !== 400 && response?.code !== "VALIDATION_ERROR")) throw error;
        return request(args);
      }
    };
    let wire = await read(base?.mobileVersion);
    if (ticket !== revision) return;
    let next = mergeMobileWorkspaceBundle(base, wire);
    if (!next) {
      wire = await read();
      if (ticket !== revision) return;
      next = mergeMobileWorkspaceBundle(undefined, wire);
      if (!next) throw new Error("Invalid workspace update");
    }
    if (next === base) {
      if (base) onAuthoritative?.(base);
      return;
    }
    // Old hosts can return their full desktop payload. Keep only mobile fields in memory.
    current = (next.mobileVersion ? next : compactMobileBundle(next)) as T;
    onAuthoritative?.(current);
    return current;
  }
  return { load, clear() { revision++; current = undefined; } };
}
