// Team invite parsing and personal private resource sharing routes (zero-retention: no team file relay).

type Request = <T>(path: string, init?: { method: string; body?: unknown }) => Promise<T>;

function segment(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(value)) {
    throw new Error("无效的团队或资源标识。");
  }
  return value;
}

export function normalizeTeamCode(raw: string): string {
  const text = raw.trim();
  const direct = /^#?([\w-]{1,128})$/.exec(text);
  if (direct) return direct[1].toLowerCase();
  const deep = /^keyline:\/\/join-space\/([\w-]{1,128})\/?(?:[?#].*)?$/i.exec(text);
  if (deep) return deep[1].toLowerCase();
  if (!/^(?:https?:\/\/|\/(?!\/))/i.test(text)) return "";
  try {
    // Extract just the code. Membership requests always go to the configured server.
    const url = new URL(text, "https://keyline.invalid");
    if (url.username || url.password) return "";
    const code = /^\/app\/?$/i.test(url.pathname)
      ? url.searchParams.get("invite")
      : /^\/join\/([\w-]+)\/?$/i.exec(url.pathname)?.[1];
    return code && /^[\w-]{1,128}$/.test(code) ? code.toLowerCase() : "";
  } catch {
    return "";
  }
}

export async function teamFilesRpc(
  method: string,
  args: Record<string, unknown>,
  request: Request,
) {
  if (method === "personal_resource_unshare") {
    if (args.id !== undefined) {
      return request("/v1/marketplace/personal/" + segment(args.id) + "/shares/" + segment(args.spaceId), { method: "DELETE" });
    }
    return request("/v1/spaces/" + segment(args.spaceId) + "/templates/" + segment(args.slug), { method: "DELETE" });
  }
  if (method === "personal_resources") return request("/v1/marketplace/personal");
  if (method.startsWith("personal_resource_")) {
    const resource = "/v1/marketplace/personal/" + segment(args.id);
    if (method === "personal_resource_remove") return request(resource, { method: "DELETE" });
    if (method === "personal_resource_download") return request(resource + "/download?format=json");
    if (method === "personal_resource_share") return request(resource + "/share", {
      method: "POST", body: { spaceId: segment(args.spaceId) },
    });
    throw new Error("未知的资源操作。");
  }
  throw new Error("团队文件中转已下线，请使用共享资源分享伙伴、技能和小工具。");
}
