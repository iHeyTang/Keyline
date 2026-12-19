import { feishuMicroTools } from "./feishu-micro-tools.ts";
export {
  feishuMicroToolServices as bundledMicroToolServices,
  type FeishuMicroToolServices as BundledMicroToolServices,
} from "./feishu-micro-tools.ts";

export interface BundledToolHelpers {
  trimmedString(value: unknown, maxLen?: number): string | undefined;
  isPlainObject(value: unknown): value is Record<string, unknown>;
}

// The caller enforces declared permissions, test read-only mode and auditing
// for these methods exactly as for every other micro-tool host API.
const providers = [feishuMicroTools];
export const bundledMicroToolMethods = providers.flatMap(p => p.methods);
export function bundledMicroToolHandler(method: string) {
  return providers.find(p => p.methods.some(m => m.method === method))?.dispatch;
}
