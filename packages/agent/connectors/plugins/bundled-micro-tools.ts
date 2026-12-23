import type { MicroToolHostMethodSpec } from "../../micro-tool-host-api.ts";
import {
  callPluginMicroToolApi,
  findMicroToolHostApiExtension,
  getDeclaredMicroToolHostApiSpecs,
  observePluginExtensions,
} from "../../plugins/plugin-extensions.ts";

export interface BundledMicroToolServices { [key: string]: any }

export const bundledMicroToolMethods: MicroToolHostMethodSpec[] = [];
observePluginExtensions(() => {
  bundledMicroToolMethods.splice(0, Infinity, ...getDeclaredMicroToolHostApiSpecs());
});

export function bundledMicroToolHandler(method: string) {
  const ext = findMicroToolHostApiExtension(method);
  if (!ext) return undefined;
  return async (m: string, args: Record<string, unknown>) => callPluginMicroToolApi(ext, m, args);
}
