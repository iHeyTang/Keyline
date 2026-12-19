import type { CapabilityResource } from "./capability-types.ts";
import { requireCapability as check } from "./capability-manifest.ts";

const uuid = /(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[\da-f]{32})$/i;

// Only an explicitly declared resource may treat alternate ID spellings as
// equivalent. Never infer an ID (or a trusted origin) from the grant itself.
export function resourceId(value: unknown, resource?: Pick<CapabilityResource, "idFormat" | "hosts">): string {
  check(typeof value === "string" && value.trim(), "请提供资源编号");
  if (!resource?.idFormat) return value;
  let id = value.trim();
  if (id.startsWith("https://")) {
    const url = new URL(id);
    check(!url.username && !url.password && !url.port &&
      resource.hosts?.some(host => url.hostname === host || url.hostname.endsWith("." + host)),
    "资源链接不在插件声明的站点内");
    id = url.pathname.split("/").filter(Boolean).pop()?.match(uuid)?.[0] ?? "";
  }
  check(id && id.match(uuid)?.[0] === id, "资源编号格式无效");
  return id.replaceAll("-", "").toLowerCase();
}
