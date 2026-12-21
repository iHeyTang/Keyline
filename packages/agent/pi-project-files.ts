import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { McpToolDescriptor } from "./mcp/types.ts";

const path = { type: "string", description: "工作区内的相对路径，用 / 分隔。" };
const offset = { type: "integer", minimum: 0 };
export const projectFileTools: McpToolDescriptor[] = [{
  name: "project_list_files", description: "列出本次修复工作区的子目录和文件。省略 path 从根目录开始，offset 分页。",
  inputSchema: { type: "object", additionalProperties: false, properties: { path, offset } },
}, {
  name: "project_read_file", description: "读取修复工作区的 UTF-8 文本与 hash，offset 按字符分页。",
  inputSchema: { type: "object", additionalProperties: false, properties: { path, offset }, required: ["path"] },
}, {
  name: "project_write_file", description: "写入修复工作区的完整 UTF-8 文本。修改已有文件前先读取，传 expectedHash 防止覆盖并发修改。新文件省略 expectedHash。",
  inputSchema: { type: "object", additionalProperties: false, required: ["path", "content"],
    properties: { path, content: { type: "string" }, expectedHash: { type: "string" } } },
}];

const maxBytes = 512 * 1024;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const blocked = () => new Error("只能操作当前修复工作区内的普通文本文件，禁止敏感路径、链接和越界访问。");
const permitted = (part: string) => !!part && part.trim() === part && !part.startsWith(".")
  && !/[\\\/:\0-\x1f\x7f]|[.]$/.test(part)
  && !/^(?:node_modules|vendor|credentials?|secrets?|id_rsa|id_ed25519|authorized_keys|con|prn|aux|nul|(?:com|lpt)\d)(?:[.]|$)|\.(?:key|pem|pfx|p12|sqlite3?|db|kdbx)$/i.test(part);

function read(file: string) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw blocked();
    const bytes = readFileSync(fd);
    if (bytes.includes(0) || bytes.length > maxBytes) throw blocked();
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { content, hash: hash(bytes), mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

// Only called after checking a live delivery grant. No shell, recursive globs,
// hidden files, hard links, parent traversal or symlinks (including directories).
export function projectFile(root: string, name: string, args: Record<string, unknown>) {
  const list = name === "project_list_files";
  const path = typeof args.path === "string" ? args.path : "";
  const parts = list && (!path || path === ".") ? [] : path.split("/");
  if (!parts.every(permitted) || !parts.length && !list || realpathSync(root) !== resolve(root)) throw blocked();
  const offset = Number.isSafeInteger(args.offset) ? Math.max(0, Number(args.offset)) : 0;
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    if (i === parts.length - 1 && !list) break;
    if (!lstatSync(file).isDirectory() || realpathSync(file) !== file) throw blocked();
  }
  if (list) {
    const entries = readdirSync(file, { withFileTypes: true }).filter(e => permitted(e.name)
      && (e.isFile() || e.isDirectory())).map(e => ({ name: e.name, directory: e.isDirectory() }));
    const page = entries.slice(offset, offset + 100);
    while (page.length && Buffer.byteLength(JSON.stringify(page)) > 8_000) page.pop();
    return { entries: page, ...(offset + page.length < entries.length ? { nextOffset: offset + page.length } : {}) };
  }
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file)) throw blocked();
  if (name === "project_read_file") {
    const { hash, content } = read(file);
    let end = Math.min(offset + 8_000, content.length);
    while (Buffer.byteLength(JSON.stringify(content.slice(offset, end))) > 8_000) {
      end = offset + Math.floor((end - offset) * 0.9);
    }
    if (end > offset && end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
    return { path, hash, ...(end < content.length ? { nextOffset: end } : {}), content: content.slice(offset, end) };
  }
  if (name !== "project_write_file" || typeof args.content !== "string" || args.content.includes("\0")
      || Buffer.byteLength(args.content) > maxBytes) throw blocked();
  const bytes = Buffer.from(args.content);
  const current = stat ? read(file) : undefined;
  if (current?.hash !== args.expectedHash) throw new Error("文件已变化，请重新读取并核对后再写入。");
  if (current) {
    const temporary = join(dirname(file), ".keyline-" + randomUUID());
    writeFileSync(temporary, bytes, { flag: "wx", mode: current.mode });
    try {
      if (read(file).hash !== current.hash) throw new Error("文件已变化，请重新读取。");
      renameSync(temporary, file);
    } catch (error) {
      unlinkSync(temporary);
      throw error;
    }
  } else {
    writeFileSync(file, bytes, { flag: "wx", mode: 0o644 });
  }
  return { path, hash: hash(bytes), bytes: bytes.length };
}
