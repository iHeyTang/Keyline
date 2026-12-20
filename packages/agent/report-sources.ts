import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
import type { WorkspaceStore } from "./workspace-store.ts";
import { readTableWorkbook } from "./table-workbook.ts";

type Store = Pick<WorkspaceStore, "getWorkspaceSettingJson" | "setWorkspaceSettingJson" | "deleteWorkspaceSetting" | "getTool">;
type SourceKind = "file" | "folder";
type Grant = { id: string; path: string; orgId: string | null; kind: SourceKind; installedAt: number };

// Preview grants stay in memory. Closing the panel or restarting the app
// discards them even when the tool never received a Cancel action.
type PendingGrant = Grant & { sessionId: string; toolId: string };
const previews = new WeakMap<Store, Map<string, PendingGrant>>();
export function closeReportPreview(store: Store, sessionId: string) {
  const grants = previews.get(store);
  if (grants) for (const item of grants.values()) if (item.sessionId === sessionId) grants.delete(item.id);
}

const key = (toolId: string) => "local_report_sources:" + toolId;
const table = (name: string) => /\.(?:xlsx|csv|tsv|txt)$/i.test(name);
const invalid = () => new Error("本机报表来源未授权或已失效，请重新选择。");
const readGrants = (store: Store, toolId: string) => store.getWorkspaceSettingJson<Grant[]>(key(toolId)) ?? [];

function installed(store: Store, toolId: string) {
  const tool = store.getTool(toolId);
  if (!tool.enabled || !tool.permissions.includes("keyline:sources:read")) throw invalid();
  return tool.createdAt;
}

/** Called from the native picker only. Neither a tool nor a shared rule receives a path. */
export function grantReportSource(store: Store, toolId: string, orgId: string | null, kind: SourceKind, path: string, sessionId: string) {
  const installedAt = installed(store, toolId);
  if ((kind !== "file" && kind !== "folder") || !isAbsolute(path)) throw invalid();
  let stat, canonical;
  try {
    stat = lstatSync(path);
    canonical = realpathSync(path);
  } catch { throw invalid(); }
  if (stat.isSymbolicLink() || (kind === "folder" ? !stat.isDirectory() : !stat.isFile() || !table(path))) {
    throw new Error("请选择本机报表文件（XLSX、CSV、TSV、TXT）或文件夹，不支持快捷方式。");
  }
  const grants = readGrants(store, toolId).filter(g => g.installedAt === installedAt);
  if (grants.length >= 256) throw new Error("已达到本机报表授权上限，请先解除不再使用的来源。");
  const id = randomUUID();
  const pending = previews.get(store) ?? new Map<string, PendingGrant>();
  closeReportPreview(store, sessionId);
  pending.set(id, { id, toolId, sessionId, orgId, kind, path: canonical, installedAt });
  previews.set(store, pending);
  return { id, kind, label: basename(canonical) };
}

function latestReport(folder: string) {
  let latest: { name: string; time: number } | undefined;
  const dir = opendirSync(folder);
  try {
    let entry, count = 0;
    while ((entry = dir.readSync())) {
      if (++count > 5000) throw new Error("目录项目超过 5000 个，请选用仅存放报表的文件夹。");
      const name = entry.name;
      if (!entry.isFile() || !table(name) || /^(?:[.~]|~\$)/.test(name)) continue;
      const info = lstatSync(join(folder, name));
      if (!info.isFile()) continue;
      const time = info.mtimeMs;
      if (!latest || time > latest.time || (time === latest.time && name > latest.name)) latest = { name, time };
    }
  } finally { dir.closeSync(); }
  if (!latest) throw new Error("文件夹里没有可读取的报表。请选择含 XLSX、CSV、TSV 或 TXT 的文件夹。");
  return join(folder, latest.name);
}

function load(grant: Grant) {
  if (grant.path !== realpathSync(grant.path)) throw invalid();
  const path = grant.kind === "file" ? grant.path : latestReport(grant.path);
  const selected = lstatSync(path);
  if (!selected.isFile() || !table(path) || realpathSync(path) !== path) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.dev !== selected.dev || info.ino !== selected.ino || realpathSync(path) !== path) throw invalid();
    const name = basename(path);
    const workbook = extname(path).toLowerCase() === ".xlsx";
    if (!info.size) throw new Error("最新报表为空，待写入完成后再试。");
    if (info.size > (workbook ? 12 : 1) * 1024 * 1024) throw new Error("报表过大，请拆分后再试。XLSX 上限 12 MiB，文本上限 1 MiB。");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const n = readSync(fd, bytes, offset, info.size - offset, null);
      if (!n) break;
      offset += n;
    }
    const end = fstatSync(fd);
    if (offset !== info.size || end.size !== info.size || end.mtimeMs !== info.mtimeMs) {
      throw new Error("报表仍在写入，请稍后重新读取。");
    }
    return { name, bytes, workbook, updatedAt: Math.floor(info.mtimeMs) };
  } finally { closeSync(fd); }
}

export async function accessReportSource(store: Store, toolId: string, orgId: string | null, id: string, mode: "read" | "keep" | "revoke") {
  const grants = readGrants(store, toolId);
  const installedAt = installed(store, toolId);
  const pending = previews.get(store)?.get(id);
  const grant = pending?.toolId === toolId ? pending : grants.find(g => g.id === id);
  if (!grant || grant.orgId !== orgId || grant.installedAt !== installedAt) throw invalid();
  if (mode === "keep") {
    if (pending) {
      const live = grants.filter(g => g.installedAt === installedAt);
      if (live.length >= 256) throw new Error("已达到本机报表授权上限，请先解除不再使用的来源。");
      const { kind, path } = grant;
      store.setWorkspaceSettingJson(key(toolId), [...live, { id, orgId, kind, path, installedAt }]);
      previews.get(store)?.delete(id);
    }
    return { saved: true };
  }
  if (mode === "revoke") {
    if (pending) previews.get(store)?.delete(id);
    else store.setWorkspaceSettingJson(key(toolId), grants.filter(g => g !== grant));
    return { revoked: true };
  }
  let file;
  try { file = load(grant); }
  catch (err) {
    if (err instanceof Error && !("code" in err)) throw err;
    throw new Error("报表已移动、正在同步或无权访问。请检查文件或重新选择来源。");
  }
  const { name, workbook, bytes, updatedAt } = file;
  if (workbook) {
    const sheets = await readTableWorkbook(bytes);
    if (!previews.get(store)?.has(id) && !readGrants(store, toolId).some(g => g.id === id)) throw invalid();
    return { name, updatedAt, sheets };
  }
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("无法读取报表编码，请另存为 UTF-8 后重试。"); }
  if (text.includes("\0")) throw new Error("请选择 UTF-8 文本或 XLSX 工作簿。");
  return { name, updatedAt, text };
}

export function revokeToolReportSources(store: Store, toolId: string) {
  const pending = previews.get(store);
  if (pending) for (const item of pending.values()) if (item.toolId === toolId) pending.delete(item.id);
  store.deleteWorkspaceSetting(key(toolId));
}
