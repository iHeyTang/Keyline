// Shared by the desktop daemon and the signed-in browser. Never fall back to
// personal relay endpoints, even when the server predates team_relay.v1.
export const TEAM_FILE_MAX = 32 * 1024 * 1024; // fits the 48 MiB native RPC envelope

export type TeamFile = {
  attachmentId: string;
  filename: string;
  sizeBytes: number;
  mimeType: string;
  uploaderId: string;
  uploaderName: string;
  createdAt: number;
  expiresAt: number;
  canDelete: boolean;
};

export type TeamFiles = {
  teamStorageMB: number;
  teamUsedBytes: number;
  teamRetentionDays: number;
  maxFileBytes: number;
  items: TeamFile[];
  total: number;
  page: number;
  pageSize: number;
};

type Request = <T>(path: string, init?: { method: string; body?: unknown }) => Promise<T>;
type UploadTicket = { uploadUrl: string; headers?: Record<string, string>; attachmentId: string };

function segment(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(value)) {
    throw new Error("无效的团队或文件标识。");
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

function checkSignedUrl(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("无效的团队文件中转地址。");
  }
}

export async function teamFilesRpc(
  method: string,
  args: Record<string, unknown>,
  request: Request,
  readFile: () => Blob,
  put: typeof fetch = fetch,
) {
  const base = "/v1/spaces/" + segment(args.spaceId) + "/attachments";
  if (method === "team_files") {
    const page = Number(args.page);
    const current = Number.isSafeInteger(page) && page > 0 && page <= 1e8 ? page : 1;
    return request<TeamFiles>(base + "?page=" + current + "&pageSize=30");
  }
  if (method === "team_file_upload") {
    const file = readFile();
    if (!file.size || file.size > TEAM_FILE_MAX) throw new Error("请选择非空且不超过 32 MiB 的文件。");
    const mimeType = file.type || "application/octet-stream";
    const signed = await request<UploadTicket>(base + "/presign-upload", {
      method: "POST",
      body: { filename: args.filename, mimeType, sizeBytes: file.size },
    });
    const item = base + "/" + segment(signed.attachmentId);
    try {
      checkSignedUrl(signed.uploadUrl);
      // Use exactly one Content-Type regardless of the casing in signed headers.
      const headers = new Headers(signed.headers);
      if (!headers.has("content-type")) headers.set("content-type", mimeType);
      const result = await put(signed.uploadUrl, {
        method: "PUT",
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        body: file,
        headers,
        signal: AbortSignal.timeout(90_000),
      });
      if (!result.ok) throw new Error("上传失败 (HTTP " + result.status + ")");
    } catch (err) {
      try {
        await request(item, { method: "DELETE" });
      } catch {
        // An account change can prevent cancellation. The server expires the hold.
      }
      throw err;
    }
    // A lost completion response may already have committed. Don't delete it.
    return request(item + "/complete", { method: "POST", body: {} });
  }
  const item = base + "/" + segment(args.attachmentId);
  if (method === "team_file_download") {
    const signed = await request<{ downloadUrl: string }>(item + "/presign-download", { method: "POST", body: {} });
    checkSignedUrl(signed.downloadUrl);
    return signed;
  }
  if (method === "team_file_remove") return request(item, { method: "DELETE" });
  throw new Error("未知的团队文件操作。");
}
