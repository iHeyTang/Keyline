import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { expandHomePath } from "./workspace-backup-v2.ts";

const execFileAsync = promisify(execFile);

export const NUTSTORE_WEBDAV_DEFAULT_URL = "https://dav.jianguoyun.com/dav/";
export const DEFAULT_SYNC_SUBDIR = "KeylineSync";

export type SyncProviderId =
  | "none"
  | "icloud"
  | "nutstore"
  | "dropbox"
  | "self_hosted"
  | "keyline_cloud";

export type SyncTransport = "folder" | "webdav" | "git" | "keyline_cloud";
export type SyncNutstoreTransport = "webdav" | "folder";
export type SyncSelfHostedTransport = "webdav" | "folder" | "git";

export interface SyncRemoteEntry {
  path: string;
  size: number;
  mtimeMs: number;
  etag?: string;
  isDir?: boolean;
}

export interface SyncConnectionTestResult {
  ok: boolean;
  provider: SyncProviderId;
  transport: SyncTransport;
  resolvedLocation: string;
  latencyMs: number;
  writable: boolean;
  deviceCount?: number;
  message: string;
}

export interface SyncStorageDriver {
  readonly provider: SyncProviderId;
  readonly transport: SyncTransport;
  readonly locationLabel: string;
  preparePull?(): Promise<void>;
  finalizePush?(commitSummary?: string): Promise<void>;
  list(prefix?: string): Promise<SyncRemoteEntry[]>;
  read(relPath: string): Promise<Buffer | null>;
  write(relPath: string, data: Buffer): Promise<void>;
  delete(relPath: string): Promise<void>;
  stat(relPath: string): Promise<SyncRemoteEntry | null>;
  testConnection(): Promise<SyncConnectionTestResult>;
}

export interface SyncProviderDetection {
  provider: SyncProviderId;
  available: boolean;
  detected: boolean;
  comingSoon?: boolean;
  suggestedFolderPath?: string;
  suggestedWebdavUrl?: string;
  note: string;
}

export interface SyncEnvironmentDetection {
  platform: string;
  providers: Record<Exclude<SyncProviderId, "none">, SyncProviderDetection>;
}

export function normalizeSyncRelPath(relPath: string): string {
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  if (cleaned.includes("\0") || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`非法同步路径：${relPath}`);
  }
  const parts = cleaned.split("/").filter(Boolean);
  for (const part of parts) {
    if (part === "." || part === "..") {
      throw new Error(`非法同步路径：${relPath}`);
    }
  }
  return parts.join("/");
}

function safeResolveUnderRoot(rootDir: string, relPath: string): string {
  const norm = normalizeSyncRelPath(relPath);
  const absRoot = resolve(rootDir);
  if (!norm) return absRoot;
  const full = resolve(absRoot, ...norm.split("/"));
  if (full !== absRoot && !full.startsWith(absRoot + "/") && !full.startsWith(absRoot + "\\")) {
    throw new Error(`同步路径越界：${relPath}`);
  }
  return full;
}

function shouldSkipLocalEntry(name: string): boolean {
  return (
    name === ".git"
    || name === ".DS_Store"
    || name === "Thumbs.db"
    || name.endsWith(".tmp")
    || name.startsWith(".keyline-probe-")
  );
}

/**
 * Local folder storage driver for iCloud Drive, Dropbox local folder,
 * Nutstore local folder, OneDrive, Syncthing, or custom mounted directories.
 */
export class LocalFolderSyncDriver implements SyncStorageDriver {
  readonly provider: SyncProviderId;
  readonly transport: SyncTransport = "folder";
  readonly rootDir: string;
  readonly locationLabel: string;

  constructor(provider: SyncProviderId, rootDir: string) {
    const expanded = expandHomePath(rootDir);
    if (!expanded) throw new Error("请先配置同步目录路径。");
    this.provider = provider;
    this.rootDir = resolve(expanded);
    this.locationLabel = this.rootDir;
  }

  private ensureRoot() {
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
  }

  async list(prefix = ""): Promise<SyncRemoteEntry[]> {
    const startDir = safeResolveUnderRoot(this.rootDir, prefix);
    if (!existsSync(startDir)) return [];
    const results: SyncRemoteEntry[] = [];
    const normPrefix = normalizeSyncRelPath(prefix);

    const walk = (absDir: string, relBase: string) => {
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (shouldSkipLocalEntry(entry.name)) continue;
        const full = join(absDir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          try {
            const st = statSync(full);
            results.push({
              path: rel,
              size: st.size,
              mtimeMs: st.mtimeMs,
              isDir: false,
            });
          } catch {
            // Skip transient unreadable files (e.g. cloud placeholders mid-download)
          }
        }
      }
    };

    try {
      const rootStat = statSync(startDir);
      if (rootStat.isFile()) {
        return [{ path: normPrefix, size: rootStat.size, mtimeMs: rootStat.mtimeMs, isDir: false }];
      }
    } catch {
      return [];
    }
    walk(startDir, normPrefix);
    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  async read(relPath: string): Promise<Buffer | null> {
    const full = safeResolveUnderRoot(this.rootDir, relPath);
    if (!existsSync(full)) return null;
    try {
      return readFileSync(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    }
  }

  async write(relPath: string, data: Buffer): Promise<void> {
    this.ensureRoot();
    const full = safeResolveUnderRoot(this.rootDir, relPath);
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
    const tmp = `${full}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
    writeFileSync(tmp, data, { mode: 0o600 });
    try {
      renameSync(tmp, full);
    } catch {
      // Cloud-synced folders on Windows/iCloud may lock rename briefly; fallback to direct write.
      try {
        writeFileSync(full, data, { mode: 0o600 });
      } finally {
        rmSync(tmp, { force: true });
      }
    }
  }

  async delete(relPath: string): Promise<void> {
    const full = safeResolveUnderRoot(this.rootDir, relPath);
    if (existsSync(full)) {
      rmSync(full, { force: true });
    }
  }

  async stat(relPath: string): Promise<SyncRemoteEntry | null> {
    const norm = normalizeSyncRelPath(relPath);
    const full = safeResolveUnderRoot(this.rootDir, norm);
    if (!existsSync(full)) return null;
    try {
      const st = statSync(full);
      return {
        path: norm,
        size: st.size,
        mtimeMs: st.mtimeMs,
        isDir: st.isDirectory(),
      };
    } catch {
      return null;
    }
  }

  async testConnection(): Promise<SyncConnectionTestResult> {
    const started = Date.now();
    try {
      this.ensureRoot();
      const probeName = `.keyline-probe-${process.pid}-${randomBytes(4).toString("hex")}`;
      const probePath = join(this.rootDir, probeName);
      const probePayload = `keyline-sync-probe:${started}`;
      writeFileSync(probePath, probePayload, { mode: 0o600 });
      const readBack = readFileSync(probePath, "utf8");
      rmSync(probePath, { force: true });
      if (readBack !== probePayload) {
        throw new Error("读写校验不一致。");
      }
      const files = await this.list("devices");
      const deviceCount = files.filter((f) => /^devices\/[^/]+\/manifest\.json$/.test(f.path)).length;
      return {
        ok: true,
        provider: this.provider,
        transport: "folder",
        resolvedLocation: this.rootDir,
        latencyMs: Date.now() - started,
        writable: true,
        deviceCount,
        message: deviceCount > 0
          ? `同步目录读写正常，发现 ${deviceCount} 台已同步设备。`
          : "同步目录读写正常，尚未同步过其他设备。",
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.provider,
        transport: "folder",
        resolvedLocation: this.rootDir,
        latencyMs: Date.now() - started,
        writable: false,
        message: `同步目录不可访问：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

export interface WebDavDriverOptions {
  provider: SyncProviderId;
  baseUrl: string;
  remotePath?: string;
  username?: string;
  password?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

export function parseWebDavPropfindXml(xml: string): Array<{
  href: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
  etag?: string;
}> {
  const out: Array<{ href: string; isDir: boolean; size: number; mtimeMs: number; etag?: string }> = [];
  const responseRe = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  let match: RegExpExecArray | null;
  while ((match = responseRe.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const hrefMatch = block.match(/<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i);
    if (!hrefMatch) continue;
    const rawHref = decodeXmlEntities((hrefMatch[1] ?? "").trim());
    if (!rawHref) continue;

    const isDir = /<(?:[a-zA-Z0-9_-]+:)?collection\b/i.test(block);
    const lenMatch = block.match(
      /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i,
    );
    const modMatch = block.match(
      /<(?:[a-zA-Z0-9_-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?getlastmodified>/i,
    );
    const etagMatch = block.match(
      /<(?:[a-zA-Z0-9_-]+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?getetag>/i,
    );

    const size = lenMatch ? Math.max(0, Number((lenMatch[1] ?? "").trim()) || 0) : 0;
    const parsedTime = modMatch ? Date.parse((modMatch[1] ?? "").trim()) : NaN;
    const mtimeMs = Number.isFinite(parsedTime) ? parsedTime : 0;
    const etag = etagMatch ? decodeXmlEntities((etagMatch[1] ?? "").trim()).replace(/^W\//, "").replace(/^"|"$/g, "") : undefined;

    out.push({ href: rawHref, isDir, size, mtimeMs, ...(etag ? { etag } : {}) });
  }
  return out;
}

function encodePathSegments(relPath: string): string {
  const norm = normalizeSyncRelPath(relPath);
  if (!norm) return "";
  return norm.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * Pure Node 22 RFC 4918 WebDAV driver.
 * Works out-of-the-box with Nutstore (坚果云), Synology/QNAP NAS, Nextcloud, Alist, Caddy/nginx WebDAV.
 */
export class WebDavSyncDriver implements SyncStorageDriver {
  readonly provider: SyncProviderId;
  readonly transport: SyncTransport = "webdav";
  readonly locationLabel: string;
  private readonly rootUrl: URL;
  private readonly rootPathname: string;
  private readonly authHeader?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly ensuredDirs = new Set<string>();

  constructor(opts: WebDavDriverOptions) {
    const rawBase = opts.baseUrl.trim();
    if (!rawBase) throw new Error("请先填写 WebDAV 服务器地址。");
    let parsed: URL;
    try {
      parsed = new URL(rawBase.endsWith("/") ? rawBase : `${rawBase}/`);
    } catch {
      throw new Error(`WebDAV 地址格式无效：${rawBase}`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("WebDAV 地址必须以 https:// 或 http:// 开头。");
    }
    const sub = normalizeSyncRelPath(opts.remotePath ?? DEFAULT_SYNC_SUBDIR);
    const combinedPath = `${parsed.pathname.replace(/\/+$/, "")}${sub ? `/${encodePathSegments(sub)}` : ""}/`;
    parsed.pathname = combinedPath;
    this.provider = opts.provider;
    this.rootUrl = parsed;
    this.rootPathname = decodeURIComponent(parsed.pathname).replace(/\/+$/, "");
    this.locationLabel = `${parsed.origin}${this.rootPathname}`;
    if (opts.username || opts.password) {
      const token = Buffer.from(`${opts.username ?? ""}:${opts.password ?? ""}`, "utf8").toString("base64");
      this.authHeader = `Basic ${token}`;
    }
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 25_000;
  }

  private urlFor(relPath: string, asDir = false): string {
    const encoded = encodePathSegments(relPath);
    const base = this.rootUrl.toString().replace(/\/+$/, "");
    if (!encoded) return `${base}/`;
    return asDir ? `${base}/${encoded}/` : `${base}/${encoded}`;
  }

  private async request(
    method: string,
    url: string,
    init?: { headers?: Record<string, string>; body?: BodyInit | null },
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        ...(this.authHeader ? { Authorization: this.authHeader } : {}),
        ...(init?.headers ?? {}),
      };
      return await this.fetchImpl(url, {
        method,
        headers,
        body: init?.body ?? undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        throw new Error("WebDAV 请求超时，请检查网络或服务器地址。");
      }
      throw new Error(`WebDAV 连接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private formatHttpError(status: number, action: string): Error {
    if (status === 401 || status === 403) {
      const hint = this.provider === "nutstore"
        ? "坚果云请使用注册邮箱 + 安全选项中生成的「应用专用密码」（非登录密码）。"
        : "请检查 WebDAV 用户名、密码及目标目录写权限。";
      return new Error(`WebDAV 认证失败（HTTP ${status}）：${hint}`);
    }
    if (status === 429 || status === 503) {
      return new Error(`WebDAV 服务限流或暂时繁忙（HTTP ${status}），请稍后重试。`);
    }
    return new Error(`WebDAV ${action}失败（HTTP ${status}）。`);
  }

  private async ensureDir(relDir: string): Promise<void> {
    const norm = normalizeSyncRelPath(relDir);
    if (this.ensuredDirs.has(norm)) return;

    const parts = norm ? norm.split("/") : [];
    // Ensure sync root itself first, then walk nested segments
    const targets: string[] = [""];
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      targets.push(acc);
    }

    for (const dir of targets) {
      if (this.ensuredDirs.has(dir)) continue;
      const res = await this.request("MKCOL", this.urlFor(dir, true));
      // 201 Created, 405 Method Not Allowed (already exists), 200/204/301 OK
      if (res.status === 201 || res.status === 405 || res.status === 200 || res.status === 204 || res.status === 301) {
        this.ensuredDirs.add(dir);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw this.formatHttpError(res.status, "创建目录");
      }
      // Some WebDAV servers return 409 if an ancestor is missing or already exists; verify via PROPFIND Depth:0
      const check = await this.request("PROPFIND", this.urlFor(dir, true), {
        headers: { Depth: "0" },
      });
      if (check.status === 207 || check.status === 200) {
        this.ensuredDirs.add(dir);
        continue;
      }
      throw this.formatHttpError(res.status, `创建目录 ${dir || "/"}`);
    }
  }

  private hrefToRelPath(href: string): string | null {
    let pathname: string;
    try {
      if (href.startsWith("http://") || href.startsWith("https://")) {
        pathname = decodeURIComponent(new URL(href).pathname);
      } else {
        pathname = decodeURIComponent(href);
      }
    } catch {
      return null;
    }
    const clean = pathname.replace(/\/+$/, "");
    if (clean === this.rootPathname) return "";
    const prefix = `${this.rootPathname}/`;
    if (!clean.startsWith(prefix)) return null;
    const rel = clean.slice(prefix.length);
    try {
      return normalizeSyncRelPath(rel);
    } catch {
      return null;
    }
  }

  async list(prefix = ""): Promise<SyncRemoteEntry[]> {
    const normPrefix = normalizeSyncRelPath(prefix);
    const out: SyncRemoteEntry[] = [];
    const visited = new Set<string>();
    const queue: string[] = [normPrefix];

    const propfindBody =
      '<?xml version="1.0" encoding="utf-8"?>'
      + '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>';

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const res = await this.request("PROPFIND", this.urlFor(current, true), {
        headers: {
          Depth: "1",
          "Content-Type": "application/xml; charset=utf-8",
        },
        body: propfindBody,
      });

      if (res.status === 404) {
        if (current === normPrefix) return [];
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw this.formatHttpError(res.status, "列举目录");
      }
      if (res.status !== 207 && res.status !== 200) {
        throw this.formatHttpError(res.status, "列举目录");
      }

      const xml = await res.text();
      const parsed = parseWebDavPropfindXml(xml);
      for (const item of parsed) {
        const rel = this.hrefToRelPath(item.href);
        if (rel === null || rel === current) continue;
        const baseName = rel.split("/").pop() ?? "";
        if (shouldSkipLocalEntry(baseName)) continue;
        if (item.isDir) {
          if (!visited.has(rel)) queue.push(rel);
        } else {
          out.push({
            path: rel,
            size: item.size,
            mtimeMs: item.mtimeMs,
            ...(item.etag ? { etag: item.etag } : {}),
            isDir: false,
          });
        }
      }
    }

    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async read(relPath: string): Promise<Buffer | null> {
    const res = await this.request("GET", this.urlFor(relPath, false));
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) {
      throw this.formatHttpError(res.status, "读取文件");
    }
    if (!res.ok) {
      throw this.formatHttpError(res.status, `读取 ${relPath}`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  async write(relPath: string, data: Buffer): Promise<void> {
    const norm = normalizeSyncRelPath(relPath);
    const slashIdx = norm.lastIndexOf("/");
    const parentDir = slashIdx > 0 ? norm.slice(0, slashIdx) : "";
    await this.ensureDir(parentDir);

    const res = await this.request("PUT", this.urlFor(norm, false), {
      headers: {
        "Content-Type": norm.endsWith(".json") ? "application/json; charset=utf-8" : "application/octet-stream",
      },
      body: new Uint8Array(data),
    });
    if (res.status === 401 || res.status === 403) {
      throw this.formatHttpError(res.status, "写入文件");
    }
    if (!res.ok && res.status !== 201 && res.status !== 204) {
      throw this.formatHttpError(res.status, `写入 ${norm}`);
    }
  }

  async delete(relPath: string): Promise<void> {
    const norm = normalizeSyncRelPath(relPath);
    const res = await this.request("DELETE", this.urlFor(norm, false));
    if (res.status === 404) return;
    if (res.status === 401 || res.status === 403) {
      throw this.formatHttpError(res.status, "删除文件");
    }
    if (!res.ok && res.status !== 204) {
      throw this.formatHttpError(res.status, `删除 ${norm}`);
    }
  }

  async stat(relPath: string): Promise<SyncRemoteEntry | null> {
    const norm = normalizeSyncRelPath(relPath);
    const res = await this.request("HEAD", this.urlFor(norm, false));
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) {
      throw this.formatHttpError(res.status, "查询文件信息");
    }
    if (!res.ok) return null;
    const len = Number(res.headers.get("content-length") ?? "0") || 0;
    const mod = Date.parse(res.headers.get("last-modified") ?? "");
    const etag = (res.headers.get("etag") ?? "").replace(/^W\//, "").replace(/^"|"$/g, "") || undefined;
    return {
      path: norm,
      size: len,
      mtimeMs: Number.isFinite(mod) ? mod : 0,
      ...(etag ? { etag } : {}),
      isDir: false,
    };
  }

  async testConnection(): Promise<SyncConnectionTestResult> {
    const started = Date.now();
    try {
      await this.ensureDir("");
      const probe = `.keyline-probe-${process.pid}-${randomBytes(4).toString("hex")}`;
      const payload = Buffer.from(`keyline-webdav-probe:${started}`, "utf8");
      await this.write(probe, payload);
      const readBack = await this.read(probe);
      await this.delete(probe);
      if (!readBack || readBack.toString("utf8") !== payload.toString("utf8")) {
        throw new Error("WebDAV 读写校验失败。");
      }
      const files = await this.list("devices");
      const deviceCount = files.filter((f) => /^devices\/[^/]+\/manifest\.json$/.test(f.path)).length;
      return {
        ok: true,
        provider: this.provider,
        transport: "webdav",
        resolvedLocation: this.locationLabel,
        latencyMs: Date.now() - started,
        writable: true,
        deviceCount,
        message: deviceCount > 0
          ? `WebDAV 连接与读写正常，发现 ${deviceCount} 台已同步设备。`
          : "WebDAV 连接与读写正常，可以开始同步。",
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.provider,
        transport: "webdav",
        resolvedLocation: this.locationLabel,
        latencyMs: Date.now() - started,
        writable: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

async function runGitCommand(cwd: string, args: string[], timeoutMs = 45_000): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync("git", args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/**
 * Private Git repository driver.
 * Because each device only writes under `devices/<deviceId>/`, rebase/merge
 * across devices is naturally conflict-free.
 */
export class GitSyncDriver implements SyncStorageDriver {
  readonly provider: SyncProviderId;
  readonly transport: SyncTransport = "git";
  readonly locationLabel: string;
  readonly repoDir: string;
  readonly remoteUrl?: string;
  readonly branch: string;
  private readonly local: LocalFolderSyncDriver;

  constructor(opts: { provider?: SyncProviderId; repoDir: string; remoteUrl?: string; branch?: string }) {
    const expanded = expandHomePath(opts.repoDir);
    if (!expanded) throw new Error("请先配置本地私有 Git 同步仓库目录。");
    this.provider = opts.provider ?? "self_hosted";
    this.repoDir = resolve(expanded);
    this.remoteUrl = opts.remoteUrl?.trim() || undefined;
    this.branch = opts.branch?.trim() || "main";
    this.locationLabel = this.remoteUrl ? `${this.repoDir} (${this.remoteUrl})` : this.repoDir;
    this.local = new LocalFolderSyncDriver(this.provider, this.repoDir);
  }

  private async ensureGitRepo(): Promise<void> {
    mkdirSync(this.repoDir, { recursive: true, mode: 0o700 });
    if (!existsSync(join(this.repoDir, ".git"))) {
      await runGitCommand(this.repoDir, ["init", "-b", this.branch]);
      if (this.remoteUrl) {
        await runGitCommand(this.repoDir, ["remote", "add", "origin", this.remoteUrl]);
      }
    } else if (this.remoteUrl) {
      try {
        await runGitCommand(this.repoDir, ["remote", "set-url", "origin", this.remoteUrl]);
      } catch {
        await runGitCommand(this.repoDir, ["remote", "add", "origin", this.remoteUrl]);
      }
    }
  }

  async preparePull(): Promise<void> {
    await this.ensureGitRepo();
    if (!this.remoteUrl) return;
    try {
      await runGitCommand(this.repoDir, ["fetch", "origin", this.branch]);
    } catch {
      // Remote branch may not exist yet on initial push
      return;
    }
    // Check whether FETCH_HEAD exists
    try {
      await runGitCommand(this.repoDir, ["rev-parse", "--verify", `origin/${this.branch}`]);
    } catch {
      return;
    }
    // Check if local repo has any commit yet
    let hasLocalHead = true;
    try {
      await runGitCommand(this.repoDir, ["rev-parse", "--verify", "HEAD"]);
    } catch {
      hasLocalHead = false;
    }
    if (!hasLocalHead) {
      await runGitCommand(this.repoDir, ["checkout", "-B", this.branch, `origin/${this.branch}`]);
      return;
    }
    // Try fast-forward first, then rebase (clean for per-device sharded dirs), then merge fallback
    try {
      await runGitCommand(this.repoDir, ["merge", "--ff-only", `origin/${this.branch}`]);
      return;
    } catch {
      // Diverged histories
    }
    try {
      await runGitCommand(this.repoDir, ["pull", "--rebase", "--autostash", "origin", this.branch]);
      return;
    } catch {
      try {
        await runGitCommand(this.repoDir, ["rebase", "--abort"]);
      } catch { /* ignore */ }
    }
    try {
      await runGitCommand(this.repoDir, [
        "-c", "user.name=Keyline Sync",
        "-c", "user.email=sync@keyline.local",
        "merge", "--allow-unrelated-histories", "-X", "ours",
        "-m", "keyline sync merge",
        `origin/${this.branch}`,
      ]);
    } catch {
      try {
        await runGitCommand(this.repoDir, ["merge", "--abort"]);
      } catch { /* ignore */ }
    }
  }

  async finalizePush(commitSummary?: string): Promise<void> {
    await this.ensureGitRepo();
    writeFileSync(
      join(this.repoDir, ".gitignore"),
      "*.sqlite*\n.DS_Store\nThumbs.db\n*.tmp\n.keyline-probe-*\n",
      { mode: 0o600 },
    );
    await runGitCommand(this.repoDir, ["add", "-A"]);
    const status = await runGitCommand(this.repoDir, ["status", "--porcelain"]);
    if (status.stdout.trim()) {
      const msg = commitSummary?.trim() || `keyline sync ${new Date().toISOString()}`;
      await runGitCommand(this.repoDir, [
        "-c", "user.name=Keyline Sync",
        "-c", "user.email=sync@keyline.local",
        "commit", "-m", msg,
      ]);
    }
    if (!this.remoteUrl) return;
    try {
      await runGitCommand(this.repoDir, ["push", "-u", "origin", this.branch]);
    } catch {
      // Retry once after rebasing remote changes (e.g. concurrent push from another device)
      await this.preparePull();
      await runGitCommand(this.repoDir, ["push", "-u", "origin", this.branch]);
    }
  }

  list(prefix?: string): Promise<SyncRemoteEntry[]> {
    return this.local.list(prefix);
  }

  read(relPath: string): Promise<Buffer | null> {
    return this.local.read(relPath);
  }

  write(relPath: string, data: Buffer): Promise<void> {
    return this.local.write(relPath, data);
  }

  delete(relPath: string): Promise<void> {
    return this.local.delete(relPath);
  }

  stat(relPath: string): Promise<SyncRemoteEntry | null> {
    return this.local.stat(relPath);
  }

  async testConnection(): Promise<SyncConnectionTestResult> {
    const started = Date.now();
    try {
      await this.ensureGitRepo();
      const localCheck = await this.local.testConnection();
      if (!localCheck.ok) {
        return { ...localCheck, transport: "git", resolvedLocation: this.locationLabel };
      }
      if (this.remoteUrl) {
        await runGitCommand(this.repoDir, ["ls-remote", "--heads", this.remoteUrl], 15_000);
      }
      return {
        ok: true,
        provider: this.provider,
        transport: "git",
        resolvedLocation: this.locationLabel,
        latencyMs: Date.now() - started,
        writable: true,
        deviceCount: localCheck.deviceCount,
        message: this.remoteUrl
          ? "本地 Git 仓库与远端连接均正常。"
          : "本地 Git 仓库读写正常（未配置远端地址，仅本地提交历史）。",
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.provider,
        transport: "git",
        resolvedLocation: this.locationLabel,
        latencyMs: Date.now() - started,
        writable: false,
        message: `Git 同步检查失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

export interface KeylineCloudDriverTransport {
  readonly serverUrl: string;
  readonly deviceId: string;
  isSignedIn(): boolean;
  authenticatedJson<T>(
    path: string,
    init?: { method?: string; headers?: Record<string, string>; body?: unknown },
  ): Promise<T>;
  fetchImpl?: typeof fetch;
}

const CLOUD_INLINE_PUSH_LIMIT_BYTES = 131_072;

/**
 * First-class Official Keyline Cloud driver implementing the unified `SyncStorageDriver` contract.
 * Uses Keyline-Cloud incremental push/pull APIs, SHA-256 content-hash deduplication,
 * and S3-compatible presigned URLs for payloads larger than 128 KB.
 */
export class KeylineCloudSyncDriver implements SyncStorageDriver {
  readonly provider: SyncProviderId = "keyline_cloud";
  readonly transport: SyncTransport = "keyline_cloud";
  readonly locationLabel: string;
  private readonly cloud?: KeylineCloudDriverTransport;
  private readonly serverUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts?: { serverUrl?: string; cloud?: KeylineCloudDriverTransport; fetchImpl?: typeof fetch }) {
    this.cloud = opts?.cloud;
    const rawUrl = (opts?.cloud?.serverUrl || opts?.serverUrl || "https://keyline.iheytang.com").trim().replace(/\/+$/, "");
    this.serverUrl = rawUrl === "https://cloud.keyline.ai" ? "https://keyline.iheytang.com" : rawUrl;
    this.locationLabel = this.serverUrl;
    this.fetchImpl = opts?.cloud?.fetchImpl ?? opts?.fetchImpl ?? fetch;
  }

  private requireCloud(): KeylineCloudDriverTransport {
    if (!this.cloud || !this.cloud.isSignedIn()) {
      throw new Error("请先登录 Keyline 官方云账号后再使用官方云同步。");
    }
    return this.cloud;
  }

  async list(prefix = ""): Promise<SyncRemoteEntry[]> {
    const cloud = this.requireCloud();
    const norm = normalizeSyncRelPath(prefix);
    const qs = norm ? `?prefix=${encodeURIComponent(norm)}` : "";
    const res = await cloud.authenticatedJson<{
      ok: boolean;
      entries: Array<{ path: string; size: number; mtimeMs: number; etag?: string }>;
    }>(`/v1/sync/list${qs}`, { method: "GET" });
    return (res.entries ?? []).map((e) => ({
      path: e.path,
      size: Number(e.size) || 0,
      mtimeMs: Number(e.mtimeMs) || 0,
      ...(e.etag ? { etag: e.etag } : {}),
      isDir: false,
    }));
  }

  async read(relPath: string): Promise<Buffer | null> {
    const cloud = this.requireCloud();
    const norm = normalizeSyncRelPath(relPath);
    try {
      const res = await cloud.authenticatedJson<{
        ok: boolean;
        inlineBase64?: string;
        downloadUrl?: string;
      }>("/v1/sync/presign-download", {
        method: "POST",
        body: { path: norm },
      });
      if (typeof res.inlineBase64 === "string") {
        return Buffer.from(res.inlineBase64, "base64");
      }
      if (res.downloadUrl) {
        const dl = await this.fetchImpl(res.downloadUrl, { method: "GET" });
        if (dl.status === 404) return null;
        if (!dl.ok) {
          throw new Error(`下载云端对象失败（HTTP ${dl.status}）：${norm}`);
        }
        return Buffer.from(await dl.arrayBuffer());
      }
      return null;
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode;
      if (status === 404) return null;
      throw err;
    }
  }

  async write(relPath: string, data: Buffer): Promise<void> {
    const cloud = this.requireCloud();
    const norm = normalizeSyncRelPath(relPath);
    const sha256 = createHash("sha256").update(data).digest("hex");

    if (data.byteLength <= CLOUD_INLINE_PUSH_LIMIT_BYTES) {
      await cloud.authenticatedJson("/v1/sync/push", {
        method: "POST",
        body: {
          deviceId: cloud.deviceId,
          items: [
            {
              path: norm,
              deviceId: cloud.deviceId,
              entityType: norm.startsWith("devices/") && norm.includes("/threads/") ? "thread" : "blob",
              entityId: norm,
              op: "upsert",
              sha256,
              sizeBytes: data.byteLength,
              contentBase64: data.toString("base64"),
            },
          ],
        },
      });
      return;
    }

    const presigned = await cloud.authenticatedJson<{
      ok: boolean;
      alreadyExists: boolean;
      objectKey: string;
      uploadUrl?: string;
      headers?: Record<string, string>;
    }>("/v1/sync/presign-upload", {
      method: "POST",
      body: {
        sha256,
        sizeBytes: data.byteLength,
        contentType: norm.endsWith(".json") ? "application/json" : "application/octet-stream",
      },
    });

    if (!presigned.alreadyExists && presigned.uploadUrl) {
      const putRes = await this.fetchImpl(presigned.uploadUrl, {
        method: "PUT",
        headers: {
          "content-type": norm.endsWith(".json") ? "application/json" : "application/octet-stream",
          ...(presigned.headers ?? {}),
        },
        body: new Uint8Array(data),
      });
      if (!putRes.ok) {
        throw new Error(`上传云端大对象失败（HTTP ${putRes.status}）：${norm}`);
      }
    }

    await cloud.authenticatedJson("/v1/sync/push", {
      method: "POST",
      body: {
        deviceId: cloud.deviceId,
        items: [
          {
            path: norm,
            deviceId: cloud.deviceId,
            entityType: norm.startsWith("devices/") && norm.includes("/threads/") ? "thread" : "blob",
            entityId: norm,
            op: "upsert",
            sha256,
            sizeBytes: data.byteLength,
            objectKey: presigned.objectKey,
          },
        ],
      },
    });
  }

  async delete(relPath: string): Promise<void> {
    const cloud = this.requireCloud();
    const norm = normalizeSyncRelPath(relPath);
    await cloud.authenticatedJson("/v1/sync/push", {
      method: "POST",
      body: {
        deviceId: cloud.deviceId,
        items: [{ path: norm, op: "delete" }],
      },
    });
  }

  async stat(relPath: string): Promise<SyncRemoteEntry | null> {
    const cloud = this.requireCloud();
    const norm = normalizeSyncRelPath(relPath);
    try {
      const res = await cloud.authenticatedJson<{
        ok: boolean;
        entry: { path: string; size: number; mtimeMs: number; etag?: string };
      }>(`/v1/sync/stat?path=${encodeURIComponent(norm)}`, { method: "GET" });
      if (!res.entry) return null;
      return {
        path: res.entry.path,
        size: Number(res.entry.size) || 0,
        mtimeMs: Number(res.entry.mtimeMs) || 0,
        ...(res.entry.etag ? { etag: res.entry.etag } : {}),
        isDir: false,
      };
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode;
      if (status === 404) return null;
      throw err;
    }
  }

  async testConnection(): Promise<SyncConnectionTestResult> {
    const started = Date.now();
    if (!this.cloud || !this.cloud.isSignedIn()) {
      return {
        ok: false,
        provider: "keyline_cloud",
        transport: "keyline_cloud",
        resolvedLocation: this.locationLabel,
        latencyMs: Date.now() - started,
        writable: false,
        message: "请先登录 Keyline 官方云账号后再开启云同步。",
      };
    }
    try {
      const [me, devs] = await Promise.all([
        this.cloud.authenticatedJson<{ ok: boolean; user: { email: string; region: string } }>("/v1/auth/me", { method: "GET" }),
        this.cloud.authenticatedJson<{ ok: boolean; devices: Array<{ deviceId: string; online: boolean }> }>("/v1/devices", { method: "GET" }),
      ]);
      const count = Array.isArray(devs.devices) ? devs.devices.length : 1;
      return {
        ok: true,
        provider: "keyline_cloud",
        transport: "keyline_cloud",
        resolvedLocation: `${this.serverUrl} (${me.user.region})`,
        latencyMs: Date.now() - started,
        writable: true,
        deviceCount: count,
        message: `Keyline 官方云连接正常（账号 ${me.user.email}，区域 ${me.user.region}，共 ${count} 台设备）。`,
      };
    } catch (err) {
      return {
        ok: false,
        provider: "keyline_cloud",
        transport: "keyline_cloud",
        resolvedLocation: this.locationLabel,
        latencyMs: Date.now() - started,
        writable: false,
        message: `Keyline 官方云连接检查失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/** Backwards-compatible export alias. */
export class KeylineCloudReservedDriver extends KeylineCloudSyncDriver {
  constructor(serverUrl?: string) {
    super({ serverUrl });
  }
}

function detectDropboxRoot(home: string): string | undefined {
  // 1. Official Dropbox info.json (macOS / Linux / Windows)
  const infoCandidates = [
    join(home, ".dropbox", "info.json"),
    join(home, "AppData", "Local", "Dropbox", "info.json"),
    join(home, "AppData", "Roaming", "Dropbox", "info.json"),
  ];
  for (const infoFile of infoCandidates) {
    if (!existsSync(infoFile)) continue;
    try {
      const parsed = JSON.parse(readFileSync(infoFile, "utf8")) as {
        personal?: { path?: string };
        business?: { path?: string };
      };
      const p = parsed.personal?.path || parsed.business?.path;
      if (p && existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  // 2. Standard directories
  const stdCandidates = [
    join(home, "Dropbox"),
    join(home, "Library", "CloudStorage", "Dropbox"),
  ];
  for (const dir of stdCandidates) {
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

function detectICloudRoot(home: string, platform: string): string | undefined {
  const candidates = platform === "darwin"
    ? [join(home, "Library", "Mobile Documents", "com~apple~CloudDocs")]
    : [join(home, "iCloudDrive"), join(home, "iCloud Drive")];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

function detectNutstoreLocalRoot(home: string): string | undefined {
  const candidates = [
    join(home, "Nutstore Files"),
    join(home, "坚果云"),
    join(home, "Documents", "Nutstore Files"),
    join(home, "Documents", "坚果云"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

function detectOneDriveLocalRoot(home: string): string | undefined {
  const candidates = [
    join(home, "OneDrive"),
    join(home, "Library", "CloudStorage", "OneDrive-Personal"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

export function detectSyncProviderEnvironments(
  home = homedir(),
  platform: string = process.platform,
): SyncEnvironmentDetection {
  const icloudRoot = detectICloudRoot(home, platform);
  const dropboxRoot = detectDropboxRoot(home);
  const nutstoreRoot = detectNutstoreLocalRoot(home);
  const oneDriveRoot = detectOneDriveLocalRoot(home);

  return {
    platform,
    providers: {
      icloud: {
        provider: "icloud",
        available: true,
        detected: Boolean(icloudRoot),
        suggestedFolderPath: icloudRoot
          ? join(icloudRoot, DEFAULT_SYNC_SUBDIR)
          : (platform === "darwin"
            ? `~/Library/Mobile Documents/com~apple~CloudDocs/${DEFAULT_SYNC_SUBDIR}`
            : `~/iCloudDrive/${DEFAULT_SYNC_SUBDIR}`),
        note: icloudRoot
          ? "已检测到本机 iCloud Drive，可一键开启同步。"
          : (platform === "darwin"
            ? "未检测到 iCloud Drive，请在系统设置中开启 iCloud 云盘，或手动指定目录。"
            : "Windows 需安装 iCloud for Windows，或改用坚果云 WebDAV。"),
      },
      nutstore: {
        provider: "nutstore",
        available: true,
        detected: true,
        suggestedWebdavUrl: NUTSTORE_WEBDAV_DEFAULT_URL,
        ...(nutstoreRoot ? { suggestedFolderPath: join(nutstoreRoot, DEFAULT_SYNC_SUBDIR) } : {}),
        note: "推荐使用 WebDAV 直连（免装客户端，Mac / Windows 通用），也支持本机坚果云目录。",
      },
      dropbox: {
        provider: "dropbox",
        available: true,
        detected: Boolean(dropboxRoot),
        suggestedFolderPath: dropboxRoot ? join(dropboxRoot, DEFAULT_SYNC_SUBDIR) : `~/Dropbox/${DEFAULT_SYNC_SUBDIR}`,
        note: dropboxRoot
          ? "已检测到本机 Dropbox 同步目录，可一键开启。"
          : "未检测到 Dropbox 客户端目录，安装后可自动识别或手动选择同步文件夹。",
      },
      self_hosted: {
        provider: "self_hosted",
        available: true,
        detected: true,
        ...(oneDriveRoot ? { suggestedFolderPath: join(oneDriveRoot, DEFAULT_SYNC_SUBDIR) } : {}),
        note: "支持群晖/威联通 NAS、Nextcloud、Alist 等通用 WebDAV、任意自定义同步目录（OneDrive / Syncthing）或私有 Git 仓库。",
      },
      keyline_cloud: {
        provider: "keyline_cloud",
        available: true,
        detected: true,
        comingSoon: false,
        note: "Keyline 官方云同步与加密 WebSocket 实时协同（支持自定义 Server URL、跨设备同事工位与异机审批），可从任意自带云盘无损切换。",
      },
    },
  };
}

export interface CreateSyncDriverConfig {
  provider: SyncProviderId;
  syncMode?: "none" | "folder" | "git";
  syncFolderPath?: string;
  nutstoreTransport?: SyncNutstoreTransport;
  selfHostedTransport?: SyncSelfHostedTransport;
  webdavUrl?: string;
  webdavRemotePath?: string;
  webdavUsername?: string;
  webdavPassword?: string;
  gitRepoDir?: string;
  gitRemoteUrl?: string;
  gitBranch?: string;
  cloudServerUrl?: string;
  cloudTransport?: KeylineCloudDriverTransport;
  fetchImpl?: typeof fetch;
}

export function createSyncStorageDriver(cfg: CreateSyncDriverConfig): SyncStorageDriver {
  if (cfg.provider === "none") {
    throw new Error("跨设备同步当前未开启，请先选择同步云盘。");
  }
  if (cfg.provider === "keyline_cloud") {
    return new KeylineCloudSyncDriver({
      serverUrl: cfg.cloudServerUrl,
      cloud: cfg.cloudTransport,
      fetchImpl: cfg.fetchImpl,
    });
  }
  if (cfg.provider === "icloud" || cfg.provider === "dropbox") {
    const dir = cfg.syncFolderPath?.trim();
    if (!dir) {
      throw new Error(cfg.provider === "icloud" ? "请先确认 iCloud 同步目录。" : "请先选择 Dropbox 同步目录。");
    }
    return new LocalFolderSyncDriver(cfg.provider, dir);
  }
  if (cfg.provider === "nutstore") {
    const transport = cfg.nutstoreTransport === "folder" ? "folder" : "webdav";
    if (transport === "folder") {
      if (!cfg.syncFolderPath?.trim()) throw new Error("请先选择坚果云同步目录。");
      return new LocalFolderSyncDriver("nutstore", cfg.syncFolderPath);
    }
    return new WebDavSyncDriver({
      provider: "nutstore",
      baseUrl: cfg.webdavUrl?.trim() || NUTSTORE_WEBDAV_DEFAULT_URL,
      remotePath: cfg.webdavRemotePath?.trim() || DEFAULT_SYNC_SUBDIR,
      username: cfg.webdavUsername?.trim(),
      password: cfg.webdavPassword,
      fetchImpl: cfg.fetchImpl,
    });
  }
  // self_hosted
  const transport = cfg.selfHostedTransport
    ?? (cfg.syncMode === "git" ? "git" : cfg.syncMode === "folder" ? "folder" : "webdav");
  if (transport === "git") {
    if (!cfg.gitRepoDir?.trim()) throw new Error("请先配置本地私有 Git 同步仓库目录。");
    return new GitSyncDriver({
      provider: "self_hosted",
      repoDir: cfg.gitRepoDir,
      remoteUrl: cfg.gitRemoteUrl,
      branch: cfg.gitBranch,
    });
  }
  if (transport === "folder") {
    if (!cfg.syncFolderPath?.trim()) throw new Error("请先选择自建/自定义同步目录。");
    return new LocalFolderSyncDriver("self_hosted", cfg.syncFolderPath);
  }
  return new WebDavSyncDriver({
    provider: "self_hosted",
    baseUrl: cfg.webdavUrl?.trim() || "",
    remotePath: cfg.webdavRemotePath?.trim() || DEFAULT_SYNC_SUBDIR,
    username: cfg.webdavUsername?.trim(),
    password: cfg.webdavPassword,
    fetchImpl: cfg.fetchImpl,
  });
}
